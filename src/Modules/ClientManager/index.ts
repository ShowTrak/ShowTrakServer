// ClientManager
// - Tracks connected clients in memory for fast updates
// - Persists durable fields to the database (nickname, group, IP, etc.)
// - Emits events on changes so UI and other modules remain reactive
import type {
  ValidatedApplicationDelta,
  ValidatedHeartbeat,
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
import type {
  ClientElevationView,
  ClientEncryptionBlock,
  ClientFilesView,
  ClientRemoteDesktopView,
  ClientTerminalView,
} from '@showtrak/protocol';
import type { ClientKeyChangeView } from '../../common/key-change';
import type { PowerAction } from '../../common/power-action';
import type { Client } from './client';
import type {
  ClientSystemCheckKey,
  USBDevice,
  Result,
  CriticalDisplayPayload,
  CriticalAudioDevicePayload,
  CriticalNetworkInterfacePayload,
  ClientServiceView,
  CriticalServicePayload,
  CriticalStorageVolumePayload,
  ClientSystemCheckPayload,
} from '@showtrak/protocol';
import type {
  CriticalUSBDevicePayloadResult,
  CriticalUSBNamePayloadResult,
  CriticalApplicationPayloadResult,
} from '../IPCValidation';
import type { ReportedServices } from './services';
import * as ExpectedOffline from './expected-offline';
import * as ManagerCache from './manager-cache';
import * as ManagerConnection from './manager-connection';
import * as ManagerTelemetry from './manager-telemetry';
import * as ManagerMarks from './manager-marks';
import * as ManagerMacAddresses from './manager-mac-addresses';
import * as ManagerEdits from './manager-edits';
import * as ManagerGroups from './manager-groups';

// Public surface of the ClientManager. Exported so consumers that must break an
// import cycle with a lazy `require('../ClientManager')` can type the cast as
// `{ Manager: ClientManagerType }` instead of `{ Manager: any }`. Most methods
// follow the `Result<T>` tuple convention; the few that predate it (`Exists`,
// `GetClientsInGroup`, and the void lifecycle hooks) keep their historical shape.
export interface ClientManagerType {
  Initialized: boolean;
  Init(): Promise<void>;
  /** Resolves once the client list is in memory. Never rejects. */
  WhenLoaded(): Promise<void>;
  ClearCache(): Promise<void>;
  Timeout(UUID: string): Promise<void>;
  // The client's socket closed. Marks it offline once its grace period has run
  // out, unless it heartbeats again first; immediately when the grace is 0.
  Disconnected(UUID: string, Options?: { MinGraceSeconds?: number }): Promise<void>;
  // A script that restarts or shuts down the computer was just sent to this client, so
  // going offline is expected of it; and that script has ended (`Ran`: without failing).
  ExpectPowerAction(UUID: string, Action: PowerAction, Script: string): void;
  EndPowerAction(UUID: string, Ran: boolean): void;
  SetTransport(
    UUID: string,
    Transport: { Encrypted?: boolean | null; Block?: ClientEncryptionBlock | null }
  ): Promise<Result<boolean>>;
  // Its entry was read from the database again while it is connected.
  RestoreOnline(UUID: string): Promise<void>;
  ResetEncryptionKey(UUID: string): Promise<Result<boolean>>;
  NoteNewEncryptionKey(UUID: string, IP: string): Promise<Result<boolean>>;
  DismissNewEncryptionKey(UUID: string | null): Promise<Result<boolean>>;
  // A TLS connection from this address was abandoned before it carried
  // anything (see SecureTransport/certificate-refusals).
  NoteAbandonedSecureConnection(Address: string, Now?: number): void;
  // A connection is here as this client with a key other than the one on record,
  // which is kept (only happens while encryption is not Required), or none is
  // any more: null.
  SetEncryptionKeyChange(
    UUID: string,
    Change: ClientKeyChangeView | null
  ): Promise<Result<boolean>>;
  // A heartbeat for this client arrived on this connection, from this address
  // (see ./duplicate-identity: two machines connected as one client).
  NoteHeartbeatSource(UUID: string, ConnectionID: string, Address: string, Now?: number): void;
  // That connection closed.
  ForgetHeartbeatSource(UUID: string, ConnectionID: string): void;
  SetTerminal(UUID: string, Terminal: ClientTerminalView | null): Promise<Result<boolean>>;
  SetRemoteDesktop(
    UUID: string,
    RemoteDesktop: ClientRemoteDesktopView | null,
    Remember: boolean
  ): Promise<Result<boolean>>;
  SetFiles(UUID: string, Files: ClientFilesView | null): Promise<Result<boolean>>;
  SetElevation(UUID: string, Elevation: ClientElevationView | null): Promise<Result<boolean>>;
  Heartbeat(UUID: string, Data: ValidatedHeartbeat, IP: string): Promise<Result<string>>;
  SystemInfo(UUID: string, Data: ValidatedSystemInfo, IP: string): Promise<Result<string>>;
  SetUSBDeviceList(UUID: string, DeviceList: ValidatedUSBDevice[]): Promise<Result<string>>;
  SetIntegratedActions(UUID: string, Actions: unknown): Promise<Result<unknown[]>>;
  SetIntegratedState(UUID: string, State: unknown, Message: unknown): Promise<Result<boolean>>;
  SetIdentifying(UUID: string, Identifying: unknown): Promise<Result<boolean>>;
  SetNetworkInterfaces(
    UUID: string,
    Interfaces: ValidatedNetworkInterface[]
  ): Promise<Result<string>>;
  SetRunningApplications(
    UUID: string,
    Snapshot: ValidatedRunningApplications
  ): Promise<Result<string>>;
  SetDisplayList(UUID: string, DisplayList: ValidatedDisplay[]): Promise<Result<string>>;
  ApplyNetworkInterfaceDelta(
    UUID: string,
    Delta: ValidatedNetworkInterfaceDelta
  ): Promise<Result<string>>;
  ApplyDisplayDelta(UUID: string, Delta: ValidatedDisplayDelta): Promise<Result<string>>;
  ApplyApplicationDelta(UUID: string, Delta: ValidatedApplicationDelta): Promise<Result<string>>;
  MarkApplicationCritical(
    UUID: string,
    Application: CriticalApplicationPayloadResult
  ): Promise<Result<boolean>>;
  RemoveApplicationCritical(UUID: string, ApplicationName: unknown): Promise<Result<boolean>>;
  IsApplicationCritical(UUID: string, ApplicationName: unknown): Promise<Result<boolean>>;
  MarkUSBDeviceCritical(
    UUID: string,
    Device: CriticalUSBDevicePayloadResult
  ): Promise<Result<boolean>>;
  RemoveUSBDeviceCritical(UUID: string, SerialNumber: unknown): Promise<Result<boolean>>;
  IsUSBDeviceCritical(UUID: string, SerialNumber: unknown): Promise<Result<boolean>>;
  MarkUSBNameCritical(UUID: string, Device: CriticalUSBNamePayloadResult): Promise<Result<boolean>>;
  RemoveUSBNameCritical(
    UUID: string,
    Device: CriticalUSBNamePayloadResult
  ): Promise<Result<boolean>>;
  IsUSBNameCritical(UUID: string, NameKey: unknown): Promise<Result<boolean>>;
  MarkDisplayCritical(UUID: string, Display: CriticalDisplayPayload): Promise<Result<boolean>>;
  RemoveDisplayCritical(UUID: string, DisplayID: unknown): Promise<Result<boolean>>;
  IsDisplayCritical(UUID: string, DisplayID: unknown): Promise<Result<boolean>>;
  SetAudioDevices(UUID: string, Snapshot: ValidatedAudioDevices): Promise<Result<string>>;
  // Battery / mains / sleep, and temperatures (clients from 3.27.0).
  SetPowerStatus(UUID: string, Snapshot: ValidatedPowerStatus): Promise<Result<string>>;
  SetTemperatures(UUID: string, Snapshot: ValidatedTemperatures): Promise<Result<string>>;
  // Mark an endpoint critical or update its conditions; Ok(true) when newly marked.
  MarkAudioDeviceCritical(
    UUID: string,
    Device: CriticalAudioDevicePayload
  ): Promise<Result<boolean>>;
  RemoveAudioDeviceCritical(UUID: string, EndpointID: unknown): Promise<Result<boolean>>;
  // Mark a network interface critical or update its conditions; Ok(true) when newly marked.
  MarkNetworkInterfaceCritical(
    UUID: string,
    Interface: CriticalNetworkInterfacePayload
  ): Promise<Result<boolean>>;
  RemoveNetworkInterfaceCritical(UUID: string, Name: unknown): Promise<Result<boolean>>;
  // Mounted volumes (clients from 3.28.0).
  SetStorageVolumes(UUID: string, Snapshot: ValidatedStorageVolumes): Promise<Result<string>>;
  // Monitor a volume or update its conditions; Ok(true) when newly monitored.
  MarkStorageVolumeCritical(
    UUID: string,
    Volume: CriticalStorageVolumePayload
  ): Promise<Result<boolean>>;
  RemoveStorageVolumeCritical(UUID: string, MountPoint: unknown): Promise<Result<boolean>>;
  // What one connection knows of the machine's services (clients from 3.32.1).
  SetServices(UUID: string, Reported: ReportedServices): Promise<Result<string>>;
  // Every service, monitored or not; Ok(null) when the client never reported any.
  GetServices(UUID: string): Promise<Result<ClientServiceView[] | null>>;
  // Monitor a service or change what it should be doing; Ok(true) when newly monitored.
  MarkServiceCritical(UUID: string, Service: CriticalServicePayload): Promise<Result<boolean>>;
  RemoveServiceCritical(UUID: string, Key: unknown): Promise<Result<boolean>>;
  MarkSystemCheck(UUID: string, Check: ClientSystemCheckPayload): Promise<Result<boolean>>;
  RemoveSystemCheck(UUID: string, Key: ClientSystemCheckKey): Promise<Result<boolean>>;
  // Per-client MAC addresses (the Wake-on-LAN target set). Add resolves to
  // Ok(true) when a new address was stored, Ok(false) when it was already on
  // file or was a reported address filtered out as non-external.
  AddMacAddress(
    UUID: string,
    MacAddress: unknown,
    Options?: {
      Source?: 'Reported' | 'Manual';
      InterfaceName?: string | null;
      markUnsaved?: boolean;
    }
  ): Promise<Result<boolean>>;
  RemoveMacAddress(UUID: string, MacAddress: unknown): Promise<Result<boolean>>;
  USBDeviceAdded(UUID: string, Device: USBDevice): Promise<Result<string>>;
  USBDeviceRemoved(UUID: string, Device: USBDevice): Promise<Result<string>>;
  Update(UUID: string, Data: unknown): Promise<Result<Client>>;
  Create(UUID: string): Promise<Result<boolean>>;
  CreateUnassigned(Name: string, Count: number): Promise<Result<Client[]>>;
  Delete(UUID: string): Promise<Result<boolean>>;
  ReplaceClient(CurrentUUID: unknown, ReplacementUUID: unknown): Promise<Result<Client>>;
  /** Null when the database could not say. */
  Exists(UUID: string): Promise<boolean | null>;
  Get(UUID: string): Promise<Result<Client>>;
  // Resolve a real client by its slug (case-insensitive), for OSC/API addressing.
  GetBySlug(Slug: string): Promise<Client | null>;
  GetAll(): Promise<Result<Client[]>>;
  // The clients in memory, at once: for a caller that cannot wait and runs again
  // when the list changes.
  Loaded(): readonly Client[];
  // Whether a client runs a version older than this server supports. False for
  // one that is not known here.
  IsOutdated(UUID: string): boolean;
  // Assign generated unique slugs to any client row still missing one. Returns
  // how many were back-filled. Idempotent.
  BackfillSlugs(): Promise<number>;
  GetClientsInGroup(GroupID: unknown): Promise<Client[]>;
  MoveGroupToNoGroup(GroupID: unknown): Promise<Result<number>>;
  ReconcileOrphanedGroups(ValidGroupIDs: unknown): Promise<Result<number>>;
  SetGroupOrder(GroupID: unknown, orderedUUIDs: readonly string[]): Promise<Result<boolean>>;
  SetGroupOrderWithWeights(
    GroupID: unknown,
    orderedUUIDs: readonly string[],
    weights: readonly number[]
  ): Promise<Result<boolean>>;
}

// The object is created in ./manager-cache, where every manager-* sibling
// reaches the other methods through it. This module gives it its methods, in
// this order, and exports it.
const Manager = ManagerCache.Manager;

Manager.Timeout = ManagerConnection.Timeout;
Manager.ExpectPowerAction = ExpectedOffline.ExpectPowerAction;
Manager.EndPowerAction = ExpectedOffline.EndPowerAction;
Manager.SetTransport = ManagerConnection.SetTransport;
Manager.RestoreOnline = ManagerConnection.RestoreOnline;
Manager.NoteAbandonedSecureConnection = ManagerConnection.NoteAbandonedSecureConnection;
Manager.NoteHeartbeatSource = ManagerConnection.NoteHeartbeatSource;
Manager.ForgetHeartbeatSource = ManagerConnection.ForgetHeartbeatSource;
Manager.SetEncryptionKeyChange = ManagerConnection.SetEncryptionKeyChange;
Manager.ResetEncryptionKey = ManagerConnection.ResetEncryptionKey;
Manager.NoteNewEncryptionKey = ManagerConnection.NoteNewEncryptionKey;
Manager.DismissNewEncryptionKey = ManagerConnection.DismissNewEncryptionKey;
Manager.SetTerminal = ManagerConnection.SetTerminal;
Manager.SetRemoteDesktop = ManagerConnection.SetRemoteDesktop;
Manager.SetFiles = ManagerConnection.SetFiles;
Manager.SetElevation = ManagerConnection.SetElevation;
Manager.Disconnected = ManagerConnection.Disconnected;
Manager.Heartbeat = ManagerConnection.Heartbeat;
Manager.SetUSBDeviceList = ManagerTelemetry.SetUSBDeviceList;
Manager.SetIntegratedActions = ManagerConnection.SetIntegratedActions;
Manager.SetIntegratedState = ManagerConnection.SetIntegratedState;
Manager.SetIdentifying = ManagerConnection.SetIdentifying;
Manager.SetNetworkInterfaces = ManagerTelemetry.SetNetworkInterfaces;
Manager.ApplyNetworkInterfaceDelta = ManagerTelemetry.ApplyNetworkInterfaceDelta;
Manager.ApplyDisplayDelta = ManagerTelemetry.ApplyDisplayDelta;
Manager.ApplyApplicationDelta = ManagerTelemetry.ApplyApplicationDelta;
Manager.SetRunningApplications = ManagerTelemetry.SetRunningApplications;
Manager.MarkApplicationCritical = ManagerMarks.MarkApplicationCritical;
Manager.RemoveApplicationCritical = ManagerMarks.RemoveApplicationCritical;
Manager.IsApplicationCritical = ManagerMarks.IsApplicationCritical;
Manager.USBDeviceAdded = ManagerTelemetry.USBDeviceAdded;
Manager.USBDeviceRemoved = ManagerTelemetry.USBDeviceRemoved;
Manager.MarkUSBDeviceCritical = ManagerMarks.MarkUSBDeviceCritical;
Manager.RemoveUSBDeviceCritical = ManagerMarks.RemoveUSBDeviceCritical;
Manager.IsUSBDeviceCritical = ManagerMarks.IsUSBDeviceCritical;
Manager.MarkUSBNameCritical = ManagerMarks.MarkUSBNameCritical;
Manager.RemoveUSBNameCritical = ManagerMarks.RemoveUSBNameCritical;
Manager.IsUSBNameCritical = ManagerMarks.IsUSBNameCritical;
Manager.SetDisplayList = ManagerTelemetry.SetDisplayList;
Manager.MarkDisplayCritical = ManagerMarks.MarkDisplayCritical;
Manager.RemoveDisplayCritical = ManagerMarks.RemoveDisplayCritical;
Manager.IsDisplayCritical = ManagerMarks.IsDisplayCritical;
Manager.SetAudioDevices = ManagerTelemetry.SetAudioDevices;
Manager.SetPowerStatus = ManagerTelemetry.SetPowerStatus;
Manager.SetTemperatures = ManagerTelemetry.SetTemperatures;
Manager.MarkAudioDeviceCritical = ManagerMarks.MarkAudioDeviceCritical;
Manager.RemoveAudioDeviceCritical = ManagerMarks.RemoveAudioDeviceCritical;
Manager.MarkNetworkInterfaceCritical = ManagerMarks.MarkNetworkInterfaceCritical;
Manager.RemoveNetworkInterfaceCritical = ManagerMarks.RemoveNetworkInterfaceCritical;
Manager.SetStorageVolumes = ManagerTelemetry.SetStorageVolumes;
Manager.MarkStorageVolumeCritical = ManagerMarks.MarkStorageVolumeCritical;
Manager.RemoveStorageVolumeCritical = ManagerMarks.RemoveStorageVolumeCritical;
Manager.SetServices = ManagerTelemetry.SetServices;
Manager.GetServices = ManagerTelemetry.GetServices;
Manager.MarkServiceCritical = ManagerMarks.MarkServiceCritical;
Manager.RemoveServiceCritical = ManagerMarks.RemoveServiceCritical;
Manager.MarkSystemCheck = ManagerMarks.MarkSystemCheck;
Manager.RemoveSystemCheck = ManagerMarks.RemoveSystemCheck;
Manager.AddMacAddress = ManagerMacAddresses.AddMacAddress;
Manager.RemoveMacAddress = ManagerMacAddresses.RemoveMacAddress;
Manager.SystemInfo = ManagerTelemetry.SystemInfo;
Manager.Update = ManagerEdits.Update;
Manager.Create = ManagerEdits.Create;
Manager.CreateUnassigned = ManagerEdits.CreateUnassigned;
Manager.Delete = ManagerEdits.Delete;
Manager.ReplaceClient = ManagerCache.ReplaceClient;
Manager.Exists = ManagerCache.Exists;
Manager.Get = ManagerCache.Get;
Manager.GetBySlug = ManagerCache.GetBySlug;
Manager.BackfillSlugs = ManagerCache.BackfillSlugs;
Manager.Initialized = false;
Manager.Init = ManagerCache.Init;
Manager.GetAll = ManagerCache.GetAll;
Manager.Loaded = ManagerCache.CachedClients;
Manager.IsOutdated = ManagerCache.IsOutdated;
Manager.GetClientsInGroup = ManagerGroups.GetClientsInGroup;
Manager.MoveGroupToNoGroup = ManagerGroups.MoveGroupToNoGroup;
Manager.ReconcileOrphanedGroups = ManagerGroups.ReconcileOrphanedGroups;
Manager.SetGroupOrder = ManagerGroups.SetGroupOrder;
Manager.SetGroupOrderWithWeights = ManagerGroups.SetGroupOrderWithWeights;
Manager.WhenLoaded = ManagerCache.WhenLoaded;
Manager.ClearCache = ManagerCache.ClearCache;

export { Manager };
