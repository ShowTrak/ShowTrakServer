// What a client reports is attached to and running on it: USB devices,
// displays, network interfaces and applications, as full snapshots and as
// incremental deltas. Part of the client-agent namespace validation (./index).
import {
  fail,
  isPlainObject,
  normalizeBoundedArray,
  normalizeOptionalFiniteNumber,
  normalizeOptionalString,
} from '../Validation/primitives';
import {
  normalizeDeviceState,
  normalizeFirmwareVersion,
  normalizeUSBLocation,
} from '../ClientManager/usb';
import type { USBDeviceState } from '@showtrak/protocol';

const MAX_USB_DEVICES = 512;
const MAX_DISPLAYS = 64;
export const MAX_NETWORK_INTERFACES = 64;
// A dual-stack NIC reports an IPv4 address plus a link-local and any number of
// global IPv6 addresses; a generous cap still bounds the payload.
const MAX_ADDRESSES_PER_INTERFACE = 64;
const MAX_RUNNING_APPLICATIONS = 4096;

export function USBDevice(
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

export function USBDeviceList(value: unknown) {
  const list = normalizeBoundedArray(value, 'USBDeviceList', { maxItems: MAX_USB_DEVICES });
  return list.map((device, index) => USBDevice(device, `USBDeviceList[${index}]`));
}

export function Display(value: unknown, fieldName = 'Display') {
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

export function DisplayList(value: unknown) {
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
export function NetworkInterfaces(value: unknown) {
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

// Hung-app, foreground and control support, as the client declares it. Absent on older
// clients, and kept absent so the server can tell "cannot say" from "no".
function ApplicationCapabilities(
  value: unknown
): { Responding: boolean; Foreground: boolean; Control?: true } | undefined {
  if (!isPlainObject(value)) return undefined;
  return {
    Responding: value.Responding === true,
    Foreground: value.Foreground === true,
    ...(value.Control === true ? { Control: true } : {}),
  };
}

// The focused application: absent (cannot say), a name, or null (none/unknown).
function ApplicationForeground(value: Record<string, unknown>, fieldName: string) {
  if (value.Foreground === undefined) return {};
  return {
    Foreground: normalizeOptionalString(value.Foreground, fieldName, { maxLength: 256 }),
  };
}

// An application's responsiveness, absent when the client cannot tell, and
// whether closing it takes administrator rights, absent when it does not.
function ApplicationFlags(item: Record<string, unknown>): {
  Responding?: boolean | null;
  Administrator?: true;
} {
  const flags: ReturnType<typeof ApplicationFlags> = {};
  if (item.Responding !== undefined) {
    flags.Responding = typeof item.Responding === 'boolean' ? item.Responding : null;
  }
  if (item.Administrator === true) flags.Administrator = true;
  return flags;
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

export function NetworkInterfaceDelta(value: unknown) {
  if (!isPlainObject(value)) fail('NetworkInterfaceDelta payload must be an object');
  return {
    Added: NetworkInterfaces(value.Added ?? []),
    Changed: NetworkInterfaces(value.Changed ?? []),
    Removed: RemovedKeys(value.Removed, 'NetworkInterfaceDelta.Removed', MAX_NETWORK_INTERFACES),
  };
}

export function DisplayDelta(value: unknown) {
  if (!isPlainObject(value)) fail('DisplayDelta payload must be an object');
  return {
    Added: DisplayList(value.Added ?? []),
    Changed: DisplayList(value.Changed ?? []),
    Removed: RemovedKeys(value.Removed, 'DisplayDelta.Removed', MAX_DISPLAYS),
  };
}

export function ApplicationDelta(value: unknown) {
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
        { Name, Count: Count && Count > 0 ? Math.floor(Count) : 1, ...ApplicationFlags(item) },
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

export function RunningApplications(value: unknown) {
  if (!isPlainObject(value)) fail('RunningApplications payload must be an object');
  let Items: Array<{ Name: string; Count: number } & ReturnType<typeof ApplicationFlags>> = [];
  if (value.Items !== undefined && value.Items !== null) {
    const list = normalizeBoundedArray(value.Items, 'Items', {
      maxItems: MAX_RUNNING_APPLICATIONS,
    });
    Items = list.flatMap((item, index) => {
      if (!isPlainObject(item)) fail(`Items[${index}] must be an object`);
      const Name = normalizeOptionalString(item.Name, `Items[${index}].Name`);
      if (!Name) return [];
      const Count = normalizeOptionalFiniteNumber(item.Count, `Items[${index}].Count`);
      return [{ Name, Count: Count === null ? 1 : Count, ...ApplicationFlags(item) }];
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
