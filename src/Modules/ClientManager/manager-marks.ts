// Requests to monitor an item on a client, change what it must satisfy, stop
// monitoring it, or ask whether it is monitored, for every monitored kind and
// for the system checks.
import { CreateLogger } from '../Logger';
import { Manager as DB } from '../DB';
import { CreateCriticalEntitiesRepository } from '../DB/repositories/critical-entities';
import { Manager as BroadcastManager } from '../Broadcast';
import { Ok, Fail } from '../Utils';
import type { Client } from './client';
import {
  normalizeSerialNumber,
  normalizeUSBNameKey,
  normalizeApplicationName,
  normalizeDisplayID,
} from './normalizers';
import { APPLICATION_KIND, type CriticalApplicationEntry } from './applications';
import { resolveSystemCheck, SystemCheckToRow } from './system-checks';
import { AUDIO_KIND, normalizeEndpointID, resolveCriticalAudioEntry } from './audio';
import { USB_NAME_KIND, USB_SERIAL_KIND, resolveUSBConditions } from './usb';
import { DISPLAY_KIND, IsWeakDisplayID, resolveCriticalDisplayEntry } from './display';
import { NETWORK_KIND, normalizeInterfaceName, resolveCriticalNetworkEntry } from './network';
import { ReportedService } from './client-services';
import {
  SERVICE_KIND,
  normalizeCriticalServiceEntry,
  resolveCriticalServiceEntry,
} from './services';
import { STORAGE_KIND, normalizeMountPoint, resolveCriticalStorageEntry } from './storage';
import type {
  ClientSystemCheckKey,
  CriticalUSBConditions,
  CriticalUSBDevice,
  CriticalUSBName,
  Result,
  CriticalDisplayPayload,
  CriticalAudioDevicePayload,
  CriticalNetworkInterfacePayload,
  CriticalServicePayload,
  CriticalStorageVolumePayload,
  ClientSystemCheckPayload,
} from '@showtrak/protocol';
import type {
  CriticalUSBDevicePayloadResult,
  CriticalUSBNamePayloadResult,
  CriticalApplicationPayloadResult,
} from '../IPCValidation';
import { Manager } from './manager-cache';
import {
  CriticalApplications,
  CriticalAudio,
  CriticalDisplays,
  CriticalNetwork,
  CriticalServices,
  CriticalStorage,
  CriticalSystemChecks,
  CriticalUSB,
  CriticalUSBNames,
  RecordMonitoredMark,
  RecordMonitoredRemoval,
  SYSTEM_CHECK_CONDITIONS,
  SYSTEM_CHECK_NAMES,
  type ManagedCriticalKind,
  type SystemCheckFields,
} from './manager-monitored';

const Logger = CreateLogger('ClientManager');

const CriticalRepo = CreateCriticalEntitiesRepository(DB);

// Index, put on the client and announce an entry that has been persisted.
// Previous is the entry it replaces, for the audit log; by default whatever the
// index holds under the same key.
function ApplyCriticalMark<Row, Entry>(
  Managed: ManagedCriticalKind<Row, Entry>,
  UUID: string,
  Target: Client,
  Entry: Entry,
  Previous: Entry | null = Managed.getForClient(UUID, false)?.get(Managed.Kind.KeyOf(Entry)) ?? null
): void {
  Managed.setForClient(UUID, Managed.Kind.KeyOf(Entry), Entry);
  Managed.MarkOn(Target, Entry);
  BroadcastManager.emit('ClientUpdated', Target);
  void RecordMonitoredMark(
    Target,
    Managed.Audit.Name(Entry),
    Previous,
    Entry,
    Managed.Audit.Conditions
  );
}

// Persist a resolved entry, then apply it. Ok(Result) once the write lands.
async function CommitCriticalMark<Row, Entry>(
  Managed: ManagedCriticalKind<Row, Entry>,
  UUID: string,
  Target: Client,
  Entry: Entry,
  Row: Row,
  Result: boolean
): Promise<Result<boolean>> {
  const [WriteErr] = await Managed.Table.Mark(Row);
  if (WriteErr) return Fail(Managed.Kind.Messages.SaveFailed);
  ApplyCriticalMark(Managed, UUID, Target, Entry);
  return Ok(Result);
}

// Stop monitoring the entry under a key. ResolveKey maps a requested key onto
// the stored one where a kind matches entries by more than their own key.
async function RemoveCritical<Row, Entry>(
  Managed: ManagedCriticalKind<Row, Entry>,
  UUID: string,
  RawKey: unknown,
  ResolveKey: (Target: Client, Key: string) => string = (_Target, Key) => Key
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  const Requested = Managed.Kind.NormalizeKey(RawKey);
  if (!Requested) return Fail(Managed.Kind.Messages.KeyRequired);
  const Key = ResolveKey(Target, Requested);
  const Previous = Managed.getForClient(UUID, false)?.get(Key) ?? null;

  const [WriteErr] = await Managed.Table.Remove(UUID, Key);
  if (WriteErr) return Fail(Managed.Kind.Messages.RemoveFailed);

  Managed.removeForClient(UUID, Key);
  Managed.UnmarkOn(Target, Key);
  BroadcastManager.emit('ClientUpdated', Target);
  if (Previous) await RecordMonitoredRemoval(Target, Managed.Audit.Name(Previous));
  return Ok(true);
}

// Whether the entry under a key is monitored: from the warm index when the
// client has one, else from the table.
async function IsCritical<Row, Entry>(
  Managed: ManagedCriticalKind<Row, Entry>,
  UUID: string,
  RawKey: unknown
): Promise<Result<boolean>> {
  const Key = Managed.Kind.NormalizeKey(RawKey);
  if (!Key) return Ok(false);
  const Cached = Managed.getForClient(UUID, false);
  if (Cached) return Ok(Cached.has(Key));
  const [Err, Row] = await Managed.Table.Is(UUID, Key);
  if (Err) return Fail(Managed.Kind.Messages.LookupFailed);
  return Ok(!!Row);
}

export async function MarkApplicationCritical(
  UUID: string,
  Application: CriticalApplicationPayloadResult
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');

  const ApplicationName = normalizeApplicationName(Application?.Name);
  if (!ApplicationName) return Fail(APPLICATION_KIND.Messages.KeyRequired);

  const ApplicationKey = ApplicationName.toLowerCase();
  // Re-marking an application that is already monitored updates its
  // conditions; a condition the payload does not mention keeps what it had. A
  // monitored application must always run; a first mark also requires it to
  // respond, and leaves the foreground. It keeps the name it was first marked
  // under.
  const Existing = Target.CriticalApplications.find((Entry) => Entry.Key === ApplicationKey);
  const Pick = (Key: 'RequireForeground' | 'RequireResponding', First: boolean) =>
    typeof Application?.[Key] === 'boolean'
      ? (Application[Key] as boolean)
      : Existing
        ? Existing[Key]
        : First;
  const Entry: CriticalApplicationEntry = {
    Name: Existing ? Existing.Name : ApplicationName,
    Key: ApplicationKey,
    Timestamp: Existing && Existing.Timestamp ? Existing.Timestamp : Date.now(),
    RequireForeground: Pick('RequireForeground', false),
    RequireResponding: Pick('RequireResponding', true),
  };
  return CommitCriticalMark(
    CriticalApplications,
    UUID,
    Target,
    Entry,
    {
      UUID,
      ApplicationKey,
      ApplicationName: Entry.Name,
      Timestamp: Entry.Timestamp ?? Date.now(),
      RequireForeground: Entry.RequireForeground ? 1 : 0,
      RequireResponding: Entry.RequireResponding ? 1 : 0,
    },
    true
  );
}

export function RemoveApplicationCritical(
  UUID: string,
  ApplicationName: unknown
): Promise<Result<boolean>> {
  return RemoveCritical(CriticalApplications, UUID, ApplicationName);
}

export function IsApplicationCritical(
  UUID: string,
  ApplicationName: unknown
): Promise<Result<boolean>> {
  return IsCritical(CriticalApplications, UUID, ApplicationName);
}

// The condition columns both critical USB tables share, as sqlite stores them.
function USBConditionColumns(Entry: CriticalUSBConditions) {
  return {
    RequirePresent: Entry.RequirePresent ? 1 : 0,
    Location: Entry.Location,
    FirmwareVersion: Entry.FirmwareVersion,
    RequireNoError: Entry.RequireNoError ? 1 : 0,
  };
}

export async function MarkUSBDeviceCritical(
  UUID: string,
  Device: CriticalUSBDevicePayloadResult
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');

  const SerialNumber = normalizeSerialNumber(Device && Device.SerialNumber);
  if (!SerialNumber) return Fail(USB_SERIAL_KIND.Messages.KeyRequired);

  const KnownDevice = (
    Array.isArray(Target.ConnectedUSBDeviceList) ? Target.ConnectedUSBDeviceList : []
  ).find((Entry) => normalizeSerialNumber(Entry && Entry.SerialNumber) === SerialNumber);
  const Existing = CriticalUSB.getForClient(UUID, false)?.get(SerialNumber) || null;
  const [ResolveErr, Conditions] = resolveUSBConditions(
    Device,
    KnownDevice ? [KnownDevice] : [],
    Existing
  );
  if (ResolveErr || !Conditions)
    return Fail(ResolveErr || 'Failed to resolve monitored USB device');

  const Entry: CriticalUSBDevice = {
    SerialNumber,
    ManufacturerName:
      KnownDevice?.ManufacturerName ||
      Device.ManufacturerName ||
      Existing?.ManufacturerName ||
      null,
    ProductName: KnownDevice?.ProductName || Device.ProductName || Existing?.ProductName || null,
    ...Conditions,
    Timestamp: Existing?.Timestamp ?? Date.now(),
  };
  return CommitCriticalMark(
    CriticalUSB,
    UUID,
    Target,
    Entry,
    {
      UUID,
      SerialNumber,
      ManufacturerName: Entry.ManufacturerName,
      ProductName: Entry.ProductName,
      ...USBConditionColumns(Entry),
      Timestamp: Entry.Timestamp ?? Date.now(),
    },
    true
  );
}

export function RemoveUSBDeviceCritical(
  UUID: string,
  SerialNumber: unknown
): Promise<Result<boolean>> {
  return RemoveCritical(CriticalUSB, UUID, SerialNumber);
}

export function IsUSBDeviceCritical(UUID: string, SerialNumber: unknown): Promise<Result<boolean>> {
  return IsCritical(CriticalUSB, UUID, SerialNumber);
}

export async function MarkUSBNameCritical(
  UUID: string,
  Device: CriticalUSBNamePayloadResult
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');

  const ManufacturerName = (Device && Device.ManufacturerName) || null;
  const ProductName = (Device && Device.ProductName) || null;
  const NameKey = normalizeUSBNameKey(ManufacturerName, ProductName);
  if (!NameKey) return Fail(USB_NAME_KIND.Messages.KeyRequired);

  // Name guarding only covers devices without a serial (see buildUSBView).
  const Live = (
    Array.isArray(Target.ConnectedUSBDeviceList) ? Target.ConnectedUSBDeviceList : []
  ).filter(
    (Entry) =>
      !normalizeSerialNumber(Entry && Entry.SerialNumber) &&
      normalizeUSBNameKey(Entry && Entry.ManufacturerName, Entry && Entry.ProductName) === NameKey
  );
  const Existing = CriticalUSBNames.getForClient(UUID, false)?.get(NameKey) || null;
  const [ResolveErr, Conditions] = resolveUSBConditions(Device, Live, Existing);
  if (ResolveErr || !Conditions)
    return Fail(ResolveErr || 'Failed to resolve monitored USB device');

  // The expected quantity is captured from how many are connected when it is
  // first marked (at least one, so the guard means something). Editing its
  // conditions later keeps it: one being unplugged at the time is not a new
  // expectation.
  const Entry: CriticalUSBName = {
    NameKey,
    ManufacturerName: ManufacturerName ?? Existing?.ManufacturerName ?? null,
    ProductName: ProductName ?? Existing?.ProductName ?? null,
    Quantity: Existing?.Quantity ?? Math.max(1, Live.length),
    ...Conditions,
    Timestamp: Existing?.Timestamp ?? Date.now(),
  };
  return CommitCriticalMark(
    CriticalUSBNames,
    UUID,
    Target,
    Entry,
    {
      UUID,
      NameKey,
      ManufacturerName: Entry.ManufacturerName,
      ProductName: Entry.ProductName,
      Quantity: Entry.Quantity,
      ...USBConditionColumns(Entry),
      Timestamp: Entry.Timestamp ?? Date.now(),
    },
    true
  );
}

// A serial-less device is removed by its make and model, which name its key.
export function RemoveUSBNameCritical(
  UUID: string,
  Device: CriticalUSBNamePayloadResult
): Promise<Result<boolean>> {
  return RemoveCritical(
    CriticalUSBNames,
    UUID,
    normalizeUSBNameKey(Device && Device.ManufacturerName, Device && Device.ProductName)
  );
}

export function IsUSBNameCritical(UUID: string, NameKey: unknown): Promise<Result<boolean>> {
  return IsCritical(CriticalUSBNames, UUID, NameKey);
}

export async function MarkDisplayCritical(
  UUID: string,
  Display: CriticalDisplayPayload
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');

  const DisplayID = normalizeDisplayID(Display && Display.DisplayID);
  if (!DisplayID) return Fail(DISPLAY_KIND.Messages.KeyRequired);

  // The id may be the critical entry's own or the live display's it matched; a
  // display that is not critical yet is found by its live id.
  const Found = Target.FindCriticalDisplay(DisplayID);
  const Existing = Found.Critical
    ? CriticalDisplays.getForClient(UUID, false)?.get(Found.Critical.DisplayID) || Found.Critical
    : null;
  const Live =
    Found.Live ||
    (Existing
      ? null
      : (Array.isArray(Target.ConnectedDisplayList) ? Target.ConnectedDisplayList : []).find(
          (Entry) => normalizeDisplayID(Entry && Entry.DisplayID) === DisplayID
        ) || null);
  const LiveID = Live ? normalizeDisplayID(Live.DisplayID) : null;

  // An entry recognised by a weak id (the display's mode, or a session handle)
  // takes the durable id its display now reports, so it no longer leans on the
  // weaker matching tiers.
  const StoredID =
    Existing && LiveID && LiveID !== Existing.DisplayID
      ? IsWeakDisplayID(Existing.DisplayID) && !IsWeakDisplayID(LiveID)
        ? LiveID
        : Existing.DisplayID
      : (Existing?.DisplayID ?? DisplayID);

  const [ResolveErr, Entry] = resolveCriticalDisplayEntry(
    StoredID,
    Display,
    Live,
    Existing,
    Date.now()
  );
  if (ResolveErr || !Entry) return Fail(ResolveErr || 'Failed to resolve monitored display');

  const Rekeyed = !!Existing && Existing.DisplayID !== Entry.DisplayID;
  const [WriteErr] = await CriticalDisplays.Table.Mark({
    UUID,
    DisplayID: Entry.DisplayID,
    Label: Entry.Label,
    RequirePresent: Entry.RequirePresent ? 1 : 0,
    Width: Entry.Width,
    Height: Entry.Height,
    RefreshRate: Entry.RefreshRate,
    ScaleFactor: Entry.ScaleFactor,
    Rotation: Entry.Rotation,
    RequirePrimary: Entry.RequirePrimary ? 1 : 0,
    PositionX: Entry.PositionX,
    PositionY: Entry.PositionY,
    Timestamp: Entry.Timestamp ?? Date.now(),
  });
  if (WriteErr) return Fail(DISPLAY_KIND.Messages.SaveFailed);
  if (Rekeyed) {
    const [RemoveErr] = await CriticalDisplays.Table.Remove(UUID, Existing.DisplayID);
    if (RemoveErr) Logger.error('Failed to retire a re-keyed monitored display', RemoveErr);
    CriticalDisplays.removeForClient(UUID, Existing.DisplayID);
    Target.UnmarkCriticalDisplay(Existing.DisplayID);
  }

  ApplyCriticalMark(CriticalDisplays, UUID, Target, Entry, Existing);
  return Ok(!Existing);
}

// Accepts the live id of a display matched to the entry under another id.
export function RemoveDisplayCritical(UUID: string, DisplayID: unknown): Promise<Result<boolean>> {
  return RemoveCritical(
    CriticalDisplays,
    UUID,
    DisplayID,
    (Target, Requested) => Target.FindCriticalDisplay(Requested).Critical?.DisplayID ?? Requested
  );
}

export function IsDisplayCritical(UUID: string, DisplayID: unknown): Promise<Result<boolean>> {
  return IsCritical(CriticalDisplays, UUID, DisplayID);
}

export async function MarkAudioDeviceCritical(
  UUID: string,
  Device: CriticalAudioDevicePayload
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  const EndpointID = normalizeEndpointID(Device && Device.EndpointID);
  if (!EndpointID) return Fail(AUDIO_KIND.Messages.KeyRequired);

  const Live = Target.ObservedAudio.Endpoints.find((Entry) => Entry.EndpointID === EndpointID);
  const Existing = CriticalAudio.getForClient(UUID, false)?.get(EndpointID) || null;
  const [ResolveErr, Entry] = resolveCriticalAudioEntry(
    EndpointID,
    Device,
    Live || null,
    Existing,
    Target.ObservedAudio.Capabilities,
    Date.now()
  );
  if (ResolveErr || !Entry) return Fail(ResolveErr || 'Failed to resolve monitored audio device');

  return CommitCriticalMark(
    CriticalAudio,
    UUID,
    Target,
    Entry,
    {
      UUID,
      EndpointID: Entry.EndpointID,
      Direction: Entry.Direction,
      Name: Entry.Name,
      Channels: Entry.Channels,
      SampleRate: Entry.SampleRate,
      RequireDefault: Entry.RequireDefault ? 1 : 0,
      RequireUnmuted: Entry.RequireUnmuted ? 1 : 0,
      MinVolume: Entry.MinVolume,
      MaxVolume: Entry.MaxVolume,
      Timestamp: Entry.Timestamp ?? Date.now(),
    },
    !Existing
  );
}

export function RemoveAudioDeviceCritical(
  UUID: string,
  EndpointID: unknown
): Promise<Result<boolean>> {
  return RemoveCritical(CriticalAudio, UUID, EndpointID);
}

export async function MarkNetworkInterfaceCritical(
  UUID: string,
  Interface: CriticalNetworkInterfacePayload
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  const Name = normalizeInterfaceName(Interface && Interface.Name);
  if (!Name) return Fail(NETWORK_KIND.Messages.KeyRequired);

  const Live = Target.NetworkInterfaces.find((Entry) => Entry.name === Name) || null;
  const Existing = CriticalNetwork.getForClient(UUID, false)?.get(Name) || null;
  const [ResolveErr, Entry] = resolveCriticalNetworkEntry(
    Name,
    Interface,
    Live,
    Existing,
    Target.NetworkStatus.Capabilities,
    Date.now()
  );
  if (ResolveErr || !Entry) {
    return Fail(ResolveErr || 'Failed to resolve monitored network interface');
  }

  return CommitCriticalMark(
    CriticalNetwork,
    UUID,
    Target,
    Entry,
    {
      UUID,
      Name: Entry.Name,
      MAC: Entry.MAC,
      Family: Entry.Family,
      RequirePresent: Entry.RequirePresent ? 1 : 0,
      Address: Entry.Address,
      RangeStart: Entry.RangeStart,
      RangeEnd: Entry.RangeEnd,
      Netmask: Entry.Netmask,
      Gateway: Entry.Gateway,
      Timestamp: Entry.Timestamp ?? Date.now(),
    },
    !Existing
  );
}

export function RemoveNetworkInterfaceCritical(
  UUID: string,
  Name: unknown
): Promise<Result<boolean>> {
  return RemoveCritical(CriticalNetwork, UUID, Name);
}

export async function MarkStorageVolumeCritical(
  UUID: string,
  Volume: CriticalStorageVolumePayload
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  const MountPoint = normalizeMountPoint(Volume && Volume.MountPoint);
  if (!MountPoint) return Fail(STORAGE_KIND.Messages.KeyRequired);

  const Live =
    Target.ObservedStorage.Volumes.find((Entry) => Entry.MountPoint === MountPoint) || null;
  const Existing = CriticalStorage.getForClient(UUID, false)?.get(MountPoint) || null;
  const [ResolveErr, Entry] = resolveCriticalStorageEntry(
    MountPoint,
    Volume,
    Live,
    Existing,
    Date.now()
  );
  if (ResolveErr || !Entry) return Fail(ResolveErr || 'Failed to resolve monitored volume');

  return CommitCriticalMark(
    CriticalStorage,
    UUID,
    Target,
    Entry,
    {
      UUID,
      MountPoint: Entry.MountPoint,
      Name: Entry.Name,
      MinFreePercent: Entry.MinFreePercent,
      MinFreeGB: Entry.MinFreeGB,
      RequireWritable: Entry.RequireWritable ? 1 : 0,
      RequireHealthy: Entry.RequireHealthy ? 1 : 0,
      Timestamp: Entry.Timestamp ?? Date.now(),
    },
    !Existing
  );
}

export function RemoveStorageVolumeCritical(
  UUID: string,
  MountPoint: unknown
): Promise<Result<boolean>> {
  return RemoveCritical(CriticalStorage, UUID, MountPoint);
}

export async function MarkServiceCritical(
  UUID: string,
  Service: CriticalServicePayload
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  const Requested = normalizeCriticalServiceEntry(Service);
  if (!Requested) return Fail(SERVICE_KIND.Messages.KeyRequired);

  const Existing = CriticalServices.getForClient(UUID, false)?.get(Requested.Key) || null;
  const [ResolveErr, Entry] = resolveCriticalServiceEntry(
    { Name: Requested.Name, Scope: Requested.Scope, Expected: Service.Expected },
    ReportedService(Target, Requested.Key),
    Existing,
    Date.now()
  );
  if (ResolveErr || !Entry) return Fail(ResolveErr || 'Failed to resolve monitored service');

  return CommitCriticalMark(
    CriticalServices,
    UUID,
    Target,
    Entry,
    {
      UUID,
      ServiceKey: Entry.Key,
      Name: Entry.Name,
      Scope: Entry.Scope,
      DisplayName: Entry.DisplayName,
      Expected: Entry.Expected,
      Timestamp: Entry.Timestamp ?? Date.now(),
    },
    !Existing
  );
}

export function RemoveServiceCritical(UUID: string, Key: unknown): Promise<Result<boolean>> {
  return RemoveCritical(CriticalServices, UUID, Key);
}

export async function MarkSystemCheck(
  UUID: string,
  Check: ClientSystemCheckPayload
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  const Key = Check.Key;
  const Existing = CriticalSystemChecks.getForClient(UUID, false)?.get(Key) || null;
  const Next = resolveSystemCheck(
    Key,
    Check as unknown as Record<string, unknown>,
    Existing ? Existing.Check : null,
    Target.PowerStatus,
    Target.Temperatures
  );
  const Timestamp = Date.now();
  const [WriteErr] = await CriticalRepo.SystemChecks.Mark(
    SystemCheckToRow(UUID, Key, Next, Timestamp)
  );
  if (WriteErr) return Fail('Failed to save monitored system check');

  CriticalSystemChecks.setForClient(UUID, Key, { Key, Check: Next });
  Target.MarkSystemCheck(Key, Next);
  BroadcastManager.emit('ClientUpdated', Target);
  await RecordMonitoredMark<SystemCheckFields>(
    Target,
    SYSTEM_CHECK_NAMES[Key] || Key,
    Existing ? Existing.Check : null,
    Next,
    SYSTEM_CHECK_CONDITIONS
  );
  return Ok(!Existing);
}

export async function RemoveSystemCheck(
  UUID: string,
  Key: ClientSystemCheckKey
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');

  const WasMonitored = !!CriticalSystemChecks.getForClient(UUID, false)?.get(Key);
  const [WriteErr] = await CriticalRepo.SystemChecks.Remove(UUID, Key);
  if (WriteErr) return Fail('Failed to stop monitoring system check');

  CriticalSystemChecks.removeForClient(UUID, Key);
  Target.UnmarkSystemCheck(Key);
  BroadcastManager.emit('ClientUpdated', Target);
  if (WasMonitored) await RecordMonitoredRemoval(Target, SYSTEM_CHECK_NAMES[Key] || Key);
  return Ok(true);
}
