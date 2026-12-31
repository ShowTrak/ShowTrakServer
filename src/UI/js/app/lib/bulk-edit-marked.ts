// What each kind of thing looks like just after Monitor is pressed on it: the
// thing as the client reports it, with the conditions the server gives a first
// mark. A bulk edit shows these before anything is saved.
//
// Mirrors resolveCritical*Entry, resolveUSBConditions and DefaultSystemCheck in
// src/Modules/ClientManager; test/bulk-edit-marked.test.js holds the two together.
import type {
  AudioCapabilities,
  AudioEndpointView,
  ClientDisplayView,
  ClientServiceView,
  ClientSystemCheckKey,
  ClientSystemChecks,
  ClientView,
  NetworkCapabilities,
  NetworkInterfaceView,
  RunningApplicationViewItem,
  StorageVolumeView,
  USBDeviceView,
} from '@showtrak/protocol';
import { STORAGE_DEFAULT_MIN_FREE_PERCENT } from '../../../../common/storage-volumes';
import { HomeFamily, PrimaryAddress } from './network-interfaces';

function DefaultSystemChecks(Client: ClientView): ClientSystemChecks {
  const Power = Client.PowerStatus;
  const Thermal = Client.Temperatures;
  const NoBattery = !!Power && Power.Status.State === 'ok' && !Power.Battery;
  const HasSensors = !!Thermal && Thermal.Sensors.length > 0;
  const HasState = !!Thermal && Thermal.ThermalState !== null;
  // Only a machine that reports one of the two is known not to report the other.
  const Read = !!Thermal && Thermal.Status.State === 'ok' && (HasSensors || HasState);
  return {
    Cpu: { MaxPercent: 90, SustainSeconds: 60 },
    Ram: { MaxPercent: 90, SustainSeconds: 60 },
    Uptime: { MaxDays: 1 },
    Power: {
      RequireMains: true,
      MinBatteryPercent: NoBattery ? null : 20,
      ChargingBelowPercent: null,
    },
    Thermal: {
      MaxCelsius: Read && !HasSensors ? null : 85,
      MaxThermalState: Read && !HasState ? null : 'fair',
    },
  };
}

const SYSTEM_CHECK_FIELD: Record<ClientSystemCheckKey, keyof ClientSystemChecks> = {
  cpu: 'Cpu',
  ram: 'Ram',
  uptime: 'Uptime',
  power: 'Power',
  thermal: 'Thermal',
};

export function WithSystemCheck(Client: ClientView, Key: ClientSystemCheckKey): ClientView {
  const Field = SYSTEM_CHECK_FIELD[Key];
  const Checks = {
    Cpu: null,
    Ram: null,
    Uptime: null,
    Power: null,
    Thermal: null,
    ...Client.SystemChecks,
    [Field]: DefaultSystemChecks(Client)[Field],
  } as ClientSystemChecks;
  return { ...Client, SystemChecks: Checks };
}

export function MarkedApplication(App: RunningApplicationViewItem): RunningApplicationViewItem {
  return { ...App, IsCritical: true, RequireResponding: true, RequireForeground: false };
}

export function MarkedService(Service: ClientServiceView): ClientServiceView {
  return { ...Service, IsCritical: true, Expected: 'running', Issues: [] };
}

export function MarkedUSBDevice(Device: USBDeviceView): USBDeviceView {
  return {
    ...Device,
    IsCritical: true,
    Issues: [],
    Critical: {
      SerialNumber: String(Device.SerialNumber || ''),
      ManufacturerName: Device.ManufacturerName ?? null,
      ProductName: Device.ProductName ?? null,
      Timestamp: null,
      RequirePresent: true,
      Location: null,
      FirmwareVersion: null,
      RequireNoError: true,
    },
  };
}

const PositiveWhole = (Value: unknown): number | null => {
  const Rounded = Math.round(Number(Value));
  return Number.isFinite(Rounded) && Rounded > 0 ? Rounded : null;
};

export function MarkedDisplay(Display: ClientDisplayView): ClientDisplayView {
  const Scale = Number(Display.ScaleFactor);
  const Pixels = (Points: unknown) => {
    const Value = PositiveWhole(Points);
    return Value === null ? null : Math.round(Value * (Scale > 0 ? Scale : 1));
  };
  const Width = Pixels(Display.Width);
  const Height = Pixels(Display.Height);
  return {
    ...Display,
    IsCritical: true,
    Issues: [],
    Critical: {
      DisplayID: String(Display.DisplayID),
      Label: Display.Label || null,
      RequirePresent: true,
      Width: Height === null ? null : Width,
      Height: Width === null ? null : Height,
      RefreshRate: PositiveWhole(Display.RefreshRate),
      ScaleFactor: null,
      Rotation: null,
      RequirePrimary: false,
      PositionX: null,
      PositionY: null,
      Timestamp: null,
    },
  };
}

export function MarkedEndpoint(
  Endpoint: AudioEndpointView,
  Capabilities: AudioCapabilities | null
): AudioEndpointView {
  return {
    ...Endpoint,
    IsCritical: true,
    Issues: [],
    Critical: {
      EndpointID: Endpoint.EndpointID,
      Direction: Endpoint.Direction,
      Name: Endpoint.Name,
      Channels: Endpoint.Channels ?? null,
      SampleRate: Endpoint.SampleRate ?? null,
      RequireDefault: !!(Endpoint.IsDefault && Capabilities?.DefaultDevice),
      RequireUnmuted: Endpoint.Muted === false,
      MinVolume: null,
      MaxVolume: null,
      Timestamp: null,
    },
  };
}

export function MarkedInterface(
  Iface: NetworkInterfaceView,
  Capabilities: NetworkCapabilities | null
): NetworkInterfaceView {
  const Family = HomeFamily(Iface);
  const Primary = PrimaryAddress(Iface, Family);
  return {
    ...Iface,
    IsCritical: true,
    Issues: [],
    Critical: {
      Name: Iface.Name,
      MAC: Iface.MAC,
      Family,
      RequirePresent: true,
      Address: Primary ? String(Primary.address) : null,
      RangeStart: null,
      RangeEnd: null,
      Netmask: Primary?.netmask ? String(Primary.netmask) : null,
      Gateway: (Capabilities?.Router && Iface.Gateway) || null,
      Timestamp: null,
    },
  };
}

export function MarkedVolume(Volume: StorageVolumeView): StorageVolumeView {
  return {
    ...Volume,
    IsCritical: true,
    Issues: [],
    Critical: {
      MountPoint: Volume.MountPoint,
      Name: Volume.Name,
      RequirePresent: true,
      MinFreePercent: STORAGE_DEFAULT_MIN_FREE_PERCENT,
      MinFreeGB: null,
      RequireWritable: Volume.ReadOnly === false,
      RequireHealthy: Volume.Health === 'ok',
      Timestamp: null,
    },
  };
}
