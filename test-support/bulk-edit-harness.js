// For the bulk edit tests: clients that report hardware to the REAL ClientManager
// (over a real database), seen the way the window sees them, and a stand-in for
// window.API that validates and applies a request as main/registrars/clients does.
const { loadClientManager, markStarted } = require('./client-manager-harness');
const { ServicesFromReport } = require('../dist/Modules/ClientManager/services');
const { Manager: Socket } = require('../dist/Modules/SocketValidation');
const { Manager: IPC } = require('../dist/Modules/IPCValidation');
const { CollectBulkItems } = require('../dist-test/UI/js/app/lib/bulk-edit-items');

const status = (Backend) => ({ State: 'ok', Message: null, Platform: 'win32', Backend });

// What a client says about itself. `n` keeps two machines' own numbers apart.
const report = {
  usb: (n, Extra = {}) => ({
    VendorID: 4057,
    ProductID: 96,
    ManufacturerName: 'Elgato',
    ProductName: 'Stream Deck XL',
    SerialNumber: `CL${n}`,
    Location: '1-3',
    FirmwareVersion: '1.00',
    DeviceState: { ErrorCode: 0, Message: null },
    ...Extra,
  }),
  display: (n, Extra = {}) => ({
    ScreenNumber: 1,
    DisplayID: `win:DEL:${n}`,
    HardwareID: `win:DEL:${n}`,
    Label: 'DELL U2720Q',
    Width: 1920,
    Height: 1080,
    X: 0,
    Y: 0,
    ScaleFactor: 1,
    Rotation: 0,
    RefreshRate: 60,
    IsPrimary: true,
    IsInternal: false,
    ...Extra,
  }),
  endpoint: (Extra = {}) => ({
    EndpointID: 'wasapi:output:speakers',
    Direction: 'output',
    Name: 'Speakers',
    Manufacturer: 'Focusrite',
    Transport: 'usb',
    Channels: 2,
    SampleRate: 48000,
    IsDefault: true,
    Volume: 80,
    Muted: false,
    ...Extra,
  }),
  audio: (Endpoints, Capabilities = {}) => ({
    SampledAt: Date.now(),
    Endpoints,
    Status: status('wasapi'),
    Capabilities: {
      DefaultDevice: true,
      Channels: true,
      SampleRate: true,
      Transport: true,
      InputVolume: 'endpoint',
      OutputVolume: 'endpoint',
      InputMute: 'endpoint',
      OutputMute: 'endpoint',
      ...Capabilities,
    },
  }),
  network: (n, Extra = {}) => ({
    name: 'Ethernet',
    addresses: [
      {
        family: 'IPv4',
        address: `10.20.0.${n}`,
        netmask: '255.255.255.0',
        mac: `00:1a:2b:01:00:0${n}`,
        internal: false,
      },
    ],
    gateway: '10.20.0.254',
    ...Extra,
  }),
  volume: (Extra = {}) => ({
    MountPoint: 'D:\\',
    Name: 'Media',
    FileSystem: 'NTFS',
    Kind: 'internal',
    TotalBytes: 2e12,
    FreeBytes: 1e12,
    ReadOnly: false,
    Health: 'ok',
    ...Extra,
  }),
  storage: (Volumes) => ({ SampledAt: Date.now(), Status: status('storage'), Volumes }),
  power: (Battery = null) => ({
    SampledAt: Date.now(),
    Status: status('wmi'),
    Battery,
    OnBattery: false,
    LastSuspendAt: null,
    LastResumeAt: null,
  }),
  temperatures: (Celsius, ThermalState = null) => ({
    SampledAt: Date.now(),
    Status: status('wmi'),
    Sensors: Celsius === null ? [] : [{ Name: 'CPU Package', Kind: 'cpu', Celsius }],
    ThermalState,
  }),
  app: (Name) => ({ Name, Count: 1, ProcessIDs: [100], IsForeground: false, IsResponding: true }),
  apps: (Names) => ({
    SampledAt: Date.now(),
    Platform: 'win32',
    Items: Names.map(report.app),
    Status: status('powershell'),
    Capabilities: { RunningApplications: true, ForegroundApplication: true, Responding: true },
  }),
  service: (Name, Extra = {}) => ({
    Name,
    Scope: 'system',
    DisplayName: `${Name} Service`,
    State: 'running',
    Startup: 'automatic',
    Pid: 1234,
    ExitCode: null,
    ...Extra,
  }),
  services: (Items) => ({
    SampledAt: Date.now(),
    Status: status('windows'),
    Administrator: 'not-needed',
    Items,
    Truncated: false,
  }),
};

/** Everything an ordinary Windows machine reports. */
const windowsMachine = (n) => ({
  USB: [report.usb(n)],
  Displays: [report.display(n)],
  Audio: report.audio([report.endpoint()]),
  Network: [report.network(n)],
  Storage: report.storage([report.volume()]),
  Power: report.power(),
  Temperatures: report.temperatures(45),
  Applications: report.apps(['QLab']),
  Services: report.services([report.service('Spooler')]),
});

async function rig() {
  const { Manager, DB } = await loadClientManager();
  const Full = new Map();
  const Known = [];

  async function connect(UUID, Machine) {
    await Manager.Create(UUID);
    Known.push(UUID);
    const [, Client] = await Manager.Get(UUID);
    // Without one it counts as outdated, and those can only be updated.
    Client.Version = '3.32.1';
    markStarted(Client);
    const Feed = [
      ['USB', 'SetUSBDeviceList', 'USBDeviceList'],
      ['Displays', 'SetDisplayList', 'DisplayList'],
      ['Audio', 'SetAudioDevices', 'AudioDevices'],
      ['Network', 'SetNetworkInterfaces', 'NetworkInterfaces'],
      ['Storage', 'SetStorageVolumes', 'StorageVolumes'],
      ['Power', 'SetPowerStatus', 'PowerStatus'],
      ['Temperatures', 'SetTemperatures', 'Temperatures'],
      ['Applications', 'SetRunningApplications', 'RunningApplications'],
    ];
    for (const [Part, Set, Validate] of Feed) {
      if (!Machine[Part]) continue;
      const Valid = Socket[Validate](Machine[Part]);
      if (Valid === null) throw new Error(`${Part} was refused`);
      const [Err] = await Manager[Set](UUID, Valid);
      if (Err) throw new Error(`${Part}: ${Err}`);
    }
    if (Machine.Services) {
      const Reported = ServicesFromReport(null, Socket.Services(Machine.Services));
      const [Err] = await Manager.SetServices(UUID, Reported);
      if (Err) throw new Error(`Services: ${Err}`);
    }
    return Client;
  }

  /** The clients as the renderer has them: plain data. */
  async function views() {
    const Out = [];
    for (const UUID of Known) {
      const [, Client] = await Manager.Get(UUID);
      const Entries = Object.entries(Client).filter(([Key]) => !Key.startsWith('_'));
      Out.push(plain(Object.fromEntries(Entries)));
    }
    return Out;
  }

  async function items({ services = true } = {}) {
    const Views = await views();
    if (services) {
      for (const View of Views) Full.set(View.UUID, (await Manager.GetServices(View.UUID))[1]);
    }
    return CollectBulkItems(Views, services ? Full : new Map());
  }

  const API = {};
  const Mark = (Name, Validate, Method) => {
    API[Name] = async (UUID, Payload) => Manager[Method](UUID, IPC[Validate](Payload));
  };
  Mark('MarkClientSystemCheck', 'ClientSystemCheckPayload', 'MarkSystemCheck');
  Mark('RemoveClientSystemCheck', 'SystemCheckKey', 'RemoveSystemCheck');
  Mark('MarkClientApplicationCritical', 'CriticalApplicationPayload', 'MarkApplicationCritical');
  API.RemoveClientApplicationCritical = async (UUID, Name) =>
    Manager.RemoveApplicationCritical(UUID, IPC.CriticalApplicationPayload({ Name }).Name);
  Mark('MarkClientServiceCritical', 'CriticalServicePayload', 'MarkServiceCritical');
  Mark('RemoveClientServiceCritical', 'ServiceKey', 'RemoveServiceCritical');
  Mark('MarkClientUSBDeviceCritical', 'CriticalUSBDevicePayload', 'MarkUSBDeviceCritical');
  Mark('RemoveClientUSBDeviceCritical', 'USBSerialNumber', 'RemoveUSBDeviceCritical');
  Mark('MarkClientUSBNameCritical', 'CriticalUSBNamePayload', 'MarkUSBNameCritical');
  Mark('RemoveClientUSBNameCritical', 'CriticalUSBNamePayload', 'RemoveUSBNameCritical');
  Mark('MarkClientDisplayCritical', 'CriticalDisplayPayload', 'MarkDisplayCritical');
  Mark('RemoveClientDisplayCritical', 'DisplayID', 'RemoveDisplayCritical');
  Mark('MarkClientAudioDeviceCritical', 'CriticalAudioDevicePayload', 'MarkAudioDeviceCritical');
  Mark('RemoveClientAudioDeviceCritical', 'AudioEndpointID', 'RemoveAudioDeviceCritical');
  Mark(
    'MarkClientNetworkInterfaceCritical',
    'CriticalNetworkInterfacePayload',
    'MarkNetworkInterfaceCritical'
  );
  Mark(
    'RemoveClientNetworkInterfaceCritical',
    'NetworkInterfaceName',
    'RemoveNetworkInterfaceCritical'
  );
  Mark(
    'MarkClientStorageVolumeCritical',
    'CriticalStorageVolumePayload',
    'MarkStorageVolumeCritical'
  );
  Mark('RemoveClientStorageVolumeCritical', 'StorageMountPoint', 'RemoveStorageVolumeCritical');

  return { Manager, DB, API, connect, views, items };
}

/** Class instances (USB devices, displays) as the plain objects IPC delivers. */
function plain(Value) {
  if (Array.isArray(Value)) return Value.map(plain);
  if (!Value || typeof Value !== 'object') return Value;
  if (Value instanceof Map || Value instanceof Set) return Value;
  return Object.fromEntries(
    Object.entries(Value)
      .filter(([, Entry]) => typeof Entry !== 'function')
      .map(([Key, Entry]) => [Key, plain(Entry)])
  );
}

/** An item's conditions on one client: ticked or not, and the limits of those ticked. */
function guards(Item, UUID) {
  const Instance = Item.Instances.find((Entry) => Entry.UUID === UUID);
  return Object.fromEntries(
    [...Instance.Conditions].map(([Key, { Supported, Checked, Limit }]) => [
      Key,
      !Supported ? 'unsupported' : Checked ? (Limit.length ? Limit : true) : false,
    ])
  );
}

module.exports = { rig, report, windowsMachine, guards };
