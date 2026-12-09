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
  normalizeBoundedArray,
  normalizeFiniteNumber,
  normalizeIdentifier,
  normalizeOptionalFiniteNumber,
  normalizeOptionalString,
} from '../Validation/primitives';
import { INTEGRATED_EVENT_MAX_FEEDBACK_LENGTH } from '../Config/constants';
import {
  normalizeDeviceState,
  normalizeFirmwareVersion,
  normalizeUSBLocation,
} from '../ClientManager/usb';
import type {
  ElevationAvailability as ElevationAvailabilityPayload,
  TerminalAvailability as TerminalAvailabilityPayload,
  USBDeviceState,
} from '@showtrak/protocol';
import { TERMINAL_MAX_OUTPUT_CHARS } from '../../common/terminal';

const MAX_USB_DEVICES = 512;
const MAX_DISPLAYS = 64;
const MAX_NETWORK_INTERFACES = 64;
// A dual-stack NIC reports an IPv4 address plus a link-local and any number of
// global IPv6 addresses; a generous cap still bounds the payload.
const MAX_ADDRESSES_PER_INTERFACE = 64;
const MAX_RUNNING_APPLICATIONS = 4096;
const MAX_INTEGRATED_ACTIONS = 256;
// A large Dante/MADI rig still has a few dozen endpoints; this only bounds abuse.
const MAX_AUDIO_ENDPOINTS = 256;
// Every drive letter plus a rack of mounted shares; this only bounds abuse.
const MAX_STORAGE_VOLUMES = 128;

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

function USBDevice(
  value: unknown,
  fieldName = 'USBDevice'
): {
  VendorID?: number;
  ProductID?: number;
  ManufacturerName: string | null;
  ProductName: string | null;
  SerialNumber: string | null;
  Location?: string | null;
  FirmwareVersion?: string | null;
  DeviceState?: USBDeviceState | null;
} {
  if (!isPlainObject(value)) fail(`${fieldName} must be an object`);
  // The protocol types these as optional numbers, so an unreported id stays
  // absent rather than becoming null.
  const VendorID = normalizeOptionalFiniteNumber(value.VendorID, `${fieldName}.VendorID`);
  const ProductID = normalizeOptionalFiniteNumber(value.ProductID, `${fieldName}.ProductID`);
  return {
    ...(VendorID !== null ? { VendorID } : {}),
    ...(ProductID !== null ? { ProductID } : {}),
    ManufacturerName: normalizeOptionalString(
      value.ManufacturerName,
      `${fieldName}.ManufacturerName`
    ),
    ProductName: normalizeOptionalString(value.ProductName, `${fieldName}.ProductName`),
    SerialNumber: normalizeOptionalString(value.SerialNumber, `${fieldName}.SerialNumber`),
    // Reported by clients from 3.27.0. An ABSENT key means the client cannot
    // report it at all, so it stays absent; a value that does not parse is kept
    // as null (unknown) rather than refusing the device, whose presence is the
    // thing that matters most.
    ...(value.Location !== undefined ? { Location: normalizeUSBLocation(value.Location) } : {}),
    ...(value.FirmwareVersion !== undefined
      ? { FirmwareVersion: normalizeFirmwareVersion(value.FirmwareVersion) }
      : {}),
    ...(value.DeviceState !== undefined
      ? { DeviceState: normalizeDeviceState(value.DeviceState) }
      : {}),
  };
}

function USBDeviceList(value: unknown) {
  const list = normalizeBoundedArray(value, 'USBDeviceList', { maxItems: MAX_USB_DEVICES });
  return list.map((device, index) => USBDevice(device, `USBDeviceList[${index}]`));
}

function Display(value: unknown, fieldName = 'Display') {
  if (!isPlainObject(value)) fail(`${fieldName} must be an object`);
  const Bounds = isPlainObject(value.Bounds)
    ? {
        x: normalizeOptionalFiniteNumber(value.Bounds.x, `${fieldName}.Bounds.x`),
        y: normalizeOptionalFiniteNumber(value.Bounds.y, `${fieldName}.Bounds.y`),
        width: normalizeOptionalFiniteNumber(value.Bounds.width, `${fieldName}.Bounds.width`),
        height: normalizeOptionalFiniteNumber(value.Bounds.height, `${fieldName}.Bounds.height`),
      }
    : null;
  return {
    SessionID: normalizeOptionalString(value.SessionID, `${fieldName}.SessionID`, {
      maxLength: 128,
    }),
    ScreenNumber: normalizeOptionalFiniteNumber(value.ScreenNumber, `${fieldName}.ScreenNumber`),
    DisplayID: normalizeOptionalString(value.DisplayID, `${fieldName}.DisplayID`, {
      maxLength: 256,
    }),
    HardwareID: normalizeOptionalString(value.HardwareID, `${fieldName}.HardwareID`, {
      maxLength: 256,
    }),
    IsStableIdentity: value.IsStableIdentity === true,
    IdentitySource: normalizeOptionalString(value.IdentitySource, `${fieldName}.IdentitySource`, {
      maxLength: 32,
    }),
    Label: normalizeOptionalString(value.Label, `${fieldName}.Label`),
    Width: normalizeOptionalFiniteNumber(value.Width, `${fieldName}.Width`),
    Height: normalizeOptionalFiniteNumber(value.Height, `${fieldName}.Height`),
    ScaleFactor: normalizeOptionalFiniteNumber(value.ScaleFactor, `${fieldName}.ScaleFactor`),
    RefreshRate: normalizeOptionalFiniteNumber(value.RefreshRate, `${fieldName}.RefreshRate`),
    Rotation: normalizeOptionalFiniteNumber(value.Rotation, `${fieldName}.Rotation`),
    Internal: value.Internal === true,
    Primary: value.Primary === true,
    Bounds,
  };
}

function DisplayList(value: unknown) {
  const list = normalizeBoundedArray(value, 'DisplayList', { maxItems: MAX_DISPLAYS });
  return list.map((display, index) => Display(display, `DisplayList[${index}]`));
}

// One address on a reported interface. A single NIC carries several (IPv4 plus
// one or more IPv6), which is why the wire shape nests them.
function NetworkInterfaceAddress(value: unknown, fieldName: string) {
  if (!isPlainObject(value)) fail(`${fieldName} must be an object`);
  return {
    family: normalizeOptionalString(value.family, `${fieldName}.family`, { maxLength: 16 }),
    address: normalizeOptionalString(value.address, `${fieldName}.address`, { maxLength: 64 }),
    netmask: normalizeOptionalString(value.netmask, `${fieldName}.netmask`, { maxLength: 64 }),
    cidr: normalizeOptionalString(value.cidr, `${fieldName}.cidr`, { maxLength: 64 }),
    mac: normalizeOptionalString(value.mac, `${fieldName}.mac`, { maxLength: 64 }),
    internal: value.internal === true,
    scopeid: normalizeOptionalFiniteNumber(value.scopeid, `${fieldName}.scopeid`),
  };
}

/**
 * The client's `NetworkInterfaces` payload: `[{ name, addresses[] }]`.
 *
 * This validator previously reconstructed a FLAT, PascalCase shape
 * (`{ Name, Address, MAC, Family, Internal }`) that nothing on either side ever
 * produced or consumed. Because the reconstruction reads named fields off the
 * incoming object, every one of them resolved to undefined and the whole
 * payload was rewritten to nulls before any manager saw it; the client record
 * then stored `{ name: 'unknown', addresses: [] }` for every interface, and
 * CollectReportedMacAddresses found no MACs to ingest. The visible symptom was
 * Wi-Fi never appearing on a client, since a wired NIC still arrives separately
 * through SystemInfo's MacAddresses map while Wi-Fi only reaches the server here.
 *
 * The shape below is the one documented on `NetworkInterface` in the protocol
 * package, and the one the client-info modal reads.
 */
function NetworkInterfaces(value: unknown) {
  const list = normalizeBoundedArray(value, 'NetworkInterfaces', {
    maxItems: MAX_NETWORK_INTERFACES,
  });
  return list.map((item, index) => {
    const fieldName = `NetworkInterfaces[${index}]`;
    if (!isPlainObject(item)) fail(`${fieldName} must be an object`);
    const addresses = normalizeBoundedArray(item.addresses ?? [], `${fieldName}.addresses`, {
      maxItems: MAX_ADDRESSES_PER_INTERFACE,
    });
    return {
      name: normalizeOptionalString(item.name, `${fieldName}.name`, { maxLength: 128 }),
      addresses: addresses.map((address, addressIndex) =>
        NetworkInterfaceAddress(address, `${fieldName}.addresses[${addressIndex}]`)
      ),
      // Kept absent when the client did not send it: absent means "cannot
      // tell", which the critical router check must not read as "no router".
      ...(item.gateway !== undefined
        ? {
            gateway: normalizeOptionalString(item.gateway, `${fieldName}.gateway`, {
              maxLength: 64,
            }),
          }
        : {}),
    };
  });
}

// Health of the client's application collector. Shared by the full snapshot and
// the delta, which both carry it: a permission failure has to reach the UI
// whichever path the client is reporting on.
function RunningApplicationsStatus(value: unknown) {
  if (!isPlainObject(value)) return null;
  return {
    State: normalizeOptionalString(value.State, 'Status.State', { maxLength: 32 }) || 'ok',
    Message: normalizeOptionalString(value.Message, 'Status.Message', { maxLength: 512 }),
    Platform: normalizeOptionalString(value.Platform, 'Status.Platform', { maxLength: 32 }),
  };
}

// Hung-app and foreground support, as the client declares it. Absent on older
// clients, and kept absent so the server can tell "cannot say" from "no".
function ApplicationCapabilities(
  value: unknown
): { Responding: boolean; Foreground: boolean } | undefined {
  if (!isPlainObject(value)) return undefined;
  return { Responding: value.Responding === true, Foreground: value.Foreground === true };
}

// The focused application: absent (cannot say), a name, or null (none/unknown).
function ApplicationForeground(value: Record<string, unknown>, fieldName: string) {
  if (value.Foreground === undefined) return {};
  return {
    Foreground: normalizeOptionalString(value.Foreground, fieldName, { maxLength: 256 }),
  };
}

// An application's responsiveness: absent when the client cannot tell.
function ApplicationResponding(item: Record<string, unknown>) {
  if (item.Responding === undefined) return {};
  return { Responding: typeof item.Responding === 'boolean' ? item.Responding : null };
}

// --- Incremental telemetry -------------------------------------------------
// A delta is untrusted input like everything else here, and is bounded by the
// same per-domain caps as the full list it amends: a client cannot use a delta
// to smuggle in a larger payload than a snapshot would allow.

function RemovedKeys(value: unknown, fieldName: string, maxItems: number): string[] {
  const list = normalizeBoundedArray(value ?? [], fieldName, { maxItems });
  return list.flatMap((entry, index) => {
    const name = normalizeOptionalString(entry, `${fieldName}[${index}]`, { maxLength: 128 });
    return name ? [name] : [];
  });
}

function NetworkInterfaceDelta(value: unknown) {
  if (!isPlainObject(value)) fail('NetworkInterfaceDelta payload must be an object');
  return {
    Added: NetworkInterfaces(value.Added ?? []),
    Changed: NetworkInterfaces(value.Changed ?? []),
    Removed: RemovedKeys(value.Removed, 'NetworkInterfaceDelta.Removed', MAX_NETWORK_INTERFACES),
  };
}

function DisplayDelta(value: unknown) {
  if (!isPlainObject(value)) fail('DisplayDelta payload must be an object');
  return {
    Added: DisplayList(value.Added ?? []),
    Changed: DisplayList(value.Changed ?? []),
    Removed: RemovedKeys(value.Removed, 'DisplayDelta.Removed', MAX_DISPLAYS),
  };
}

function ApplicationDelta(value: unknown) {
  if (!isPlainObject(value)) fail('ApplicationDelta payload must be an object');
  const entries = (raw: unknown, fieldName: string) => {
    const list = normalizeBoundedArray(raw ?? [], fieldName, {
      maxItems: MAX_RUNNING_APPLICATIONS,
    });
    return list.flatMap((item, index) => {
      if (!isPlainObject(item)) fail(`${fieldName}[${index}] must be an object`);
      const Name = normalizeOptionalString(item.Name, `${fieldName}[${index}].Name`, {
        maxLength: 256,
      });
      if (!Name) return [];
      const Count = normalizeOptionalFiniteNumber(item.Count, `${fieldName}[${index}].Count`);
      return [
        { Name, Count: Count && Count > 0 ? Math.floor(Count) : 1, ...ApplicationResponding(item) },
      ];
    });
  };
  return {
    Started: entries(value.Started, 'ApplicationDelta.Started'),
    Changed: entries(value.Changed, 'ApplicationDelta.Changed'),
    Stopped: RemovedKeys(value.Stopped, 'ApplicationDelta.Stopped', MAX_RUNNING_APPLICATIONS),
    SampledAt: normalizeOptionalFiniteNumber(value.SampledAt, 'ApplicationDelta.SampledAt'),
    TotalCount: normalizeOptionalFiniteNumber(value.TotalCount, 'ApplicationDelta.TotalCount'),
    Truncated: value.Truncated === true,
    Status: RunningApplicationsStatus(value.Status),
    ...ApplicationForeground(value, 'ApplicationDelta.Foreground'),
    ...(ApplicationCapabilities(value.Capabilities)
      ? { Capabilities: ApplicationCapabilities(value.Capabilities) }
      : {}),
  };
}

function RunningApplications(value: unknown) {
  if (!isPlainObject(value)) fail('RunningApplications payload must be an object');
  let Items: Array<{ Name: string; Count: number; Responding?: boolean | null }> = [];
  if (value.Items !== undefined && value.Items !== null) {
    const list = normalizeBoundedArray(value.Items, 'Items', {
      maxItems: MAX_RUNNING_APPLICATIONS,
    });
    Items = list.flatMap((item, index) => {
      if (!isPlainObject(item)) fail(`Items[${index}] must be an object`);
      const Name = normalizeOptionalString(item.Name, `Items[${index}].Name`);
      if (!Name) return [];
      const Count = normalizeOptionalFiniteNumber(item.Count, `Items[${index}].Count`);
      return [{ Name, Count: Count === null ? 1 : Count, ...ApplicationResponding(item) }];
    });
  }
  const Status = RunningApplicationsStatus(value.Status);
  const Capabilities = ApplicationCapabilities(value.Capabilities);
  return {
    SampledAt: normalizeOptionalFiniteNumber(value.SampledAt, 'SampledAt'),
    TotalCount: normalizeOptionalFiniteNumber(value.TotalCount, 'TotalCount'),
    Truncated: value.Truncated === true,
    Items,
    Status,
    NoChanges: value.NoChanges === true,
    ...ApplicationForeground(value, 'Foreground'),
    ...(Capabilities ? { Capabilities } : {}),
  };
}

// --- Power and temperatures ---------------------------------------------------
// Shape and bounds only; meaning (enums, clamping) is decided by ClientManager.

const MAX_TEMPERATURE_SENSORS = 64;

function CollectorStatus(value: unknown, fieldName: string) {
  if (!isPlainObject(value)) return null;
  return {
    State: normalizeOptionalString(value.State, `${fieldName}.State`, { maxLength: 32 }),
    Message: normalizeOptionalString(value.Message, `${fieldName}.Message`, { maxLength: 512 }),
    Platform: normalizeOptionalString(value.Platform, `${fieldName}.Platform`, { maxLength: 32 }),
    Backend: normalizeOptionalString(value.Backend, `${fieldName}.Backend`, { maxLength: 64 }),
  };
}

/** The client's `PowerStatus` snapshot. */
function PowerStatus(value: unknown) {
  if (!isPlainObject(value)) fail('PowerStatus payload must be an object');
  let Battery: {
    Percent: number | null;
    Charging: boolean | null;
    TimeRemainingMinutes: number | null;
  } | null = null;
  if (value.Battery !== undefined && value.Battery !== null) {
    if (!isPlainObject(value.Battery)) fail('PowerStatus.Battery must be an object when present');
    Battery = {
      Percent: normalizeOptionalFiniteNumber(value.Battery.Percent, 'Battery.Percent'),
      Charging: OptionalBoolean(value.Battery.Charging),
      TimeRemainingMinutes: normalizeOptionalFiniteNumber(
        value.Battery.TimeRemainingMinutes,
        'Battery.TimeRemainingMinutes'
      ),
    };
  }
  return {
    SampledAt: normalizeOptionalFiniteNumber(value.SampledAt, 'SampledAt'),
    Status: CollectorStatus(value.Status, 'Status'),
    Battery,
    OnBattery: OptionalBoolean(value.OnBattery),
    LastSuspendAt: normalizeOptionalFiniteNumber(value.LastSuspendAt, 'LastSuspendAt'),
    LastResumeAt: normalizeOptionalFiniteNumber(value.LastResumeAt, 'LastResumeAt'),
  };
}

/** The client's `Temperatures` snapshot. */
function Temperatures(value: unknown) {
  if (!isPlainObject(value)) fail('Temperatures payload must be an object');
  const list = normalizeBoundedArray(value.Sensors ?? [], 'Sensors', {
    maxItems: MAX_TEMPERATURE_SENSORS,
  });
  const Sensors = list.flatMap((item, index) => {
    if (!isPlainObject(item)) fail(`Sensors[${index}] must be an object`);
    const Name = normalizeOptionalString(item.Name, `Sensors[${index}].Name`, { maxLength: 128 });
    const Celsius = normalizeOptionalFiniteNumber(item.Celsius, `Sensors[${index}].Celsius`);
    if (!Name || Celsius === null) return [];
    return [
      {
        Name,
        Kind: normalizeOptionalString(item.Kind, `Sensors[${index}].Kind`, { maxLength: 16 }),
        Celsius,
      },
    ];
  });
  return {
    SampledAt: normalizeOptionalFiniteNumber(value.SampledAt, 'SampledAt'),
    Status: CollectorStatus(value.Status, 'Status'),
    Sensors,
    ThermalState: normalizeOptionalString(value.ThermalState, 'ThermalState', { maxLength: 16 }),
  };
}

function OptionalBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** The client's `StorageVolumes` snapshot. */
function StorageVolumes(value: unknown) {
  if (!isPlainObject(value)) fail('StorageVolumes payload must be an object');
  const list = normalizeBoundedArray(value.Volumes ?? [], 'Volumes', {
    maxItems: MAX_STORAGE_VOLUMES,
  });
  const Volumes = list.flatMap((item, index) => {
    if (!isPlainObject(item)) fail(`Volumes[${index}] must be an object`);
    const field = (name: string) => `Volumes[${index}].${name}`;
    const MountPoint = normalizeOptionalString(item.MountPoint, field('MountPoint'), {
      maxLength: 512,
    });
    if (!MountPoint) return [];
    return [
      {
        MountPoint,
        Name: normalizeOptionalString(item.Name, field('Name')),
        FileSystem: normalizeOptionalString(item.FileSystem, field('FileSystem'), {
          maxLength: 64,
        }),
        Kind: normalizeOptionalString(item.Kind, field('Kind'), { maxLength: 16 }),
        TotalBytes: normalizeOptionalFiniteNumber(item.TotalBytes, field('TotalBytes')),
        FreeBytes: normalizeOptionalFiniteNumber(item.FreeBytes, field('FreeBytes')),
        ReadOnly: OptionalBoolean(item.ReadOnly),
        Health: normalizeOptionalString(item.Health, field('Health'), { maxLength: 16 }),
      },
    ];
  });
  return {
    SampledAt: normalizeOptionalFiniteNumber(value.SampledAt, 'SampledAt'),
    Status: CollectorStatus(value.Status, 'Status'),
    Volumes,
  };
}

function AudioEndpoint(value: unknown, fieldName: string) {
  if (!isPlainObject(value)) fail(`${fieldName} must be an object`);
  return {
    EndpointID: normalizeOptionalString(value.EndpointID, `${fieldName}.EndpointID`, {
      maxLength: 512,
    }),
    Direction: normalizeOptionalString(value.Direction, `${fieldName}.Direction`, {
      maxLength: 16,
    }),
    Name: normalizeOptionalString(value.Name, `${fieldName}.Name`),
    Manufacturer: normalizeOptionalString(value.Manufacturer, `${fieldName}.Manufacturer`),
    Transport: normalizeOptionalString(value.Transport, `${fieldName}.Transport`, {
      maxLength: 32,
    }),
    Channels: normalizeOptionalFiniteNumber(value.Channels, `${fieldName}.Channels`),
    SampleRate: normalizeOptionalFiniteNumber(value.SampleRate, `${fieldName}.SampleRate`),
    IsDefault: value.IsDefault === true,
    Volume: normalizeOptionalFiniteNumber(value.Volume, `${fieldName}.Volume`),
    Muted: OptionalBoolean(value.Muted),
  };
}

function AudioCapabilities(value: unknown) {
  if (!isPlainObject(value)) return null;
  const Scope = (raw: unknown, name: string) =>
    normalizeOptionalString(raw, `Capabilities.${name}`, { maxLength: 16 });
  return {
    DefaultDevice: value.DefaultDevice === true,
    Channels: value.Channels === true,
    SampleRate: value.SampleRate === true,
    Transport: value.Transport === true,
    InputVolume: Scope(value.InputVolume, 'InputVolume'),
    OutputVolume: Scope(value.OutputVolume, 'OutputVolume'),
    InputMute: Scope(value.InputMute, 'InputMute'),
    OutputMute: Scope(value.OutputMute, 'OutputMute'),
  };
}

/** The client's `AudioDevices` snapshot. Meaning (enums, dedupe) is decided by ClientManager. */
function AudioDevices(value: unknown) {
  if (!isPlainObject(value)) fail('AudioDevices payload must be an object');
  const list = normalizeBoundedArray(value.Endpoints ?? [], 'Endpoints', {
    maxItems: MAX_AUDIO_ENDPOINTS,
  });
  const Status = isPlainObject(value.Status)
    ? {
        State: normalizeOptionalString(value.Status.State, 'Status.State', { maxLength: 32 }),
        Message: normalizeOptionalString(value.Status.Message, 'Status.Message', {
          maxLength: 512,
        }),
        Platform: normalizeOptionalString(value.Status.Platform, 'Status.Platform', {
          maxLength: 32,
        }),
        Backend: normalizeOptionalString(value.Status.Backend, 'Status.Backend', {
          maxLength: 32,
        }),
      }
    : null;
  return {
    SampledAt: normalizeOptionalFiniteNumber(value.SampledAt, 'SampledAt'),
    Endpoints: list.map((endpoint, index) => AudioEndpoint(endpoint, `Endpoints[${index}]`)),
    Status,
    Capabilities: AudioCapabilities(value.Capabilities),
  };
}

// Integrated action catalogs are normalized again by
// ClientManager.SetIntegratedActions; here we only enforce the container
// shape and cap so a hostile payload cannot blow up memory first.
function RegisterActions(value: unknown): unknown[] {
  return normalizeBoundedArray(value, 'RegisterActions', { maxItems: MAX_INTEGRATED_ACTIONS });
}

function IntegratedState(state: unknown, message: unknown): [string, string | null] {
  if (typeof state !== 'string') fail('State must be a string');
  return [
    state.trim().slice(0, 32),
    normalizeOptionalString(message, 'Message', { maxLength: 512 }),
  ];
}

// Progress line for an in-flight integrated event. Over-long messages are
// trimmed to the cap rather than rejected: a chatty handler should not have its
// event torn down over a status string.
function IntegratedEventFeedback(value: unknown): string {
  if (typeof value !== 'string') fail('Message must be a string');
  const Trimmed = value.trim();
  if (!Trimmed) fail('Message cannot be empty');
  return Trimmed.slice(0, INTEGRATED_EVENT_MAX_FEEDBACK_LENGTH);
}

// The acknowledgement function a client passed with a request. Its payload type
// is whatever the server replies with, so the caller names it.
function Ack<Payload = unknown>(value: unknown, eventName: string): (payload: Payload) => void {
  if (typeof value !== 'function') fail(`${eventName} requires an ack callback`);
  return value as (payload: Payload) => void;
}

// Execution request ids are server-generated UUIDs echoed back by the client.
function RequestID(value: unknown): string {
  return normalizeIdentifier(value, 'RequestID');
}

// A batch of console output from a running script. Bounded on both axes: the
// number of chunks and each chunk's text. A chunk that is too long is cut, not
// rejected, so a script that prints one enormous line still shows its start.
const MAX_OUTPUT_CHUNKS = 256;
const MAX_OUTPUT_CHUNK_LENGTH = 32 * 1024;
function ExecutionOutput(
  chunks: unknown,
  truncated: unknown
): [Array<{ Stream: 'stdout' | 'stderr'; Text: string }>, boolean] {
  if (!Array.isArray(chunks)) fail('Output chunks must be an array');
  if (chunks.length > MAX_OUTPUT_CHUNKS) fail(`Too many output chunks (max ${MAX_OUTPUT_CHUNKS})`);
  const out: Array<{ Stream: 'stdout' | 'stderr'; Text: string }> = [];
  for (const chunk of chunks) {
    if (!isPlainObject(chunk)) fail('Output chunk must be an object');
    const Stream =
      chunk.Stream === 'stderr' ? 'stderr' : chunk.Stream === 'stdout' ? 'stdout' : null;
    if (!Stream) fail('Output chunk Stream must be stdout or stderr');
    if (typeof chunk.Text !== 'string') fail('Output chunk Text must be a string');
    if (!chunk.Text) continue;
    out.push({ Stream, Text: chunk.Text.slice(0, MAX_OUTPUT_CHUNK_LENGTH) });
  }
  return [out, truncated === true];
}

// --- Live Terminal ---------------------------------------------------------------

// A session id is chosen by this server and echoed back by the client.
function TerminalSessionID(value: unknown): string {
  return normalizeIdentifier(value, 'SessionID');
}

const MAX_TERMINAL_SHELLS = 16;
const TERMINAL_UNAVAILABLE_REASONS = new Set(['disabled', 'unencrypted', 'unsupported']);

// What a client says it can offer. Anything unrecognised reads as "nothing".
function TerminalAvailability(value: unknown): TerminalAvailabilityPayload {
  if (!isPlainObject(value)) fail('TerminalAvailability must be an object');
  const Shells: TerminalAvailabilityPayload['Shells'] = [];
  const Listed = Array.isArray(value.Shells) ? value.Shells.slice(0, MAX_TERMINAL_SHELLS) : [];
  for (const Shell of Listed) {
    if (!isPlainObject(Shell)) continue;
    if (typeof Shell.ID !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(Shell.ID)) {
      continue;
    }
    const Label = typeof Shell.Label === 'string' ? Shell.Label.trim().slice(0, 64) : '';
    if (Shells.some((Known) => Known.ID === Shell.ID)) continue;
    // Only ever a plain true: anything else is an ordinary shell.
    Shells.push(
      Shell.Elevated === true
        ? { ID: Shell.ID, Label: Label || Shell.ID, Elevated: true }
        : { ID: Shell.ID, Label: Label || Shell.ID }
    );
  }
  const Available = value.Available === true && Shells.length > 0;
  const Reason =
    typeof value.Reason === 'string' && TERMINAL_UNAVAILABLE_REASONS.has(value.Reason)
      ? (value.Reason as TerminalAvailabilityPayload['Reason'])
      : null;
  return {
    Available,
    Reason: Available ? null : Reason || 'unsupported',
    Shells: Available ? Shells : [],
  };
}

const ELEVATION_UNAVAILABLE_REASONS = new Set([
  'not-installed',
  'unencrypted',
  'unsupported',
  'start-failed',
]);

// Whether a client can run things as administrator. Anything unrecognised
// reads as "it cannot".
function ElevationAvailability(value: unknown): ElevationAvailabilityPayload {
  if (!isPlainObject(value)) fail('ElevationAvailability must be an object');
  const Available = value.Available === true;
  const Reason =
    typeof value.Reason === 'string' && ELEVATION_UNAVAILABLE_REASONS.has(value.Reason)
      ? (value.Reason as ElevationAvailabilityPayload['Reason'])
      : null;
  return {
    Available,
    Reason: Available ? null : Reason || 'unsupported',
    // The client itself being an administrator is the only other way.
    Mode: Available ? (value.Mode === 'native' ? 'native' : 'helper') : null,
  };
}

// One batch of a shell's output. Rejected when oversized, never cut: this is a
// stream of terminal control sequences, and half of one corrupts the screen.
function TerminalOutput(value: unknown): string {
  if (typeof value !== 'string') fail('Terminal output must be a string');
  if (value.length > TERMINAL_MAX_OUTPUT_CHARS) fail('Terminal output is too large');
  return value;
}

function TerminalExit(value: unknown): {
  ExitCode: number | null;
  Signal: number | null;
  Reason: string | null;
} {
  const Info = isPlainObject(value) ? value : {};
  const Whole = (Candidate: unknown): number | null =>
    typeof Candidate === 'number' && Number.isInteger(Candidate) ? Candidate : null;
  return {
    ExitCode: Whole(Info.ExitCode),
    Signal: Whole(Info.Signal),
    Reason:
      typeof Info.Reason === 'string' && /^[a-z][a-z-]{0,39}$/.test(Info.Reason)
        ? Info.Reason
        : null,
  };
}

function ExecutionError(value: unknown): string | null {
  if (value === null || value === undefined || value === false) return null;
  if (typeof value === 'string') return value.slice(0, 2048);
  if (value instanceof Error) return String(value.message || value).slice(0, 2048);
  fail('Error must be a string or null');
}

function ExecutionProgress(progress: unknown, statusText: unknown): [number, string | null] {
  const n = normalizeFiniteNumber(progress, 'Progress');
  return [
    Math.max(0, Math.min(100, n)),
    normalizeOptionalString(statusText, 'StatusText', { maxLength: 512 }),
  ];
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
  NetworkInterfaceDelta,
  DisplayDelta,
  ApplicationDelta,
  RegisterActions,
  IntegratedEventFeedback,
  IntegratedState,
  RequestID,
  ExecutionError,
  ExecutionProgress,
  ExecutionOutput,
  TerminalSessionID,
  TerminalAvailability,
  ElevationAvailability,
  TerminalOutput,
  TerminalExit,
};
