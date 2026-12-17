// The Client's per-instance working state (used by ./client and its client-*
// siblings), held in WeakMaps beside the instance rather than on it.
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

// The signature of the last full report per telemetry domain on this
// connection (see ReportSignature). Working state like the above, so held off
// the client. Cleared on disconnect, and per domain by any delta, so a resync
// after either is always applied in full.
export const ReportSignatures = new WeakMap<Client, Map<string, string>>();
