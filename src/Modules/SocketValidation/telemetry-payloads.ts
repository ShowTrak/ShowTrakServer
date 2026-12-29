// Collector snapshots a client reports: power, temperatures, storage volumes
// and audio devices. Part of the client-agent namespace validation (./index).
import {
  fail,
  isPlainObject,
  normalizeBoundedArray,
  normalizeOptionalFiniteNumber,
  normalizeOptionalString,
} from '../Validation/primitives';

// A large Dante/MADI rig still has a few dozen endpoints; this only bounds abuse.
const MAX_AUDIO_ENDPOINTS = 256;
// Every drive letter plus a rack of mounted shares; this only bounds abuse.
const MAX_STORAGE_VOLUMES = 128;

// --- Power and temperatures ---------------------------------------------------
// Shape and bounds only; meaning (enums, clamping) is decided by ClientManager.

const MAX_TEMPERATURE_SENSORS = 64;

export function CollectorStatus(value: unknown, fieldName: string) {
  if (!isPlainObject(value)) return null;
  return {
    State: normalizeOptionalString(value.State, `${fieldName}.State`, { maxLength: 32 }),
    Message: normalizeOptionalString(value.Message, `${fieldName}.Message`, { maxLength: 512 }),
    Platform: normalizeOptionalString(value.Platform, `${fieldName}.Platform`, { maxLength: 32 }),
    Backend: normalizeOptionalString(value.Backend, `${fieldName}.Backend`, { maxLength: 64 }),
  };
}

/** The client's `PowerStatus` snapshot. */
export function PowerStatus(value: unknown) {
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
export function Temperatures(value: unknown) {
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
export function StorageVolumes(value: unknown) {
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
export function AudioDevices(value: unknown) {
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
