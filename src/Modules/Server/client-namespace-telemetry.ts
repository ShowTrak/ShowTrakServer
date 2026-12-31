// Telemetry for the client namespace (./client-namespace): heartbeats and
// system info (listing a client this server no longer knows for adoption), each
// domain's full-list report, and the incremental deltas that amend them. A
// client heartbeats every second, so these stay exactly as lean as they were
// inline in the connection handler.
import type { USBDevice } from '@showtrak/protocol';
import { IsClientVersionBefore, MINIMUM_CLIENT_VERSION } from '../../common/client-support';
import { CreateLogger } from '../Logger';
import { Manager as AdoptionManager } from '../AdoptionManager';
import { Manager as ClientManager } from '../ClientManager';
import { ServicesFromReport, ServicesWithDelta } from '../ClientManager/services';
import { Manager as SocketValidation } from '../SocketValidation';
import {
  recordClientApplicationHistorySamples,
  recordClientUSBHistorySamples,
  recordClientDisplayHistorySamples,
  recordClientAudioHistorySamples,
  recordClientNetworkHistorySamples,
} from '../../main/monitoring-history';
import type { ClientConnection } from './client-namespace-context';

const Logger = CreateLogger('WebServer');

function RegisterHeartbeatHandlers({ socket, GuardedOn, WarnVitals }: ClientConnection): void {
  // A client that believes it is adopted but has no row here (the show file
  // changed, or its row went while it stayed connected) never sees the
  // connect-time Unadopt, so it keeps heartbeating. List it for adoption with
  // what it has reported instead; adopting it creates the row, and its next
  // heartbeat then lands normally and takes it off the list.
  let Reported: { Hostname: string | null; OperatingSystem: string | null } = {
    Hostname: null,
    OperatingSystem: null,
  };
  let ListedFromHeartbeat = false;
  let LastHeartbeatVersion: string | null = null;
  // The version the pending entry was last refreshed with. An unknown client
  // heartbeats every second; once it is listed, only a new version (or a
  // SystemInfo report, handled there) is anything to refresh.
  let ListedVersion: string | null = null;

  const ListUnknownClient = () =>
    AdoptionManager.AddClientPendingAdoption(socket.UUID, socket.IP, {
      BootTime: null,
      Hostname: Reported.Hostname,
      OperatingSystem: Reported.OperatingSystem,
      Version: LastHeartbeatVersion,
      ServerIdentity: null,
    });

  GuardedOn(
    'Heartbeat',
    (Data) => [SocketValidation.Heartbeat(Data, WarnVitals)],
    async (Data) => {
      LastHeartbeatVersion = Data.Version;
      socket.Outdated = IsClientVersionBefore(Data.Version, MINIMUM_CLIENT_VERSION);
      const [Err] = await ClientManager.Heartbeat(socket.UUID, Data, socket.IP);
      if (!Err) {
        // Two machines connected as this one client both keep doing this.
        ClientManager.NoteHeartbeatSource(socket.UUID, socket.id, socket.IP);
        if (ListedFromHeartbeat) {
          ListedFromHeartbeat = false;
          if (AdoptionManager.IsPendingAdoption(socket.UUID)) {
            AdoptionManager.RemoveClientPendingAdoption(socket.UUID);
          }
        }
        return;
      }
      if ((await ClientManager.Exists(socket.UUID)) !== false) {
        Logger.error('Heartbeat failed for', socket.UUID, Err);
        return;
      }
      if (!ListedFromHeartbeat) {
        // Once per connection: the client keeps heartbeating every second.
        ListedFromHeartbeat = true;
        Logger.warn(`Heartbeat from unknown client ${socket.UUID}; listing it as pending adoption`);
      } else if (
        ListedVersion === LastHeartbeatVersion &&
        AdoptionManager.IsPendingAdoption(socket.UUID)
      ) {
        return;
      }
      ListedVersion = LastHeartbeatVersion;
      await ListUnknownClient();
    }
  );

  GuardedOn(
    'SystemInfo',
    (Data) => [SocketValidation.SystemInfo(Data)],
    async (Data) => {
      Reported = { Hostname: Data.Hostname, OperatingSystem: Data.OperatingSystem };
      const [Err] = await ClientManager.SystemInfo(socket.UUID, Data, socket.IP);
      if (Err && ListedFromHeartbeat) await ListUnknownClient();
    }
  );
}

// What is connected to and running on the machine: USB devices, displays,
// network interfaces, applications and audio devices, each reported in full.
function RegisterInventoryHandlers({ socket, GuardedOn }: ClientConnection): void {
  GuardedOn(
    'USBDeviceList',
    (DeviceList) => [SocketValidation.USBDeviceList(DeviceList)],
    async (DeviceList: ReturnType<typeof SocketValidation.USBDeviceList>) => {
      Logger.debug(
        `USB Device list received from ${socket.UUID} (${DeviceList.length} ${
          DeviceList.length === 1 ? 'Device' : 'Devices'
        })`
      );
      await ClientManager.SetUSBDeviceList(socket.UUID, DeviceList);
      const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
      if (!ClientErr && Client) recordClientUSBHistorySamples(Client);
    },
    { serial: true }
  );

  GuardedOn(
    'USBDeviceConnected',
    (Device) => [SocketValidation.USBDevice(Device)],
    async (Device: USBDevice) => {
      Logger.log(
        `USB Device Connected to ${socket.UUID} (${Device.ManufacturerName} ${Device.ProductName})`
      );
      await ClientManager.USBDeviceAdded(socket.UUID, Device);
      const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
      if (!ClientErr && Client) recordClientUSBHistorySamples(Client);
    },
    { serial: true }
  );

  GuardedOn(
    'USBDeviceDisconnected',
    (Device) => [SocketValidation.USBDevice(Device)],
    async (Device: USBDevice) => {
      Logger.log(
        `USB Device Disconnected from ${socket.UUID} (${Device.ManufacturerName} ${Device.ProductName})`
      );
      await ClientManager.USBDeviceRemoved(socket.UUID, Device);
      const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
      if (!ClientErr && Client) recordClientUSBHistorySamples(Client);
    },
    { serial: true }
  );

  GuardedOn(
    'DisplayList',
    (DisplayList) => [SocketValidation.DisplayList(DisplayList)],
    async (DisplayList: ReturnType<typeof SocketValidation.DisplayList>) => {
      Logger.debug(
        `Display list received from ${socket.UUID} (${DisplayList.length} ${
          DisplayList.length === 1 ? 'Display' : 'Displays'
        })`
      );
      await ClientManager.SetDisplayList(socket.UUID, DisplayList);
      const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
      if (!ClientErr && Client) recordClientDisplayHistorySamples(Client);
    },
    { serial: true }
  );

  GuardedOn(
    'NetworkInterfaces',
    (Interfaces) => [SocketValidation.NetworkInterfaces(Interfaces)],
    async (Interfaces: ReturnType<typeof SocketValidation.NetworkInterfaces>) => {
      Logger.debug(
        `Network interfaces received from ${socket.UUID} (${Interfaces.length} interfaces)`
      );
      await ClientManager.SetNetworkInterfaces(socket.UUID, Interfaces);
      const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
      if (!ClientErr && Client) recordClientNetworkHistorySamples(Client);
    },
    { serial: true }
  );

  GuardedOn(
    'RunningApplications',
    (Snapshot) => [SocketValidation.RunningApplications(Snapshot)],
    async (Snapshot) => {
      Logger.debug(
        `Running applications received from ${socket.UUID} (${Snapshot.Items.length} items)`
      );
      await ClientManager.SetRunningApplications(socket.UUID, Snapshot);
      const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
      if (!ClientErr && Client) {
        recordClientApplicationHistorySamples(Client);
        recordClientUSBHistorySamples(Client);
        recordClientDisplayHistorySamples(Client);
        recordClientAudioHistorySamples(Client);
        recordClientNetworkHistorySamples(Client);
      }
    },
    { serial: true }
  );

  GuardedOn(
    'AudioDevices',
    (Snapshot) => [SocketValidation.AudioDevices(Snapshot)],
    async (Snapshot: ReturnType<typeof SocketValidation.AudioDevices>) => {
      Logger.debug(
        `Audio devices received from ${socket.UUID} (${Snapshot.Endpoints.length} endpoints)`
      );
      await ClientManager.SetAudioDevices(socket.UUID, Snapshot);
      const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
      if (!ClientErr && Client) recordClientAudioHistorySamples(Client);
    },
    { serial: true }
  );
}

// How the machine itself is doing: power, temperatures, storage and services.
function RegisterHealthHandlers({ socket, GuardedOn }: ClientConnection): void {
  // Battery, mains and sleep/resume, and temperatures (clients from 3.27.0).
  // Serialized so a "going to sleep" report and the one sent on waking are
  // judged in the order the client sent them.
  GuardedOn(
    'PowerStatus',
    (Snapshot) => [SocketValidation.PowerStatus(Snapshot)],
    async (Snapshot: ReturnType<typeof SocketValidation.PowerStatus>) => {
      Logger.debug(`Power status received from ${socket.UUID}`);
      await ClientManager.SetPowerStatus(socket.UUID, Snapshot);
    },
    { serial: true }
  );

  GuardedOn(
    'Temperatures',
    (Snapshot) => [SocketValidation.Temperatures(Snapshot)],
    async (Snapshot: ReturnType<typeof SocketValidation.Temperatures>) => {
      Logger.debug(
        `Temperatures received from ${socket.UUID} (${Snapshot.Sensors.length} sensors)`
      );
      await ClientManager.SetTemperatures(socket.UUID, Snapshot);
    },
    { serial: true }
  );

  // Mounted volumes (clients from 3.28.0).
  GuardedOn(
    'StorageVolumes',
    (Snapshot) => [SocketValidation.StorageVolumes(Snapshot)],
    async (Snapshot: ReturnType<typeof SocketValidation.StorageVolumes>) => {
      Logger.debug(
        `Storage volumes received from ${socket.UUID} (${Snapshot.Volumes.length} volumes)`
      );
      await ClientManager.SetStorageVolumes(socket.UUID, Snapshot);
    },
    { serial: true }
  );

  // Background services (clients from 3.32.1).
  GuardedOn(
    'Services',
    (Snapshot) => [SocketValidation.Services(Snapshot)],
    async (Snapshot: ReturnType<typeof SocketValidation.Services>) => {
      Logger.debug(`Services received from ${socket.UUID} (${Snapshot.Items.length} services)`);
      socket.Services = ServicesFromReport(socket.Services ?? null, Snapshot);
      await ClientManager.SetServices(socket.UUID, socket.Services);
    },
    { serial: true }
  );
}

// --- Incremental telemetry ---------------------------------------------
// Each delta amends the state its full-list counterpart above replaces. They
// are serialized with those handlers so a resync can never be overtaken by a
// delta that was sent after it.
function RegisterDeltaHandlers({ socket, GuardedOn }: ClientConnection): void {
  GuardedOn(
    'NetworkInterfaceDelta',
    (Delta) => [SocketValidation.NetworkInterfaceDelta(Delta)],
    async (Delta: ReturnType<typeof SocketValidation.NetworkInterfaceDelta>) => {
      Logger.debug(
        `Network interface delta from ${socket.UUID} (+${Delta.Added.length} -${Delta.Removed.length} ~${Delta.Changed.length})`
      );
      await ClientManager.ApplyNetworkInterfaceDelta(socket.UUID, Delta);
      const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
      if (!ClientErr && Client) recordClientNetworkHistorySamples(Client);
    },
    { serial: true }
  );

  GuardedOn(
    'DisplayDelta',
    (Delta) => [SocketValidation.DisplayDelta(Delta)],
    async (Delta: ReturnType<typeof SocketValidation.DisplayDelta>) => {
      Logger.debug(
        `Display delta from ${socket.UUID} (+${Delta.Added.length} -${Delta.Removed.length} ~${Delta.Changed.length})`
      );
      await ClientManager.ApplyDisplayDelta(socket.UUID, Delta);
      const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
      if (!ClientErr && Client) recordClientDisplayHistorySamples(Client);
    },
    { serial: true }
  );

  GuardedOn(
    'ApplicationDelta',
    (Delta) => [SocketValidation.ApplicationDelta(Delta)],
    async (Delta: ReturnType<typeof SocketValidation.ApplicationDelta>) => {
      Logger.debug(
        `Application delta from ${socket.UUID} (+${Delta.Started.length} -${Delta.Stopped.length} ~${Delta.Changed.length})`
      );
      await ClientManager.ApplyApplicationDelta(socket.UUID, Delta);
      const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
      if (!ClientErr && Client) {
        recordClientApplicationHistorySamples(Client);
      }
    },
    { serial: true }
  );

  // Also the keepalive, with nothing in it.
  GuardedOn(
    'ServiceDelta',
    (Delta) => [SocketValidation.ServiceDelta(Delta)],
    async (Delta: ReturnType<typeof SocketValidation.ServiceDelta>) => {
      Logger.debug(
        `Service delta from ${socket.UUID} (-${Delta.Removed.length} ~${Delta.Changed.length})`
      );
      // Without the full list there is nothing for a change to follow on from.
      if (!socket.Services) return;
      socket.Services = ServicesWithDelta(socket.Services, Delta);
      await ClientManager.SetServices(socket.UUID, socket.Services);
    },
    { serial: true }
  );
}

export {
  RegisterDeltaHandlers,
  RegisterHealthHandlers,
  RegisterHeartbeatHandlers,
  RegisterInventoryHandlers,
};
