// Telemetry a connected client reports (USB devices, displays, applications,
// audio, network interfaces, storage, services, power, temperatures and its system
// info), handed to the cached Client it describes.
import type {
  ValidatedApplicationDelta,
  ValidatedSystemInfo,
  ValidatedAudioDevices,
  ValidatedDisplay,
  ValidatedDisplayDelta,
  ValidatedNetworkInterface,
  ValidatedNetworkInterfaceDelta,
  ValidatedPowerStatus,
  ValidatedRunningApplications,
  ValidatedStorageVolumes,
  ValidatedTemperatures,
  ValidatedUSBDevice,
} from '../SocketValidation';
import { NormalizeMacAddress } from '../MacAddress';
import { Ok, Fail } from '../Utils';
import type { ClientServiceView, USBDevice, Result } from '@showtrak/protocol';
import { ApplyServices, ListServices } from './client-services';
import type { ReportedServices } from './services';
import { Manager } from './manager-cache';
import { CollectReportedMacAddresses, IngestReportedMacAddresses } from './manager-mac-addresses';

export async function SetUSBDeviceList(
  UUID: string,
  DeviceList: ValidatedUSBDevice[]
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetUSBDeviceList(DeviceList);
  return Ok('USB Device List updated successfully');
}

export async function SetNetworkInterfaces(
  UUID: string,
  Interfaces: ValidatedNetworkInterface[]
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetNetworkInterfaces(Interfaces);
  // Richer than the SystemInfo MAC map: this payload carries the OS `internal`
  // flag per address, so loopback is excluded on the OS's own say-so rather than
  // inferred. The bit-level filter in AddMacAddress still runs on top, since
  // `internal` does not catch virtual adapters or randomized Wi-Fi addresses.
  await IngestReportedMacAddresses(UUID, CollectReportedMacAddresses(Target.NetworkInterfaces));
  return Ok('Network Interfaces updated successfully');
}

// --- Incremental telemetry -------------------------------------------------
// Each of these merges a client-reported change into the cached client. The
// corresponding Set* method above remains the authority and replaces the state
// outright on connect and on the periodic resync, so a delta that lands against
// a stale baseline self-corrects within one resync interval.

export async function ApplyNetworkInterfaceDelta(
  UUID: string,
  Delta: ValidatedNetworkInterfaceDelta
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.ApplyNetworkInterfaceDelta(Delta);
  // Same reason as SetNetworkInterfaces: this payload carries the per-address
  // `internal` flag, and a newly appeared interface may be the only place a
  // usable MAC (a Wi-Fi adapter's, typically) is ever reported.
  await IngestReportedMacAddresses(UUID, CollectReportedMacAddresses(Target.NetworkInterfaces));
  return Ok('Network interface delta applied successfully');
}

export async function ApplyDisplayDelta(
  UUID: string,
  Delta: ValidatedDisplayDelta
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.ApplyDisplayDelta(Delta);
  return Ok('Display delta applied successfully');
}

export async function ApplyApplicationDelta(
  UUID: string,
  Delta: ValidatedApplicationDelta
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.ApplyApplicationDelta(Delta);
  return Ok('Application delta applied successfully');
}

export async function SetRunningApplications(
  UUID: string,
  Snapshot: ValidatedRunningApplications
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetRunningApplications(Snapshot || {});
  return Ok('Running applications updated successfully');
}

export async function USBDeviceAdded(UUID: string, Device: USBDevice): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.USBDeviceAdded(Device);
  return Ok('Updated');
}

export async function USBDeviceRemoved(UUID: string, Device: USBDevice): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.USBDeviceRemoved(Device);
  return Ok('Updated');
}

export async function SetDisplayList(
  UUID: string,
  DisplayList: ValidatedDisplay[]
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetDisplayList(DisplayList);
  return Ok('Display List updated successfully');
}

export async function SetAudioDevices(
  UUID: string,
  Snapshot: ValidatedAudioDevices
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetAudioDevices(Snapshot);
  return Ok('Audio devices updated successfully');
}

export async function SetPowerStatus(
  UUID: string,
  Snapshot: ValidatedPowerStatus
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetPowerStatus(Snapshot);
  return Ok('Power status updated successfully');
}

export async function SetTemperatures(
  UUID: string,
  Snapshot: ValidatedTemperatures
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetTemperatures(Snapshot);
  return Ok('Temperatures updated successfully');
}

export async function SetStorageVolumes(
  UUID: string,
  Snapshot: ValidatedStorageVolumes
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetStorageVolumes(Snapshot);
  return Ok('Storage volumes updated successfully');
}

// The services one connection has reported, changes merged in (by its socket, see
// Server/client-namespace-telemetry): what is known of a list belongs to the
// connection it came over.
export async function SetServices(
  UUID: string,
  Reported: ReportedServices
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  ApplyServices(Target, Reported);
  return Ok('Services updated successfully');
}

// Every service of a client, for a list that is open. Null when none were reported.
export async function GetServices(UUID: string): Promise<Result<ClientServiceView[] | null>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  return Ok(ListServices(Target));
}

// One-shot richer payload: hostname + NICs. Every reported interface is stored
// (Wake-on-LAN fans out across all of them); the interface serving the active
// socket IP additionally becomes the client's primary MacAddress, which is what
// the editor shows as the current address.
export async function SystemInfo(
  UUID: string,
  Data: ValidatedSystemInfo,
  IP: string
): Promise<Result<string>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');

  await Target.SetHostname(Data.Hostname || null, { markUnsaved: false });
  await Target.SetOperatingSystem(Data.OperatingSystem || null, { markUnsaved: false });

  const Interfaces = Object.entries(Data.MacAddresses || {});
  await IngestReportedMacAddresses(
    UUID,
    Interfaces.map(([Name, Interface]) => ({
      MacAddress: Interface && Interface.mac,
      InterfaceName: Name,
    }))
  );
  for (const [, Interface] of Interfaces) {
    if (Interface && Interface.ipv4 === IP) {
      // Normalized so it compares equal to the matching ClientMacAddresses row
      // without every reader having to re-massage the format.
      await Target.SetMacAddress(NormalizeMacAddress(Interface.mac) || Interface.mac, {
        markUnsaved: false,
      });
    }
  }

  return Ok('Heartbeat processed successfully');
}
