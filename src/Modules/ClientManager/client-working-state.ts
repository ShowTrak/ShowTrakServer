// The Client's per-instance working state (used by ./client and its client-*
// siblings), held in WeakMaps beside the instance rather than on it, and the
// record of each domain's last full report kept in one of them.
import type { AudioEndpoint, AudioEndpointView, RunningApplicationItem } from '@showtrak/protocol';
import type { ApplicationFaultMaps } from './client-applications';
import type { Client } from './client';
import type { ResourceAlarmState, USBMemory } from './health';

// Start-up window timers, held OFF the client objects on purpose.
//
// A Client instance is broadcast as-is: it crosses Electron's IPC to the
// renderer (structured clone) and is JSON-stringified into alert history. A
// Node timer handle survives neither: it is circular, so stringify throws, and
// it is not cloneable, so the IPC send fails. Keeping the handles in a WeakMap
// leaves the client itself plain data, and entries disappear with the client.
export const StartupGraceTimers = new WeakMap<Client, ReturnType<typeof setTimeout>>();

// Threshold-alarm bookkeeping and last-seen USB devices, held off the client for
// the same reason: the client is serialized whole, and this is working state,
// not something any surface displays (ResourceAlarms is the displayed result).
export const ResourceAlarmStates = new WeakMap<Client, ResourceAlarmState>();
export const USBMemories = new WeakMap<Client, USBMemory>();

// The applications as last read before a failed sample emptied the stored list,
// on this connection. What the next good report changes is worked out from this,
// so an application that stops while a sample fails is still announced. A client
// before 3.32.1 also keeps its own baseline across a failed sample and carries
// on with deltas against it, which only make sense against this list.
export interface ApplicationReading {
  Items: RunningApplicationItem[];
  Faults: ApplicationFaultMaps;
  Foreground: string | null | undefined;
}
export const LastGoodApplications = new WeakMap<Client, ApplicationReading>();

// The clients whose full list of applications has arrived on this connection, read
// or failed. Until then there is nothing for a change, or for "nothing changed", to
// follow on from: opening a show makes new entries for clients that stay connected
// and go on sending those until their next full list, within a minute.
export const ApplicationListReceived = new WeakSet<Client>();

// The last good audio reading per audio system on this connection. What changed
// is worked out from this rather than from the report before, so a device that
// goes while a sample fails is still announced. Per system because a Linux
// client names the same device differently when it falls back to ALSA.
export interface AudioReading {
  Endpoints: AudioEndpoint[];
  OutOfRange: Map<string, AudioEndpointView>;
}
export const LastGoodAudio = new WeakMap<Client, Map<string, AudioReading>>();

// The signature of the last full report per telemetry domain on this
// connection (see ReportSignature). Working state like the above, so held off
// the client. Cleared on disconnect, and per domain by any delta, so a resync
// after either is always applied in full.
export const ReportSignatures = new WeakMap<Client, Map<string, string>>();

// A cheap fingerprint of a telemetry report, ignoring when it was sampled. The
// client re-sends every list on a fixed resync interval (and the power and
// temperature collectors on a keepalive) whether or not anything changed, so
// an identical report is the common case and is recognised by this alone.
function ReportSignature(Report: unknown): string {
  return JSON.stringify(Report, (Key: string, Value: unknown) =>
    Key === 'SampledAt' ? undefined : Value
  );
}

export function IsRepeatReport(Target: Client, Domain: string, Report: unknown): boolean {
  let Signatures = ReportSignatures.get(Target);
  if (!Signatures) {
    Signatures = new Map();
    ReportSignatures.set(Target, Signatures);
  }
  const Signature = ReportSignature(Report);
  if (Signatures.get(Domain) === Signature) return true;
  Signatures.set(Domain, Signature);
  return false;
}

export function ForgetReport(Target: Client, Domain: string) {
  const Signatures = ReportSignatures.get(Target);
  if (Signatures) Signatures.delete(Domain);
}
