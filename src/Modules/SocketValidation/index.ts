// Runtime validation for the client-agent Socket.IO namespace.
//
// Everything arriving on the default namespace is untrusted network input from
// remote machines. Each inbound event gets a validator that (a) enforces the
// payload shape declared in shared/src/events.d.ts, (b) caps array sizes and
// string lengths, and (c) RECONSTRUCTS objects field-by-field so unexpected
// keys (including `__proto__`-style junk from raw JSON) never reach the
// managers or the database. Validators throw on invalid input; the namespace
// wrapper logs and drops the event.
//
// Mirrors the IPCValidation pattern (renderer -> main) and shares its
// primitives via Modules/Validation.
import {
  fail,
  isPlainObject,
  normalizeIdentifier,
  normalizeOptionalFiniteNumber,
  normalizeOptionalString,
} from '../Validation/primitives';
import {
  Ack,
  DeploymentAnswer,
  ExecutionError,
  ExecutionOutput,
  ExecutionProgress,
  IntegratedEventFeedback,
  IntegratedState,
  LaunchScriptFailed,
  RegisterActions,
  RequestID,
} from './script-payloads';
import {
  ApplicationDelta,
  Display,
  DisplayDelta,
  DisplayList,
  MAX_NETWORK_INTERFACES,
  NetworkInterfaceDelta,
  NetworkInterfaces,
  RunningApplications,
  USBDevice,
  USBDeviceList,
} from './inventory-payloads';
import { ServiceDelta, Services } from './service-payloads';
import { AudioDevices, PowerStatus, StorageVolumes, Temperatures } from './telemetry-payloads';
import {
  ElevationAvailability,
  TerminalAvailability,
  TerminalExit,
  TerminalOutput,
  TerminalSessionID,
} from './terminal-payloads';
import { FileJobProgress, FileJobStartResult, FileReply } from './files-payloads';
import {
  FileTransferAvailability,
  FileTransferEnd,
  FileTransferResult,
  FileTransferStartResult,
} from './file-transfer-payloads';
import {
  RemoteDesktopAvailability,
  RemoteDesktopExit,
  RemoteDesktopFrame,
  RemoteDesktopOpenResult,
  RemoteDesktopSessionID,
  RemoteDesktopSourceMessage,
  RemoteDesktopStillResult,
} from './remote-desktop-payloads';

// Client/device identifier from the socket handshake. Constrained to a
// selector/room-safe charset; this is the value that ends up in Socket.IO
// room names, DOM ids and data-uuid attributes.
function HandshakeUUID(value: unknown): string {
  return normalizeIdentifier(value, 'UUID');
}

function AdoptionHeartbeat(data: unknown): {
  BootTime: number | null;
  Hostname: string | null;
  OperatingSystem: string | null;
  Version: string | null;
  ServerIdentity: string | null;
} {
  if (!isPlainObject(data)) fail('AdoptionHeartbeat payload must be an object');
  return {
    BootTime: normalizeOptionalFiniteNumber(data.BootTime, 'BootTime'),
    Hostname: normalizeOptionalString(data.Hostname, 'Hostname'),
    OperatingSystem: normalizeOptionalString(data.OperatingSystem, 'OperatingSystem', {
      maxLength: 128,
    }),
    Version: normalizeOptionalString(data.Version, 'Version', { maxLength: 64 }),
    ServerIdentity: normalizeOptionalString(data.ServerIdentity, 'ServerIdentity', {
      maxLength: 128,
    }),
  };
}

// Vitals are display-only telemetry. A malformed one is dropped and reported
// rather than failing the whole heartbeat, because failing the heartbeat stops
// the client being marked online, so a cosmetic value in the wrong type would
// make a healthy device read as offline indefinitely. Everything that survives
// is still normalized and bounded exactly as before.
function Tolerate<T>(compute: () => T, onWarn?: (message: string) => void): T | null {
  try {
    return compute();
  } catch (error) {
    if (onWarn) onWarn(error instanceof Error ? error.message : String(error));
    return null;
  }
}

/** Vitals as validated: each block present only when the client sent a usable one. */
export interface ValidatedVitals {
  CPU?: { UsagePercentage: number | null };
  Ram?: { Total: number | null; Used: number | null; UsagePercentage: string | null };
  Uptime?: { Formatted: string | null; Seconds?: number };
}

// Heartbeat payloads arrive every second per client; validate structure and
// bound the strings, passing vitals through with only known fields.
function Heartbeat(
  data: unknown,
  onWarn?: (message: string) => void
): {
  Version: string | null;
  Vitals: ValidatedVitals | null;
  ScriptsFingerprint: string | null;
} {
  if (!isPlainObject(data)) fail('Heartbeat payload must be an object');
  let Vitals: ValidatedVitals | null = null;
  if (data.Vitals !== undefined && data.Vitals !== null) {
    if (!isPlainObject(data.Vitals)) fail('Vitals must be an object when present');
    const raw = data.Vitals;
    Vitals = {};
    const CPU = raw.CPU;
    if (CPU !== undefined) {
      const Normalized = Tolerate(() => {
        if (!isPlainObject(CPU)) fail('Vitals.CPU must be an object');
        return {
          UsagePercentage: normalizeOptionalFiniteNumber(
            CPU.UsagePercentage,
            'Vitals.CPU.UsagePercentage'
          ),
        };
      }, onWarn);
      if (Normalized) Vitals.CPU = Normalized;
    }
    const Ram = raw.Ram;
    if (Ram !== undefined) {
      const Normalized = Tolerate(() => {
        if (!isPlainObject(Ram)) fail('Vitals.Ram must be an object');
        // Each field is tolerated on its own so one bad value does not cost
        // the other two.
        return {
          Total: Tolerate(
            () => normalizeOptionalFiniteNumber(Ram.Total, 'Vitals.Ram.Total'),
            onWarn
          ),
          Used: Tolerate(() => normalizeOptionalFiniteNumber(Ram.Used, 'Vitals.Ram.Used'), onWarn),
          // Transmitted as a string (Number#toFixed) per shared/src/vitals.d.ts.
          UsagePercentage: Tolerate(
            () =>
              normalizeOptionalString(Ram.UsagePercentage, 'Vitals.Ram.UsagePercentage', {
                maxLength: 16,
              }),
            onWarn
          ),
        };
      }, onWarn);
      if (Normalized) Vitals.Ram = Normalized;
    }
    const Uptime = raw.Uptime;
    if (Uptime !== undefined) {
      const Normalized = Tolerate(() => {
        if (!isPlainObject(Uptime)) fail('Vitals.Uptime must be an object');
        // Seconds arrived with client 3.27.0; older clients omit it, and the
        // key stays absent so the server falls back to parsing Formatted.
        const Seconds = Tolerate(
          () => normalizeOptionalFiniteNumber(Uptime.Seconds, 'Vitals.Uptime.Seconds'),
          onWarn
        );
        return {
          Formatted: Tolerate(
            () =>
              normalizeOptionalString(Uptime.Formatted, 'Vitals.Uptime.Formatted', {
                maxLength: 32,
              }),
            onWarn
          ),
          ...(Seconds !== null && Seconds >= 0 ? { Seconds: Math.floor(Seconds) } : {}),
        };
      }, onWarn);
      if (Normalized) Vitals.Uptime = Normalized;
    }
  }
  return {
    Version: normalizeOptionalString(data.Version, 'Version', { maxLength: 64 }),
    Vitals,
    ScriptsFingerprint: normalizeOptionalString(data.ScriptsFingerprint, 'ScriptsFingerprint', {
      maxLength: 128,
    }),
  };
}

function SystemInfo(data: unknown): {
  Hostname: string | null;
  OperatingSystem: string | null;
  MacAddresses: Record<string, { ipv4: string | null; ipv6: string | null; mac: string | null }>;
} {
  if (!isPlainObject(data)) fail('SystemInfo payload must be an object');
  // The client sends `macaddress.all()` output: one entry per network
  // interface whose VALUE is an object `{ ipv4, ipv6, mac }`. Reconstruct each
  // entry field-by-field, preserving `ipv4` so the consumer can match the MAC
  // to the interface serving the active socket IP.
  const MacAddresses: Record<
    string,
    { ipv4: string | null; ipv6: string | null; mac: string | null }
  > = {};
  if (data.MacAddresses !== undefined && data.MacAddresses !== null) {
    if (!isPlainObject(data.MacAddresses)) fail('MacAddresses must be an object when present');
    const entries = Object.entries(data.MacAddresses);
    if (entries.length > MAX_NETWORK_INTERFACES) {
      fail(`MacAddresses exceeds the maximum of ${MAX_NETWORK_INTERFACES} entries`);
    }
    for (const [name, iface] of entries) {
      if (!isPlainObject(iface)) continue;
      MacAddresses[name.slice(0, 128)] = {
        ipv4: normalizeOptionalString(iface.ipv4, 'MacAddresses.ipv4', { maxLength: 64 }),
        ipv6: normalizeOptionalString(iface.ipv6, 'MacAddresses.ipv6', { maxLength: 64 }),
        mac: normalizeOptionalString(iface.mac, 'MacAddresses.mac', { maxLength: 64 }),
      };
    }
  }
  return {
    Hostname: normalizeOptionalString(data.Hostname, 'Hostname'),
    OperatingSystem: normalizeOptionalString(data.OperatingSystem, 'OperatingSystem', {
      maxLength: 128,
    }),
    MacAddresses,
  };
}

// What each validator hands on: shape and bounds enforced, strings capped, but
// enums and clamping still to be decided by ClientManager. The managers take
// these types rather than `unknown`, so a validator and its consumer cannot
// drift apart unnoticed.
export type ValidatedAdoptionHeartbeat = ReturnType<typeof AdoptionHeartbeat>;
export type ValidatedHeartbeat = ReturnType<typeof Heartbeat>;
export type ValidatedSystemInfo = ReturnType<typeof SystemInfo>;
export type ValidatedUSBDevice = ReturnType<typeof USBDevice>;
export type ValidatedDisplay = ReturnType<typeof Display>;
export type ValidatedNetworkInterface = ReturnType<typeof NetworkInterfaces>[number];
export type ValidatedRunningApplications = ReturnType<typeof RunningApplications>;
export type ValidatedNetworkInterfaceDelta = ReturnType<typeof NetworkInterfaceDelta>;
export type ValidatedDisplayDelta = ReturnType<typeof DisplayDelta>;
export type ValidatedApplicationDelta = ReturnType<typeof ApplicationDelta>;
export type ValidatedAudioDevices = ReturnType<typeof AudioDevices>;
export type ValidatedPowerStatus = ReturnType<typeof PowerStatus>;
export type ValidatedTemperatures = ReturnType<typeof Temperatures>;
export type ValidatedStorageVolumes = ReturnType<typeof StorageVolumes>;
export type ValidatedServices = ReturnType<typeof Services>;
export type ValidatedServiceDelta = ReturnType<typeof ServiceDelta>;

export const Manager = {
  Ack,
  HandshakeUUID,
  AdoptionHeartbeat,
  Heartbeat,
  SystemInfo,
  USBDevice,
  USBDeviceList,
  DisplayList,
  NetworkInterfaces,
  RunningApplications,
  AudioDevices,
  PowerStatus,
  Temperatures,
  StorageVolumes,
  Services,
  ServiceDelta,
  NetworkInterfaceDelta,
  DisplayDelta,
  ApplicationDelta,
  RegisterActions,
  IntegratedEventFeedback,
  IntegratedState,
  RequestID,
  ExecutionError,
  DeploymentAnswer,
  ExecutionProgress,
  ExecutionOutput,
  LaunchScriptFailed,
  TerminalSessionID,
  TerminalAvailability,
  ElevationAvailability,
  TerminalOutput,
  TerminalExit,
  RemoteDesktopSessionID,
  RemoteDesktopAvailability,
  RemoteDesktopExit,
  RemoteDesktopOpenResult,
  RemoteDesktopStillResult,
  RemoteDesktopSourceMessage,
  RemoteDesktopFrame,
  FileTransferAvailability,
  FileTransferStartResult,
  FileTransferResult,
  FileTransferEnd,
  FileReply,
  FileJobStartResult,
  FileJobProgress,
};
