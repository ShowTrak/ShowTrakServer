// The Client's (./client) connection: going online or offline (and the evidence
// going offline retires), the transport it is connected over, and what the
// current connection has said about itself, including an integrated (SDK)
// client's own state and actions. The Client's methods are thin wrappers over
// these.
import type { ClientEncryptionBlock, IntegratedAction } from '@showtrak/protocol';
import { IsOutdatedClient } from '../../common/client-support';
import type { ExpectedOfflineView } from '../../common/power-action';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import {
  ApplicationListReceived,
  LastGoodApplications,
  LastGoodAudio,
  ReportSignatures,
} from './client-working-state';
import { RetireApplicationControl } from './client-applications';
import { RetireServices } from './client-services';
import { NoteBackOnline } from './expected-offline';
import type { Client } from './client';

const Logger = CreateLogger('ClientManager');

// Forget what the client reported about its machine: that connection has ended, or
// it turned out to be a client whose reports are not used (RefreshOutdated).
function RetireEvidence(Target: Client): void {
  ReportSignatures.delete(Target);
  Target._clearStartupGraceTimer();
  Target.HasUSBTelemetry = false;
  Target._rebuildUSBDeviceView(false);
  Target.HasDisplayTelemetry = false;
  Target._rebuildDisplayView(false);
  Target.HasApplicationTelemetry = false;
  ApplicationListReceived.delete(Target);
  LastGoodApplications.delete(Target);
  RetireApplicationControl(Target);
  LastGoodAudio.delete(Target);
  Target.HasPowerTelemetry = false;
  Target.HasTemperatureTelemetry = false;
  Target.HasAudioTelemetry = false;
  // Rebuild so a critical endpoint stops reading as "missing" now that the
  // evidence for it has gone; it reads as not reported until the next session.
  Target._rebuildAudioView(false);
  Target.HasNetworkTelemetry = false;
  Target._rebuildNetworkView(false);
  Target.HasStorageTelemetry = false;
  Target._rebuildStorageView(false);
  RetireServices(Target);
  // A threshold says nothing about a machine that is not reporting, so the
  // alarms stand down rather than ride out the outage. The next session
  // re-proves them: a CPU still pegged after a reconnect re-raises once it
  // has been over for the sustain window again.
  Target._resetResourceAlarms();
}

/**
 * Whether the client is older than this server supports, judged again: its
 * version, or what it is (an SDK app says so after its first heartbeat), was
 * just set. What it reported before that was known is forgotten.
 */
export function RefreshOutdated(Target: Client): void {
  const Outdated = IsOutdatedClient(Target);
  if (Target.Outdated === Outdated) return;
  Target.Outdated = Outdated;
  if (Outdated) RetireEvidence(Target);
  Target._refreshClientHealthState();
  if (Target.Online) BroadcastManager.emit('ClientUpdated', Target);
}

/** `Expected`: it is going offline because of a script that said so, else null. */
export function ApplyOnline(Target: Client, Online: boolean, Expected: ExpectedOfflineView | null) {
  if (Target.Online === Online) return;
  Target.Online = Online;
  Target.ExpectedOffline = Online ? null : Expected;
  // Going offline retires the evidence: whatever the client last told us
  // about its hardware describes a session that has ended, and the next
  // connection re-reports everything. Holding it would let a client that
  // rebooted with a dongle removed read as healthy until its first report.
  if (Online) {
    NoteBackOnline(Target.UUID);
    Target.OnlineSince = Date.now();
  } else {
    Target.OnlineSince = null;
    // Its next connection says which scripts it holds. Until then it is not known.
    Target.ScriptsFingerprint = null;
    RetireEvidence(Target);
  }
  Target._refreshClientHealthState();
  Logger.debug(`Client ${Target.UUID} Online updated to ${Online}`);
  BroadcastManager.emit('ClientUpdated', Target);
  return;
}

export function ApplyTransport(
  Target: Client,
  Transport: { Encrypted?: boolean | null; Block?: ClientEncryptionBlock | null }
) {
  const Encrypted = Transport.Encrypted === undefined ? Target.Encrypted : Transport.Encrypted;
  const Block = Transport.Block === undefined ? Target.EncryptionBlock : Transport.Block;
  if (Target.Encrypted === Encrypted && Target.EncryptionBlock === Block) return;
  Target.Encrypted = Encrypted;
  Target.EncryptionBlock = Block;
  Logger.debug(`Client ${Target.UUID} transport: encrypted=${Encrypted} block=${Block}`);
  BroadcastManager.emit('ClientUpdated', Target);
}

// What the current connection said about itself (another machine on the same
// identity, a key that differs from the one on record, the Live Terminal, Remote
// Desktop, running things as administrator), replaced and announced only when it
// differs from what is held.
export function SetConnectionReport<
  Field extends
    | 'DuplicateIdentity'
    | 'EncryptionKeyChange'
    | 'Terminal'
    | 'RemoteDesktop'
    | 'Files'
    | 'Elevation',
>(Target: Client, Field: Field, Value: Client[Field]) {
  if (JSON.stringify(Target[Field]) === JSON.stringify(Value)) return;
  Target[Field] = Value;
  BroadcastManager.emit('ClientUpdated', Target);
}

export function ApplyIdentifying(Target: Client, Identifying: unknown) {
  const Next = !!Identifying;
  if (Target.Identifying === Next) return;
  Target.Identifying = Next;
  Logger.debug(`Client ${Target.UUID} Identifying updated to ${Next}`);
  BroadcastManager.emit('ClientUpdated', Target);
  return;
}

export function ApplyIntegratedState(Target: Client, State: unknown, Message: unknown) {
  const Normalized = String(State || '')
    .trim()
    .toUpperCase();
  if (Normalized === 'DEGRADED') {
    const Reason = typeof Message === 'string' && Message.trim() ? Message.trim() : 'Degraded';
    Target.IntegratedDegradedReason = Reason.slice(0, 120);
  } else if (Normalized === 'ONLINE') {
    Target.IntegratedDegradedReason = null;
  } else {
    return false;
  }
  Target._refreshClientHealthState();
  BroadcastManager.emit('ClientUpdated', Target);
  return true;
}

export function ApplyScriptsFingerprint(Target: Client, ScriptsFingerprint: unknown) {
  const NextValue =
    typeof ScriptsFingerprint === 'string' && ScriptsFingerprint.trim().length > 0
      ? ScriptsFingerprint.trim()
      : null;
  if (Target.ScriptsFingerprint === NextValue) return;
  Target.ScriptsFingerprint = NextValue;
  // Reported by the heartbeat that is about to mark it online, which announces it.
  if (!Target.Online) return;
  BroadcastManager.emit('ClientUpdated', Target);
}

export function ApplyIntegratedActions(Target: Client, Actions: IntegratedAction[]) {
  Target.Integrated = true;
  Target.IntegratedActions = Array.isArray(Actions) ? Actions : [];
  RefreshOutdated(Target);
  BroadcastManager.emit('ClientUpdated', Target);
}
