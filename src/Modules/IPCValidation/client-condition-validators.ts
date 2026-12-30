// Validators for the conditions a client's monitored entities are held to: USB
// devices, applications and displays (with the MAC address typed for a client),
// audio endpoints, network interfaces, storage volumes and system checks.
// registerClientValidators registers each group, in this file's order.
import { fail, isPlainObject, normalizeNonEmptyString } from './primitives';
import { NormalizeMacAddress } from '../MacAddress';
import { IsNetmask, NormalizeIPText, ParseIP } from '../ClientManager/network';
import {
  IsSystemCheckKey,
  MAX_SUSTAIN_SECONDS,
  MAX_TEMPERATURE_CELSIUS,
  MAX_UPTIME_DAYS,
} from '../ClientManager/system-checks';
import { MAX_FREE_GB, MAX_FREE_PERCENT } from '../ClientManager/storage';
import type { IPCValidationManager } from './index';
import type {
  ClientSystemCheckPayload,
  AudioLevelRequest,
  CriticalAudioDevicePayload,
  CriticalNetworkInterfacePayload,
  CriticalServicePayload,
  ServiceControlRequest,
  CriticalStorageVolumePayload,
  CriticalDisplayPayload,
  CriticalUSBConditionOptions,
} from '@showtrak/protocol';

// Whether the request carries `key`: present, and not undefined.
function hasValue(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined;
}

// Copy each yes/no condition in `keys` that the request carries onto `out`,
// refusing anything but a boolean.
function copyBooleanConditions<K extends string>(
  value: Record<string, unknown>,
  keys: readonly K[],
  out: Partial<Record<K, boolean>>
): void {
  for (const key of keys) {
    if (!hasValue(value, key)) continue;
    if (typeof value[key] !== 'boolean') fail(`${key} must be true or false`);
    out[key] = value[key] as boolean;
  }
}

// --- USB devices, applications and displays ---------------------------------

const USB_CONDITION_KEYS = [
  'RequirePresent',
  'CheckLocation',
  'CheckFirmware',
  'RequireNoError',
] as const;

const DISPLAY_CONDITION_KEYS = [
  'RequirePresent',
  'RequirePrimary',
  'CheckResolution',
  'CheckRefreshRate',
  'CheckScale',
  'CheckRotation',
  'CheckPosition',
] as const;

// The conditions a USB mark request may set. Requests from before conditions
// existed carry none of them, which keeps every condition as it is.
function USBConditionOptions(value: Record<string, unknown>): CriticalUSBConditionOptions {
  const out: CriticalUSBConditionOptions = {};
  copyBooleanConditions(value, USB_CONDITION_KEYS, out);
  return out;
}

// A USB name the device may not report (generic devices often have no
// manufacturer string). Electron IPC keeps keys whose value is undefined, so
// absent, null and blank all mean "not given" rather than a bad value.
function USBNameOrNull(value: unknown, fieldName: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && !value.trim()) return null;
  return normalizeNonEmptyString(value, fieldName, { minLength: 1, maxLength: 256 });
}

export function registerDeviceConditionValidators(Manager: IPCValidationManager): void {
  Manager.USBSerialNumber = (value: unknown, fieldName = 'SerialNumber') => {
    return normalizeNonEmptyString(value, fieldName, {
      minLength: 1,
      maxLength: 256,
    }).toUpperCase();
  };

  Manager.CriticalUSBDevicePayload = (value: unknown) => {
    if (!isPlainObject(value)) {
      fail('Monitored USB payload must be an object');
    }
    return {
      ...USBConditionOptions(value),
      SerialNumber: Manager.USBSerialNumber(value.SerialNumber),
      ManufacturerName: USBNameOrNull(value.ManufacturerName, 'ManufacturerName'),
      ProductName: USBNameOrNull(value.ProductName, 'ProductName'),
    };
  };

  Manager.CriticalUSBNamePayload = (value: unknown) => {
    if (!isPlainObject(value)) {
      fail('Monitored USB payload must be an object');
    }
    return {
      ...USBConditionOptions(value),
      ManufacturerName: USBNameOrNull(value.ManufacturerName, 'ManufacturerName'),
      ProductName: USBNameOrNull(value.ProductName, 'ProductName'),
    };
  };

  Manager.CriticalApplicationPayload = (value: unknown) => {
    if (!isPlainObject(value)) {
      fail('Monitored application payload must be an object');
    }
    const Conditions: Record<string, boolean> = {};
    for (const Key of ['RequireResponding', 'RequireForeground'] as const) {
      if (value[Key] === undefined) continue;
      if (typeof value[Key] !== 'boolean') fail(`${Key} must be a boolean when present`);
      Conditions[Key] = value[Key] as boolean;
    }
    return {
      Name: normalizeNonEmptyString(value.Name, 'Name', {
        minLength: 1,
        maxLength: 256,
      }),
      ...Conditions,
    };
  };

  Manager.ApplicationControlRequest = (value: unknown) => {
    if (!isPlainObject(value)) fail('Application request must be an object');
    const { Action } = value;
    if (
      Action !== 'start' &&
      Action !== 'stop' &&
      Action !== 'force-stop' &&
      Action !== 'restart'
    ) {
      fail('Action must be "start", "stop", "force-stop" or "restart"');
    }
    const Name = normalizeNonEmptyString(value.Name, 'Name', { minLength: 1, maxLength: 256 });
    return { Name, Action };
  };

  Manager.DisplayID = (value: unknown, fieldName = 'DisplayID') => {
    return normalizeNonEmptyString(value, fieldName, {
      minLength: 1,
      maxLength: 256,
    });
  };

  Manager.MacAddress = (value: unknown, fieldName = 'MacAddress') => {
    const Raw = normalizeNonEmptyString(value, fieldName, { minLength: 1, maxLength: 64 });
    const Normalized = NormalizeMacAddress(Raw);
    if (!Normalized) fail(`${fieldName} must be a valid MAC address`);
    return Normalized as string;
  };

  // The baseline is always captured server-side from what the client reports,
  // so a request only says which conditions to guard. Older callers also sent
  // the display's Label/Width/Height/RefreshRate/ScaleFactor; those are ignored.
  Manager.CriticalDisplayPayload = (value: unknown) => {
    if (!isPlainObject(value)) {
      fail('Monitored display payload must be an object');
    }
    const out: CriticalDisplayPayload = {
      DisplayID: Manager.DisplayID(value.DisplayID),
    };
    copyBooleanConditions(value, DISPLAY_CONDITION_KEYS, out);
    return out;
  };
}

// --- Audio endpoints ----------------------------------------------------------

const AUDIO_CONDITION_KEYS = [
  'RequireDefault',
  'RequireUnmuted',
  'CheckChannels',
  'CheckSampleRate',
] as const;

// A 0-100 level for a critical bound: null clears it.
function OptionalLevel(raw: unknown, name: string): number | null {
  if (raw === null || raw === '') return null;
  const num = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(num)) fail(`${name} must be a number`);
  if (num < 0 || num > 100) fail(`${name} must be between 0 and 100`);
  return Math.round(num);
}

export function registerAudioConditionValidators(Manager: IPCValidationManager): void {
  Manager.AudioEndpointID = (value: unknown, fieldName = 'EndpointID') => {
    return normalizeNonEmptyString(value, fieldName, { minLength: 1, maxLength: 512 });
  };

  Manager.CriticalAudioDevicePayload = (value: unknown) => {
    if (!isPlainObject(value)) fail('Monitored audio device payload must be an object');
    const out: CriticalAudioDevicePayload = {
      EndpointID: Manager.AudioEndpointID(value.EndpointID),
    };
    copyBooleanConditions(value, AUDIO_CONDITION_KEYS, out);
    if (hasValue(value, 'MinVolume')) out.MinVolume = OptionalLevel(value.MinVolume, 'MinVolume');
    if (hasValue(value, 'MaxVolume')) out.MaxVolume = OptionalLevel(value.MaxVolume, 'MaxVolume');
    if (
      out.MinVolume !== undefined &&
      out.MaxVolume !== undefined &&
      out.MinVolume !== null &&
      out.MaxVolume !== null &&
      out.MinVolume > out.MaxVolume
    ) {
      fail('MinVolume cannot be above MaxVolume');
    }
    return out;
  };

  Manager.AudioLevelRequest = (value: unknown) => {
    if (!isPlainObject(value)) fail('Audio level request must be an object');
    const out: AudioLevelRequest = { EndpointID: Manager.AudioEndpointID(value.EndpointID) };
    if (value.Volume !== undefined && value.Volume !== null) {
      const level = OptionalLevel(value.Volume, 'Volume');
      if (level !== null) out.Volume = level;
    }
    if (value.Muted !== undefined && value.Muted !== null) {
      if (typeof value.Muted !== 'boolean') fail('Muted must be true or false');
      out.Muted = value.Muted;
    }
    if (out.Volume === undefined && out.Muted === undefined) {
      fail('Audio level request must set Volume or Muted');
    }
    return out;
  };
}

// --- Network interfaces -------------------------------------------------------

const NETWORK_ADDRESS_KEYS = ['Address', 'RangeStart', 'RangeEnd', 'Netmask', 'Gateway'] as const;

// An IP address condition: null (or empty) stops guarding it.
function OptionalAddress(raw: unknown, name: string): string | null {
  if (raw === null || (typeof raw === 'string' && raw.trim() === '')) return null;
  if (typeof raw !== 'string') fail(`${name} must be an IP address`);
  const normalized = NormalizeIPText(raw);
  if (!normalized) fail(`${name} must be an IP address`);
  return normalized as string;
}

export function registerNetworkConditionValidators(Manager: IPCValidationManager): void {
  Manager.NetworkInterfaceName = (value: unknown, fieldName = 'Name') => {
    return normalizeNonEmptyString(value, fieldName, { minLength: 1, maxLength: 128 });
  };

  Manager.CriticalNetworkInterfacePayload = (value: unknown) => {
    if (!isPlainObject(value)) fail('Monitored network interface payload must be an object');
    const out: CriticalNetworkInterfacePayload = {
      Name: Manager.NetworkInterfaceName(value.Name),
    };
    if (hasValue(value, 'Family')) {
      if (value.Family !== 'IPv4' && value.Family !== 'IPv6') fail('Family must be IPv4 or IPv6');
      out.Family = value.Family;
    }
    if (hasValue(value, 'RequirePresent')) {
      if (typeof value.RequirePresent !== 'boolean') fail('RequirePresent must be true or false');
      out.RequirePresent = value.RequirePresent as boolean;
    }
    for (const key of NETWORK_ADDRESS_KEYS) {
      if (hasValue(value, key)) out[key] = OptionalAddress(value[key], key);
    }
    if (out.Netmask && !IsNetmask(out.Netmask)) fail('Netmask must be a subnet mask');
    if (
      hasValue(value, 'RangeStart') !== hasValue(value, 'RangeEnd') ||
      !!out.RangeStart !== !!out.RangeEnd
    ) {
      fail('RangeStart and RangeEnd must be set together');
    }
    if (out.RangeStart && out.RangeEnd) {
      const start = ParseIP(out.RangeStart)!;
      const end = ParseIP(out.RangeEnd)!;
      if (start.Family !== end.Family) fail('RangeStart and RangeEnd must be the same family');
      if (start.Value > end.Value) fail('RangeStart cannot be after RangeEnd');
    }
    return out;
  };
}

// --- Storage volumes ----------------------------------------------------------

const STORAGE_CONDITION_KEYS = ['RequireWritable', 'RequireHealthy'] as const;

// A free-space limit: a whole number from 1 to max, or null to stop guarding it.
function StorageLimit(
  value: Record<string, unknown>,
  key: 'MinFreePercent' | 'MinFreeGB',
  max: number
): number | null {
  const raw = value[key];
  if (raw === null) return null;
  const n = Number(raw);
  if (raw === '' || typeof raw === 'boolean' || !Number.isInteger(n) || n < 1 || n > max) {
    fail(`${key} must be a whole number from 1 to ${max}`);
  }
  return n;
}

export function registerStorageConditionValidators(Manager: IPCValidationManager): void {
  Manager.StorageMountPoint = (value: unknown, fieldName = 'MountPoint') => {
    return normalizeNonEmptyString(value, fieldName, { minLength: 1, maxLength: 512 });
  };

  // A monitored volume's conditions. A limit is a whole number in range, or
  // null to stop guarding it; the yes/no conditions are booleans.
  Manager.CriticalStorageVolumePayload = (value: unknown) => {
    if (!isPlainObject(value)) fail('Monitored volume payload must be an object');
    const out: CriticalStorageVolumePayload = {
      MountPoint: Manager.StorageMountPoint(value.MountPoint),
    };
    if (hasValue(value, 'MinFreePercent')) {
      out.MinFreePercent = StorageLimit(value, 'MinFreePercent', MAX_FREE_PERCENT);
    }
    if (hasValue(value, 'MinFreeGB')) out.MinFreeGB = StorageLimit(value, 'MinFreeGB', MAX_FREE_GB);
    copyBooleanConditions(value, STORAGE_CONDITION_KEYS, out);
    return out;
  };
}

// --- Services -------------------------------------------------------------------

function ServiceIdentity(
  value: Record<string, unknown>
): Pick<ServiceControlRequest, 'Name' | 'Scope'> {
  const Name = normalizeNonEmptyString(value.Name, 'Name', { minLength: 1, maxLength: 512 });
  if (value.Scope !== 'system' && value.Scope !== 'user') {
    fail('Scope must be "system" or "user"');
  }
  return { Name, Scope: value.Scope };
}

export function registerServiceConditionValidators(Manager: IPCValidationManager): void {
  // CriticalService.Key: the scope and the name, so a little longer than a name.
  Manager.ServiceKey = (value: unknown, fieldName = 'Service') => {
    return normalizeNonEmptyString(value, fieldName, { minLength: 1, maxLength: 520 });
  };

  Manager.CriticalServicePayload = (value: unknown) => {
    if (!isPlainObject(value)) fail('Monitored service payload must be an object');
    const out: CriticalServicePayload = ServiceIdentity(value);
    if (hasValue(value, 'Expected')) {
      if (value.Expected !== 'running' && value.Expected !== 'stopped') {
        fail('Expected must be "running" or "stopped"');
      }
      out.Expected = value.Expected;
    }
    return out;
  };

  Manager.ServiceControlRequest = (value: unknown) => {
    if (!isPlainObject(value)) fail('Service request must be an object');
    const { Action } = value;
    if (Action !== 'start' && Action !== 'stop' && Action !== 'restart') {
      fail('Action must be "start", "stop" or "restart"');
    }
    return { ...ServiceIdentity(value), Action };
  };
}

// --- System checks ------------------------------------------------------------

// The fields each check accepts.
const SYSTEM_CHECK_FIELDS: Record<string, string[]> = {
  cpu: ['MaxPercent', 'SustainSeconds'],
  ram: ['MaxPercent', 'SustainSeconds'],
  uptime: ['MaxDays'],
  power: ['RequireMains', 'MinBatteryPercent', 'ChargingBelowPercent'],
  thermal: ['MaxCelsius', 'MaxThermalState'],
};

// A whole-number field of a system-check edit, from Min to Max; null stops
// guarding it where the field allows that.
function WholeSystemCheckField(
  value: Record<string, unknown>,
  Field: string,
  Min: number,
  Max: number,
  Nullable = true
): number | null {
  const Raw = value[Field];
  if (Raw === null && Nullable) return null;
  const n = Number(Raw);
  if (
    Raw === null ||
    Raw === '' ||
    typeof Raw === 'boolean' ||
    !Number.isInteger(n) ||
    n < Min ||
    n > Max
  ) {
    fail(`${Field} must be a whole number from ${Min} to ${Max}`);
  }
  return n;
}

export function registerSystemCheckValidators(Manager: IPCValidationManager): void {
  Manager.SystemCheckKey = (value: unknown) => {
    if (!IsSystemCheckKey(value)) fail('Key must be one of cpu, ram, uptime, power, thermal');
    return value;
  };

  // A system-check edit. Each field is checked against the check it belongs
  // to, so a stray field from another check is refused rather than ignored.
  Manager.ClientSystemCheckPayload = (value: unknown) => {
    if (!isPlainObject(value)) fail('System check payload must be an object');
    const Key = Manager.SystemCheckKey(value.Key);
    const out: ClientSystemCheckPayload = { Key };
    for (const Field of Object.keys(value)) {
      if (Field === 'Key' || value[Field] === undefined) continue;
      if (!SYSTEM_CHECK_FIELDS[Key]!.includes(Field)) {
        fail(`${Field} does not apply to the ${Key} check`);
      }
      switch (Field) {
        case 'MaxPercent':
          out.MaxPercent = WholeSystemCheckField(value, Field, 1, 100);
          break;
        case 'SustainSeconds':
          out.SustainSeconds = WholeSystemCheckField(
            value,
            Field,
            0,
            MAX_SUSTAIN_SECONDS,
            false
          ) as number;
          break;
        case 'MaxDays':
          out.MaxDays = WholeSystemCheckField(value, Field, 1, MAX_UPTIME_DAYS);
          break;
        case 'RequireMains':
          if (typeof value.RequireMains !== 'boolean') fail('RequireMains must be true or false');
          out.RequireMains = value.RequireMains as boolean;
          break;
        case 'MinBatteryPercent':
          out.MinBatteryPercent = WholeSystemCheckField(value, Field, 1, 100);
          break;
        case 'ChargingBelowPercent':
          out.ChargingBelowPercent = WholeSystemCheckField(value, Field, 1, 100);
          break;
        case 'MaxCelsius':
          out.MaxCelsius = WholeSystemCheckField(value, Field, 1, MAX_TEMPERATURE_CELSIUS);
          break;
        case 'MaxThermalState': {
          const State = value.MaxThermalState;
          if (State !== null && State !== 'nominal' && State !== 'fair' && State !== 'serious') {
            fail('MaxThermalState must be nominal, fair or serious');
          }
          out.MaxThermalState = State as ClientSystemCheckPayload['MaxThermalState'];
          break;
        }
      }
    }
    return out;
  };
}
