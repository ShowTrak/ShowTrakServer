// A client's connection as the ClientManager sees it: going offline (at once or
// after its grace period), its heartbeat, the transport and the key it proves
// itself with, machines refusing this server's certificate or connected twice
// as one client, and what the connection reports about itself.
import type { ValidatedHeartbeat } from '../SocketValidation';
import { CreateLogger } from '../Logger';
import { Manager as DB } from '../DB';
import { CreateClientsRepository } from '../DB/repositories/clients';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as SecureTransport } from '../SecureTransport';
import { NewClientKeys } from '../SecureTransport/new-client-keys';
import type {
  ClientElevationView,
  ClientEncryptionBlock,
  ClientFilesView,
  ClientRemoteDesktopView,
  ClientTerminalView,
  Result,
} from '@showtrak/protocol';
import type { ClientKeyChangeView } from '../../common/key-change';
import { EXPECTED_RESTART_MS } from '../Config/constants';
import { Ok, Fail } from '../Utils';
import { Client } from './client';
import { SetPersistedField } from './client-persist';
import { SetConnectionReport } from './client-connection';
import { IsPowerActionExpected, TakeExpectedOffline } from './expected-offline';
import { NormalizeIntegratedActions } from './integrated-actions';
import {
  ResolveOfflineGraceSeconds,
  SchedulePendingTimeout,
  CancelPendingTimeout,
} from './offline-grace';
import { RecordAction } from '../AuditLog/edits';
import {
  CreateRefusalTracker,
  NormaliseAddress,
  REFUSAL_HOLD_MS,
} from '../SecureTransport/certificate-refusals';
import { CreateDuplicateTracker, DUPLICATE_HOLD_MS } from './duplicate-identity';
import { Entity, Line } from '../AuditLog/message';
import { ClientDisplayName } from '../AuditLog/status';
import { AuditStep } from '../Shared/audit-names';
import {
  CachedClients,
  ClientIndex,
  IsCacheAuthoritative,
  Manager,
  adoptIntoCache,
} from './manager-cache';
import { applyCriticalState } from './manager-monitored';
import { ClientAuditBase } from './manager-audit';

const Logger = CreateLogger('ClientManager');

const ClientsRepo = CreateClientsRepository(DB);

// It went offline to restart. The time for that runs from here; if it is still away at
// the end of it, that is announced and the alert rules take it for what it is: offline.
function WatchForReturn(Target: Client): void {
  const Expected = Target.ExpectedOffline;
  if (!Expected || Expected.Action !== 'Restart') return;
  const Timer = setTimeout(() => {
    // Back since, or its entry was read from the database again.
    if (Target.ExpectedOffline !== Expected || ClientIndex.get(Target.UUID) !== Target) return;
    Target.ExpectedOffline = { ...Expected, Overdue: true };
    Logger.warn(`Client ${Target.UUID} did not come back after a restart`);
    BroadcastManager.emit('ClientUpdated', Target);
  }, EXPECTED_RESTART_MS);
  if (typeof Timer.unref === 'function') Timer.unref();
}

export async function Timeout(UUID: string): Promise<void> {
  // Get answers a miss itself; a separate Exists first only doubled the lookup.
  if (!ClientIndex.has(UUID) && !(await Manager.Exists(UUID))) return;
  const [Err, TimedOutClient] = await Manager.Get(UUID);
  if (Err) return Logger.error('Failed to get client for timeout:', Err);
  if (!TimedOutClient) return Logger.warn(`Client ${UUID} not found for timeout.`);
  if (!TimedOutClient.Online) return;
  TimedOutClient.SetOnline(false, TakeExpectedOffline(UUID));
  WatchForReturn(TimedOutClient);
}

// How the client's current connection stands with the client-encryption
// setting (see Server/client-namespace). Runtime state only: nothing is stored.
export async function SetTransport(
  UUID: string,
  Transport: { Encrypted?: boolean | null; Block?: ClientEncryptionBlock | null }
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  // It is here, talking: whatever its address was seen doing before is over.
  StopShowingCertificateRefusal(Target);
  Target.SetTransport(Transport);
  return Ok(true);
}

// Clients shown as refusing this server's certificate, and when each stops
// being shown so unless it is seen doing it again.
const CertificateRefusals = CreateRefusalTracker();
const CertificateRefusalTimers = new Map<string, NodeJS.Timeout>();

function StopShowingCertificateRefusal(Target: Client): void {
  const Timer = CertificateRefusalTimers.get(Target.UUID);
  if (Timer) clearTimeout(Timer);
  CertificateRefusalTimers.delete(Target.UUID);
  if (Target.IP) CertificateRefusals.Forget(Target.IP);
}

export function NoteAbandonedSecureConnection(Address: string, Now: number = Date.now()): void {
  const IP = NormaliseAddress(Address);
  if (!IP) return;
  // Only a client that is known at that address and is not connected. What
  // anything else does to the port is not a client refusing this server.
  const Residents = CachedClients().filter(
    (Resident) =>
      !Resident.Integrated &&
      !Resident.Online &&
      (Resident.EncryptionBlock === null || Resident.EncryptionBlock === 'certificate') &&
      NormaliseAddress(Resident.IP) === IP
  );
  if (!Residents.length) return;
  if (!CertificateRefusals.Note(IP, Now)) return;
  for (const Resident of Residents) {
    if (Resident.EncryptionBlock !== 'certificate') {
      Logger.warn(
        `Client ${Resident.UUID} at ${IP} keeps abandoning encrypted connections: ` +
          "it trusts a different server's certificate"
      );
    }
    Resident.SetTransport({ Block: 'certificate' });
    const Previous = CertificateRefusalTimers.get(Resident.UUID);
    if (Previous) clearTimeout(Previous);
    const Timer = setTimeout(() => {
      CertificateRefusalTimers.delete(Resident.UUID);
      if (Resident.EncryptionBlock === 'certificate') Resident.SetTransport({ Block: null });
    }, REFUSAL_HOLD_MS);
    if (typeof Timer.unref === 'function') Timer.unref();
    CertificateRefusalTimers.set(Resident.UUID, Timer);
  }
}

// Clients shown as two machines at once, and when each stops being shown so
// unless it is seen again.
const Duplicates = CreateDuplicateTracker();
const DuplicateTimers = new Map<string, NodeJS.Timeout>();

export function NoteHeartbeatSource(
  UUID: string,
  ConnectionID: string,
  Address: string,
  Now: number = Date.now()
): void {
  const Addresses = Duplicates.Note(UUID, ConnectionID, NormaliseAddress(Address) || Address, Now);
  if (!Addresses) return;
  // Only ever a client that is in the list: this follows its heartbeat.
  const Target = ClientIndex.get(UUID);
  if (!Target) return;
  if (!Target.DuplicateIdentity) {
    Logger.warn(
      `Two machines are connected as client ${UUID} (${Addresses.join(', ')}): ` +
        'one is a copy of the other, and everything sent to it reaches both'
    );
    // The operator hears of it wherever they are looking: until it is put
    // right, anything they send this client runs on both machines.
    BroadcastManager.emit(
      'Notify',
      `Two machines are connected as "${ClientDisplayName(Target)}". Its Info tab says more.`,
      'error',
      15000
    );
  }
  Target.SetDuplicateIdentity({ Addresses });
  const Previous = DuplicateTimers.get(UUID);
  if (Previous) clearTimeout(Previous);
  const Timer = setTimeout(() => {
    DuplicateTimers.delete(UUID);
    Target.SetDuplicateIdentity(null);
  }, DUPLICATE_HOLD_MS);
  if (typeof Timer.unref === 'function') Timer.unref();
  DuplicateTimers.set(UUID, Timer);
}

export function ForgetHeartbeatSource(UUID: string, ConnectionID: string): void {
  Duplicates.Forget(UUID, ConnectionID);
}

// A connection is here as this client with a different key from the one on
// record (see Server/client-namespace-admission), or none is any more: null. The
// record is kept. Shown on the client, and from there in the audit log, until
// the operator accepts the new key (ResetEncryptionKey below) or the connection
// has gone. Runtime state only: nothing is stored.
export async function SetEncryptionKeyChange(
  UUID: string,
  Change: ClientKeyChangeView | null
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  if (Change && !Target.EncryptionKeyChange) {
    Logger.warn(
      `A connection from ${Change.Addresses.join(', ') || 'an unknown address'} presented a ` +
        `different key for client ${UUID} from the one on record. The record is kept, and that ` +
        'connection gets no Live Terminal and no administrator runs until the key is accepted ' +
        '(Reset Encryption Key)'
    );
  }
  Target.SetEncryptionKeyChange(Change);
  return Ok(true);
}

// A client that was adopted earlier proved itself with a first key while encryption
// is required, and nobody was waiting for one (see SecureTransport/new-client-keys).
export async function NoteNewEncryptionKey(UUID: string, IP: string): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  const Address = NormaliseAddress(IP) || IP || 'an unknown address';
  Logger.warn(`Client ${UUID} had no key on record and gave its first one from ${Address}`);
  Target.NewEncryptionKey = { Address, At: Date.now() };
  NewClientKeys.Mark(UUID, Target.NewEncryptionKey);
  await AuditStep(() =>
    RecordAction({
      ...ClientAuditBase(Target),
      Severity: 'warning',
      Summary: Line(Entity(ClientDisplayName(Target)), ' connected with a new encryption key'),
      Details: [
        `Connected from: ${Address}.`,
        'There was no key on record for this client, so this one was accepted. From now on only this key is.',
      ],
    })
  );
  BroadcastManager.emit('ClientUpdated', Target);
  return Ok(true);
}

// The operator has seen it: for one client, or for all of them.
export async function DismissNewEncryptionKey(UUID: string | null): Promise<Result<boolean>> {
  for (const Dismissed of NewClientKeys.Dismiss(UUID)) {
    const Target = ClientIndex.get(Dismissed);
    if (!Target) continue;
    Target.NewEncryptionKey = null;
    BroadcastManager.emit('ClientUpdated', Target);
  }
  return Ok(true);
}

// Forget the key a client proves itself with, so the next one it presents is
// taken on trust. For a client that was reset or reinstalled, which would
// otherwise be refused for good while the server requires encryption, and go
// without a Live Terminal and administrator runs for good while it does not.
export async function ResetEncryptionKey(UUID: string): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  SecureTransport.ForgetClientKey(UUID);
  Target.NewEncryptionKey = null;
  Logger.log(`Encryption key reset for client ${UUID}`);
  await AuditStep(() =>
    RecordAction({
      ...ClientAuditBase(Target),
      Summary: Line('Reset the encryption key of ', Entity(ClientDisplayName(Target))),
      Details: ['The next key it presents is taken on trust.'],
    })
  );
  // Its connections are dropped so it comes back and presents its key afresh.
  BroadcastManager.emit('ClientEncryptionKeyReset', UUID);
  return Ok(true);
}

// What the client's current connection offers for the Live Terminal (see
// TerminalManager). Runtime state only: nothing is stored.
export async function SetTerminal(
  UUID: string,
  Terminal: ClientTerminalView | null
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetTerminal(Terminal);
  return Ok(true);
}

// What the client's current connection offers for Remote Desktop (see
// RemoteDesktopManager). Of this only whether the screen can be seen is stored, for
// when the client is offline.
export async function SetRemoteDesktop(
  UUID: string,
  RemoteDesktop: ClientRemoteDesktopView | null
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  SetConnectionReport(Target, 'RemoteDesktop', RemoteDesktop);
  // Null is a client that left, and 'unencrypted' may be another machine in its name:
  // neither says anything of the client itself.
  if (RemoteDesktop && RemoteDesktop.Reason !== 'unencrypted') {
    const [SaveErr] = await SetPersistedField(
      Target,
      'RemoteDesktopSeen',
      RemoteDesktop.Available,
      'Remote Desktop',
      { markUnsaved: false }
    );
    if (SaveErr) return Fail(SaveErr);
  }
  return Ok(true);
}

// Whether the client's current connection lets its files be looked through (see
// FileTransferManager). Runtime state only: nothing is stored.
export async function SetFiles(
  UUID: string,
  Files: ClientFilesView | null
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  SetConnectionReport(Target, 'Files', Files);
  return Ok(true);
}

// Whether the client's current connection can run things as administrator (see
// ElevationManager). Runtime state only: nothing is stored.
export async function SetElevation(
  UUID: string,
  Elevation: ClientElevationView | null
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetElevation(Elevation);
  return Ok(true);
}

export async function Disconnected(
  UUID: string,
  Options: { MinGraceSeconds?: number } = {}
): Promise<void> {
  const Cached = ClientIndex.get(UUID);
  // The grace is there for a connection that drops by accident. This is no accident.
  const Seconds = Math.max(
    IsPowerActionExpected(UUID)
      ? 0
      : ResolveOfflineGraceSeconds(Cached ? Cached.OfflineGraceSeconds : null),
    Number(Options.MinGraceSeconds) || 0
  );
  if (Seconds <= 0) return Manager.Timeout(UUID);
  Logger.log(`Client ${UUID} disconnected; marking offline in ${Seconds}s unless it reconnects`);
  SchedulePendingTimeout(UUID, Seconds, () => {
    Manager.Timeout(UUID).catch((err) =>
      Logger.error('Failed to time out client after its grace period:', err)
    );
  });
}

// The entry of a client that is connected was read from the database again.
export async function RestoreOnline(UUID: string): Promise<void> {
  const [Err, Target] = await Manager.Get(UUID);
  if (!Err && Target) Target.SetOnline(true);
}

// Fast path for frequent telemetry: update cached client or hydrate from DB
export async function Heartbeat(
  UUID: string,
  Data: ValidatedHeartbeat,
  IP: string
): Promise<Result<string>> {
  let CachedClient = ClientIndex.get(UUID) || null;
  if (!CachedClient) {
    if (IsCacheAuthoritative()) return Fail('Client Not Valid');
    Logger.debug(`Client ${UUID} not found in memory, fetching from database.`);
    const [Err, FetchedClient] = await ClientsRepo.GetByUUID(UUID);
    if (Err) {
      Logger.error('Failed to fetch client from database:', Err);
      return Fail('Failed to fetch client');
    }
    if (!FetchedClient) {
      return Fail('Client Not Valid');
    } else {
      const { client, added } = adoptIntoCache(applyCriticalState(new Client(FetchedClient)));
      CachedClient = client;
      if (added) {
        BroadcastManager.emit('ClientListChanged');
      }
    }
  }

  // Back inside its grace period: the disconnect was a blip, not an outage.
  if (CancelPendingTimeout(UUID)) {
    Logger.log(`Client ${UUID} reconnected within its grace period`);
  }

  // Both persist a change, so they are only entered when the value actually moved;
  // on an ordinary heartbeat neither does. The new values are in memory at once.
  const Saving: Promise<unknown>[] = [];
  const Version = Data.Version || null;
  if (CachedClient.Version !== Version) {
    Saving.push(CachedClient.SetVersion(Version, { markUnsaved: false }));
  }
  if (CachedClient.IP !== (IP || null)) {
    Saving.push(CachedClient.SetIP(IP || null, { markUnsaved: false }));
  }
  // Before it is online: that starts the check whether it needs the scripts, which
  // has to go by what this connection reports.
  CachedClient.SetScriptsFingerprint(
    Data && Data.ScriptsFingerprint ? Data.ScriptsFingerprint : null
  );
  // Online before anything is awaited or announced. A disconnect while a change
  // above is being saved then has the last word (with no connection left nothing
  // would take the client offline again), and an entry that was just read from the
  // database (another show was opened) is never announced as offline.
  CachedClient.SetOnline(true);
  await Promise.all(Saving);

  CachedClient.SetLastSeen(Date.now());
  CachedClient.SetVitals(Data.Vitals);

  return Ok('Heartbeat processed successfully');
}

// Register/replace the integrated action (event) catalog declared by an
// integrated client over Socket.IO. The payload is normalized/sanitized before
// being stored on the cached Client instance.
export async function SetIntegratedActions(
  UUID: string,
  Actions: unknown
): Promise<Result<unknown[]>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  const Normalized = NormalizeIntegratedActions(Actions);
  Target.SetIntegratedActions(Normalized);
  return Ok(Normalized);
}

// Apply a manual health state (ONLINE / DEGRADED) reported by an integrated
// client over the SDK. OFFLINE is rejected (driven by the connection only).
export async function SetIntegratedState(
  UUID: string,
  State: unknown,
  Message: unknown
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  const Applied = Target.SetIntegratedState(State, Message);
  if (!Applied) return Fail('Invalid integrated state');
  return Ok(true);
}

// Toggle identify mode on a client. Ensures the client is cached so the
// runtime flag survives until the next heartbeat re-render.
export async function SetIdentifying(UUID: string, Identifying: unknown): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetIdentifying(Identifying);
  return Ok(true);
}
