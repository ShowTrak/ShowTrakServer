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
import { CreateLogger } from '../Logger';
import { IsArray } from '@showtrak/protocol/common';
import { Manager as DB } from '../DB';
import { CreateClientsRepository } from '../DB/repositories/clients';
import { CreateClientMacAddressesRepository } from '../DB/repositories/client-mac-addresses';
import { NormalizeMacAddress, IsExternalMacAddress } from '../MacAddress';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as UUIDManager } from '../UUID';
import { Manager as SecureTransport } from '../SecureTransport';
import type {
  ClientElevationView,
  ClientEncryptionBlock,
  ClientTerminalView,
} from '@showtrak/protocol';
// Safe direction: VariableManager depends only on DB/Broadcast/Utils, never on
// ClientManager, so this import cannot close a cycle.
import { Manager as VariableManager } from '../VariableManager';
import * as SlugService from '../Slug';
import { Ok, Fail } from '../Utils';
import { Client } from './client';
import { AsRecord } from './normalizers';
import { NormalizeIntegratedActions } from './integrated-actions';
import {
  ResolveOfflineGraceSeconds,
  SchedulePendingTimeout,
  CancelPendingTimeout,
} from './offline-grace';
import { RecordAction, RecordEdit, RecordUpdate } from '../AuditLog/edits';
import { Manager as AuditLog } from '../AuditLog';
import {
  CreateRefusalTracker,
  NormaliseAddress,
  REFUSAL_HOLD_MS,
} from '../SecureTransport/certificate-refusals';
import { CreateDuplicateTracker, DUPLICATE_HOLD_MS } from './duplicate-identity';
import { Entity, Line, Value } from '../AuditLog/message';
import { DiffFields, type FieldSpec } from '../AuditLog/diff';
import { ClientDisplayName } from '../AuditLog/status';
import { AuditBefore, AuditStep, GroupTitle, ScriptName, Seconds } from '../Shared/audit-names';
import type {
  ClientSystemCheckKey,
  USBDevice,
  Result,
  CriticalDisplayPayload,
  CriticalAudioDevicePayload,
  CriticalNetworkInterfacePayload,
  CriticalStorageVolumePayload,
  ClientSystemCheckPayload,
} from '@showtrak/protocol';
import type {
  CriticalUSBDevicePayloadResult,
  CriticalUSBNamePayloadResult,
  CriticalApplicationPayloadResult,
} from '../IPCValidation';
import * as ManagerCache from './manager-cache';
import {
  IsCacheAuthoritative,
  adoptIntoCache,
  addClientToCache,
  removeClientFromCache,
  CachedClients,
  ClientIndex,
} from './manager-cache';
import * as ManagerMarks from './manager-marks';
import { MacAddresses, CLIENT_SIDE_INDEXES, applyCriticalState } from './manager-monitored';
import { ClientAuditBase, PendingHostname } from './manager-audit';

const Logger = CreateLogger('ClientManager');

const ClientsRepo = CreateClientsRepository(DB);
const MacAddressesRepo = CreateClientMacAddressesRepository(DB);

// How stale a MAC's LastSeen must be before a client re-reporting it is worth a
// DB write. SystemInfo arrives every 20s per client; LastSeen is only ever read
// at minute granularity, so refreshing it on every report would be write
// amplification for no observable gain.
const MAC_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

// Public surface of the ClientManager. Exported so consumers that must break an
// import cycle with a lazy `require('../ClientManager')` can type the cast as
// `{ Manager: ClientManagerType }` instead of `{ Manager: any }`. Most methods
// follow the `Result<T>` tuple convention; the few that predate it (`Exists`,
// `GetClientsInGroup`, and the void lifecycle hooks) keep their historical shape.
export interface ClientManagerType {
  Initialized: boolean;
  Init(): Promise<void>;
  ClearCache(): Promise<void>;
  Timeout(UUID: string): Promise<void>;
  // The client's socket closed. Marks it offline once its grace period has run
  // out, unless it heartbeats again first; immediately when the grace is 0.
  Disconnected(UUID: string, Options?: { MinGraceSeconds?: number }): Promise<void>;
  SetTransport(
    UUID: string,
    Transport: { Encrypted?: boolean | null; Block?: ClientEncryptionBlock | null }
  ): Promise<Result<boolean>>;
  ResetEncryptionKey(UUID: string): Promise<Result<boolean>>;
  // A TLS connection from this address was abandoned before it carried
  // anything (see SecureTransport/certificate-refusals).
  NoteAbandonedSecureConnection(Address: string, Now?: number): void;
  // A client was let in with a key other than the one on record, which was
  // replaced (only happens while encryption is not Required).
  NoteEncryptionKeyReplaced(UUID: string): Promise<void>;
  // A heartbeat for this client arrived on this connection, from this address
  // (see ./duplicate-identity: two machines connected as one client).
  NoteHeartbeatSource(UUID: string, ConnectionID: string, Address: string, Now?: number): void;
  // That connection closed.
  ForgetHeartbeatSource(UUID: string, ConnectionID: string): void;
  SetTerminal(UUID: string, Terminal: ClientTerminalView | null): Promise<Result<boolean>>;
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
  Exists(UUID: string): Promise<boolean>;
  Get(UUID: string): Promise<Result<Client>>;
  // Resolve a real client by its slug (case-insensitive), for OSC/API addressing.
  GetBySlug(Slug: string): Promise<Client | null>;
  GetAll(): Promise<Result<Client[]>>;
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

Manager.Timeout = async (UUID: string) => {
  // Get answers a miss itself; a separate Exists first only doubled the lookup.
  if (!ClientIndex.has(UUID) && !(await Manager.Exists(UUID))) return;
  const [Err, TimedOutClient] = await Manager.Get(UUID);
  if (Err) return Logger.error('Failed to get client for timeout:', Err);
  if (!TimedOutClient) return Logger.warn(`Client ${UUID} not found for timeout.`);
  TimedOutClient.SetOnline(false);
  return;
};

// How the client's current connection stands with the client-encryption
// setting (see Server/client-namespace). Runtime state only: nothing is stored.
Manager.SetTransport = async (
  UUID: string,
  Transport: { Encrypted?: boolean | null; Block?: ClientEncryptionBlock | null }
) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  // It is here, talking: whatever its address was seen doing before is over.
  StopShowingCertificateRefusal(Target);
  Target.SetTransport(Transport);
  return Ok(true);
};

// Clients shown as refusing this server's certificate, and when each stops
// being shown so unless it is seen doing it again.
const CertificateRefusals = CreateRefusalTracker();
const CertificateRefusalTimers = new Map<string, NodeJS.Timeout>();

function StopShowingCertificateRefusal(Target: Client): void {
  const Timer = CertificateRefusalTimers.get(Target.UUID);
  if (Timer) clearTimeout(Timer);
  CertificateRefusalTimers.delete(Target.UUID);
  if (Target.IP) CertificateRefusals.Forget(Target.IP);
}

Manager.NoteAbandonedSecureConnection = (Address: string, Now: number = Date.now()) => {
  const IP = NormaliseAddress(Address);
  if (!IP) return;
  // Only a client that is known at that address and is not connected. What
  // anything else does to the port is not a client refusing this server.
  const Residents = CachedClients().filter(
    (Resident) =>
      !Resident.Integrated &&
      !Resident.Online &&
      (Resident.EncryptionBlock === null || Resident.EncryptionBlock === 'certificate') &&
      NormaliseAddress(Resident.IP) === IP
  );
  if (!Residents.length) return;
  if (!CertificateRefusals.Note(IP, Now)) return;
  for (const Resident of Residents) {
    if (Resident.EncryptionBlock !== 'certificate') {
      Logger.warn(
        `Client ${Resident.UUID} at ${IP} keeps abandoning encrypted connections: ` +
          "it trusts a different server's certificate"
      );
    }
    Resident.SetTransport({ Block: 'certificate' });
    const Previous = CertificateRefusalTimers.get(Resident.UUID);
    if (Previous) clearTimeout(Previous);
    const Timer = setTimeout(() => {
      CertificateRefusalTimers.delete(Resident.UUID);
      if (Resident.EncryptionBlock === 'certificate') Resident.SetTransport({ Block: null });
    }, REFUSAL_HOLD_MS);
    if (typeof Timer.unref === 'function') Timer.unref();
    CertificateRefusalTimers.set(Resident.UUID, Timer);
  }
};

// Clients shown as two machines at once, and when each stops being shown so
// unless it is seen again.
const Duplicates = CreateDuplicateTracker();
const DuplicateTimers = new Map<string, NodeJS.Timeout>();

Manager.NoteHeartbeatSource = (
  UUID: string,
  ConnectionID: string,
  Address: string,
  Now: number = Date.now()
) => {
  const Addresses = Duplicates.Note(UUID, ConnectionID, NormaliseAddress(Address) || Address, Now);
  if (!Addresses) return;
  // Only ever a client that is in the list: this follows its heartbeat.
  const Target = ClientIndex.get(UUID);
  if (!Target) return;
  if (!Target.DuplicateIdentity) {
    Logger.warn(
      `Two machines are connected as client ${UUID} (${Addresses.join(', ')}): ` +
        'one is a copy of the other, and everything sent to it reaches both'
    );
    // The operator hears of it wherever they are looking: until it is put
    // right, anything they send this client runs on both machines.
    BroadcastManager.emit(
      'Notify',
      `Two machines are connected as "${ClientDisplayName(Target)}". Its Info tab says more.`,
      'error',
      15000
    );
  }
  Target.SetDuplicateIdentity({ Addresses });
  const Previous = DuplicateTimers.get(UUID);
  if (Previous) clearTimeout(Previous);
  const Timer = setTimeout(() => {
    DuplicateTimers.delete(UUID);
    Target.SetDuplicateIdentity(null);
  }, DUPLICATE_HOLD_MS);
  if (typeof Timer.unref === 'function') Timer.unref();
  DuplicateTimers.set(UUID, Timer);
};

Manager.ForgetHeartbeatSource = (UUID: string, ConnectionID: string) => {
  Duplicates.Forget(UUID, ConnectionID);
};

Manager.NoteEncryptionKeyReplaced = async (UUID: string) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err || !Target) return;
  // Nobody asked for this from any surface: it is something that happened.
  AuditLog.Record({
    ...ClientAuditBase(Target),
    Category: 'status',
    Severity: 'warning',
    Summary: Line(Entity(ClientDisplayName(Target)), ' presented a new encryption key'),
    Details: [
      'The key on record was replaced. Expected after the client was reset or adopted again.',
    ],
  });
};

// Forget the key a client proves itself with, so the next one it presents is
// taken on trust. For a client that was reset or reinstalled while the server
// requires encryption, which would otherwise be refused for good.
Manager.ResetEncryptionKey = async (UUID: string) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  SecureTransport.ForgetClientKey(UUID);
  Logger.log(`Encryption key reset for client ${UUID}`);
  await AuditStep(() =>
    RecordAction({
      ...ClientAuditBase(Target),
      Summary: Line('Reset the encryption key of ', Entity(ClientDisplayName(Target))),
      Details: ['The next key it presents is taken on trust.'],
    })
  );
  // Its connections are dropped so it comes back and presents its key afresh.
  BroadcastManager.emit('ClientEncryptionKeyReset', UUID);
  return Ok(true);
};

// What the client's current connection offers for the Live Terminal (see
// TerminalManager). Runtime state only: nothing is stored.
Manager.SetTerminal = async (UUID: string, Terminal: ClientTerminalView | null) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetTerminal(Terminal);
  return Ok(true);
};

// Whether the client's current connection can run things as administrator (see
// ElevationManager). Runtime state only: nothing is stored.
Manager.SetElevation = async (UUID: string, Elevation: ClientElevationView | null) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetElevation(Elevation);
  return Ok(true);
};

Manager.Disconnected = async (UUID: string, Options: { MinGraceSeconds?: number } = {}) => {
  const Cached = ClientIndex.get(UUID);
  const Seconds = Math.max(
    ResolveOfflineGraceSeconds(Cached ? Cached.OfflineGraceSeconds : null),
    Number(Options.MinGraceSeconds) || 0
  );
  if (Seconds <= 0) return Manager.Timeout(UUID);
  Logger.log(`Client ${UUID} disconnected; marking offline in ${Seconds}s unless it reconnects`);
  SchedulePendingTimeout(UUID, Seconds, () => {
    Manager.Timeout(UUID).catch((err) =>
      Logger.error('Failed to time out client after its grace period:', err)
    );
  });
};

// Fast path for frequent telemetry: update cached client or hydrate from DB
Manager.Heartbeat = async (UUID: string, Data: ValidatedHeartbeat, IP: string) => {
  let CachedClient = ClientIndex.get(UUID) || null;
  if (!CachedClient) {
    if (IsCacheAuthoritative()) return Fail('Client Not Valid');
    Logger.debug(`Client ${UUID} not found in memory, fetching from database.`);
    const [Err, FetchedClient] = await ClientsRepo.GetByUUID(UUID);
    if (Err) {
      Logger.error('Failed to fetch client from database:', Err);
      return Fail('Failed to fetch client');
    }
    if (!FetchedClient) {
      return Fail('Client Not Valid');
    } else {
      const { client, added } = adoptIntoCache(applyCriticalState(new Client(FetchedClient)));
      CachedClient = client;
      if (added) {
        BroadcastManager.emit('ClientListChanged');
      }
    }
  }

  // Back inside its grace period: the disconnect was a blip, not an outage.
  if (CancelPendingTimeout(UUID)) {
    Logger.log(`Client ${UUID} reconnected within its grace period`);
  }

  // Both are async (they persist a change), so they are only entered when the
  // value actually moved; on an ordinary heartbeat neither does.
  const Version = Data.Version || null;
  if (CachedClient.Version !== Version) {
    await CachedClient.SetVersion(Version, { markUnsaved: false });
  }
  if (CachedClient.IP !== (IP || null)) {
    await CachedClient.SetIP(IP || null, { markUnsaved: false });
  }
  CachedClient.SetScriptsFingerprint(
    Data && Data.ScriptsFingerprint ? Data.ScriptsFingerprint : null
  );
  CachedClient.SetOnline(true);
  CachedClient.SetLastSeen(Date.now());
  CachedClient.SetVitals(Data.Vitals);

  return Ok('Heartbeat processed successfully');
};

Manager.SetUSBDeviceList = async (UUID: string, DeviceList: ValidatedUSBDevice[]) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetUSBDeviceList(DeviceList);
  return Ok('USB Device List updated successfully');
};

// Register/replace the integrated action (event) catalog declared by an
// integrated client over Socket.IO. The payload is normalized/sanitized before
// being stored on the cached Client instance.
Manager.SetIntegratedActions = async (UUID: string, Actions: unknown) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  const Normalized = NormalizeIntegratedActions(Actions);
  Target.SetIntegratedActions(Normalized);
  return Ok(Normalized);
};

// Apply a manual health state (ONLINE / DEGRADED) reported by an integrated
// client over the SDK. OFFLINE is rejected (driven by the connection only).
Manager.SetIntegratedState = async (UUID: string, State: unknown, Message: unknown) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  const Applied = Target.SetIntegratedState(State, Message);
  if (!Applied) return Fail('Invalid integrated state');
  return Ok(true);
};

// Toggle identify mode on a client. Ensures the client is cached so the
// runtime flag survives until the next heartbeat re-render.
Manager.SetIdentifying = async (UUID: string, Identifying: unknown) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetIdentifying(Identifying);
  return Ok(true);
};

Manager.SetNetworkInterfaces = async (UUID: string, Interfaces: ValidatedNetworkInterface[]) => {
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
};

// --- Incremental telemetry -------------------------------------------------
// Each of these merges a client-reported change into the cached client. The
// corresponding Set* method above remains the authority and replaces the state
// outright on connect and on the periodic resync, so a delta that lands against
// a stale baseline self-corrects within one resync interval.

Manager.ApplyNetworkInterfaceDelta = async (
  UUID: string,
  Delta: ValidatedNetworkInterfaceDelta
) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.ApplyNetworkInterfaceDelta(Delta);
  // Same reason as SetNetworkInterfaces: this payload carries the per-address
  // `internal` flag, and a newly appeared interface may be the only place a
  // usable MAC (a Wi-Fi adapter's, typically) is ever reported.
  await IngestReportedMacAddresses(UUID, CollectReportedMacAddresses(Target.NetworkInterfaces));
  return Ok('Network interface delta applied successfully');
};

Manager.ApplyDisplayDelta = async (UUID: string, Delta: ValidatedDisplayDelta) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.ApplyDisplayDelta(Delta);
  return Ok('Display delta applied successfully');
};

Manager.ApplyApplicationDelta = async (UUID: string, Delta: ValidatedApplicationDelta) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.ApplyApplicationDelta(Delta);
  return Ok('Application delta applied successfully');
};

Manager.SetRunningApplications = async (UUID: string, Snapshot: ValidatedRunningApplications) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetRunningApplications(Snapshot || {});
  return Ok('Running applications updated successfully');
};

Manager.MarkApplicationCritical = ManagerMarks.MarkApplicationCritical;
Manager.RemoveApplicationCritical = ManagerMarks.RemoveApplicationCritical;
Manager.IsApplicationCritical = ManagerMarks.IsApplicationCritical;

Manager.USBDeviceAdded = async (UUID: string, Device: USBDevice) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.USBDeviceAdded(Device);
  return Ok('Updated');
};

Manager.USBDeviceRemoved = async (UUID: string, Device: USBDevice) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.USBDeviceRemoved(Device);
  return Ok('Updated');
};

Manager.MarkUSBDeviceCritical = ManagerMarks.MarkUSBDeviceCritical;
Manager.RemoveUSBDeviceCritical = ManagerMarks.RemoveUSBDeviceCritical;
Manager.IsUSBDeviceCritical = ManagerMarks.IsUSBDeviceCritical;
Manager.MarkUSBNameCritical = ManagerMarks.MarkUSBNameCritical;
Manager.RemoveUSBNameCritical = ManagerMarks.RemoveUSBNameCritical;
Manager.IsUSBNameCritical = ManagerMarks.IsUSBNameCritical;

Manager.SetDisplayList = async (UUID: string, DisplayList: ValidatedDisplay[]) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetDisplayList(DisplayList);
  return Ok('Display List updated successfully');
};

Manager.MarkDisplayCritical = ManagerMarks.MarkDisplayCritical;
Manager.RemoveDisplayCritical = ManagerMarks.RemoveDisplayCritical;
Manager.IsDisplayCritical = ManagerMarks.IsDisplayCritical;

Manager.SetAudioDevices = async (UUID: string, Snapshot: ValidatedAudioDevices) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetAudioDevices(Snapshot);
  return Ok('Audio devices updated successfully');
};

Manager.SetPowerStatus = async (UUID: string, Snapshot: ValidatedPowerStatus) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetPowerStatus(Snapshot);
  return Ok('Power status updated successfully');
};

Manager.SetTemperatures = async (UUID: string, Snapshot: ValidatedTemperatures) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetTemperatures(Snapshot);
  return Ok('Temperatures updated successfully');
};

Manager.MarkAudioDeviceCritical = ManagerMarks.MarkAudioDeviceCritical;
Manager.RemoveAudioDeviceCritical = ManagerMarks.RemoveAudioDeviceCritical;
Manager.MarkNetworkInterfaceCritical = ManagerMarks.MarkNetworkInterfaceCritical;
Manager.RemoveNetworkInterfaceCritical = ManagerMarks.RemoveNetworkInterfaceCritical;

Manager.SetStorageVolumes = async (UUID: string, Snapshot: ValidatedStorageVolumes) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');
  Target.SetStorageVolumes(Snapshot);
  return Ok('Storage volumes updated successfully');
};

Manager.MarkStorageVolumeCritical = ManagerMarks.MarkStorageVolumeCritical;
Manager.RemoveStorageVolumeCritical = ManagerMarks.RemoveStorageVolumeCritical;
Manager.MarkSystemCheck = ManagerMarks.MarkSystemCheck;
Manager.RemoveSystemCheck = ManagerMarks.RemoveSystemCheck;

// Record one MAC against a client, or refresh it if already on file.
//
// 'Reported' addresses come from the client's own NIC enumeration and are
// filtered to physical, externally-reachable interfaces; loopback, virtual
// adapters and randomized Wi-Fi addresses cannot wake a machine and would only
// bloat the table. 'Manual' addresses skip that filter: an operator typing an
// address has context we don't (a NIC we have never seen, an unusual adapter),
// so only syntactic validity is enforced.
//
// Returns Ok(false) when a reported address was legitimately filtered out, so
// ingest can tell "rejected" from "stored" without treating it as an error.
Manager.AddMacAddress = async (
  UUID: string,
  MacAddress: unknown,
  {
    Source = 'Manual',
    InterfaceName = null,
    markUnsaved = Source === 'Manual',
  }: {
    Source?: 'Reported' | 'Manual';
    InterfaceName?: string | null;
    markUnsaved?: boolean;
  } = {}
) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');

  const Normalized = NormalizeMacAddress(MacAddress);
  if (!Normalized) return Fail('Invalid MAC address');
  if (Source === 'Reported' && !IsExternalMacAddress(Normalized)) return Ok(false);

  const Now = Date.now();
  const Existing = MacAddresses.getForClient(UUID, false)?.get(Normalized) || null;
  if (Existing) {
    // Already on file: refresh liveness only. Notably this does NOT relabel a
    // manual entry as 'Reported' once the client reports it, so the editor keeps
    // showing how the address got there.
    //
    // Throttled: SystemInfo arrives every 20s per client, and LastSeen is only
    // ever read at minute granularity, so writing on every report would be pure
    // write amplification (one UPDATE per MAC per client per 20s) for no gain.
    // The interface-name check is the exception: if the address has moved to a
    // different adapter that IS worth recording immediately.
    const InterfaceUnchanged = !InterfaceName || InterfaceName === Existing.InterfaceName;
    if (Now - (Existing.LastSeen || 0) < MAC_TOUCH_INTERVAL_MS && InterfaceUnchanged) {
      return Ok(false);
    }
    const [TouchErr] = await MacAddressesRepo.Touch(UUID, Normalized, InterfaceName, Now, {
      markUnsaved,
    });
    if (TouchErr) return Fail('Failed to update MAC address');
    MacAddresses.setForClient(UUID, Normalized, {
      ...Existing,
      InterfaceName: InterfaceName || Existing.InterfaceName,
      LastSeen: Now,
    });
    MacAddresses.applyState(Target);
    return Ok(false);
  }

  const [WriteErr] = await MacAddressesRepo.Add(
    UUID,
    Normalized,
    Source,
    InterfaceName || null,
    Now,
    { markUnsaved }
  );
  if (WriteErr) return Fail('Failed to save MAC address');

  MacAddresses.setForClient(UUID, Normalized, {
    MacAddress: Normalized,
    Source,
    InterfaceName: InterfaceName || null,
    FirstSeen: Now,
    LastSeen: Now,
  });
  MacAddresses.applyState(Target);
  BroadcastManager.emit('ClientUpdated', Target);
  Logger.log(`Client ${UUID} gained ${Source.toLowerCase()} MAC address ${Normalized}`);
  // A reported address is telemetry, not an edit.
  if (Source === 'Manual') {
    await AuditStep(() =>
      RecordEdit({
        ...ClientAuditBase(Target),
        Summary: Line('Added MAC address ', Value(Normalized)),
      })
    );
  }
  return Ok(true);
};

// Forget a MAC. A 'Reported' address the client still has comes back on its next
// NIC report; removal is for retiring addresses the machine no longer carries,
// not for permanently suppressing a live one.
Manager.RemoveMacAddress = async (UUID: string, MacAddress: unknown) => {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');

  const Normalized = NormalizeMacAddress(MacAddress);
  if (!Normalized) return Fail('Invalid MAC address');
  const WasOnFile = !!MacAddresses.getForClient(UUID, false)?.get(Normalized);

  const [WriteErr] = await MacAddressesRepo.Remove(UUID, Normalized);
  if (WriteErr) return Fail('Failed to remove MAC address');

  MacAddresses.removeForClient(UUID, Normalized);
  MacAddresses.applyState(Target);
  // Clients.MacAddress is a denormalized copy of one of these rows, so clear it
  // when it is the one that just went, otherwise the editor's summary field
  // outlives the entry it mirrors. The next report repopulates it if live.
  if (NormalizeMacAddress(Target.MacAddress) === Normalized) {
    await Target.SetMacAddress(null, { markUnsaved: false });
  }
  BroadcastManager.emit('ClientUpdated', Target);
  Logger.log(`Client ${UUID} lost MAC address ${Normalized}`);
  if (WasOnFile) {
    await AuditStep(() =>
      RecordEdit({
        ...ClientAuditBase(Target),
        Summary: Line('Removed MAC address ', Value(Normalized)),
      })
    );
  }
  return Ok(true);
};

// Flatten a normalized NetworkInterfaces snapshot into (MAC, interface name)
// pairs worth storing. Addresses the OS marks `internal` (loopback, and on some
// platforms tunnel endpoints) are dropped here: they belong to no physical NIC
// and no magic packet sent to them could ever reach a sleeping machine.
function CollectReportedMacAddresses(
  Interfaces: Array<{ name?: string; addresses?: Array<{ mac?: unknown; internal?: boolean }> }>
): Array<{ MacAddress: unknown; InterfaceName: string | null }> {
  const Collected: Array<{ MacAddress: unknown; InterfaceName: string | null }> = [];
  for (const Interface of Array.isArray(Interfaces) ? Interfaces : []) {
    const Name = Interface && Interface.name ? String(Interface.name) : null;
    const Addresses = Interface && Array.isArray(Interface.addresses) ? Interface.addresses : [];
    for (const Address of Addresses) {
      if (!Address || Address.internal) continue;
      if (!Address.mac) continue;
      Collected.push({ MacAddress: Address.mac, InterfaceName: Name });
    }
  }
  return Collected;
}

// Merge a batch of client-reported addresses. Additive by design: addresses
// absent from this report are left alone rather than pruned, because a NIC that
// is merely down (undocked laptop, disabled Wi-Fi) still wakes the machine and
// its address is worth keeping. Pruning stale entries is the operator's call.
async function IngestReportedMacAddresses(
  UUID: string,
  Entries: Array<{ MacAddress: unknown; InterfaceName?: string | null }>
): Promise<void> {
  const Seen = new Set<string>();
  for (const Entry of Entries) {
    const Normalized = NormalizeMacAddress(Entry && Entry.MacAddress);
    if (!Normalized || Seen.has(Normalized)) continue;
    Seen.add(Normalized);
    // markUnsaved stays false: a client re-reporting the NICs it has always had
    // must not dirty the workspace, or every heartbeat would prompt a save.
    const [Err] = await Manager.AddMacAddress(UUID, Normalized, {
      Source: 'Reported',
      InterfaceName: (Entry && Entry.InterfaceName) || null,
      markUnsaved: false,
    });
    if (Err) Logger.error(`Failed to ingest MAC address ${Normalized} for ${UUID}`);
  }
}

// One-shot richer payload: hostname + NICs. Every reported interface is stored
// (Wake-on-LAN fans out across all of them); the interface serving the active
// socket IP additionally becomes the client's primary MacAddress, which is what
// the editor shows as the current address.
Manager.SystemInfo = async (UUID: string, Data: ValidatedSystemInfo, IP: string) => {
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
};

// The editor fields an update reports, as the editor names them.
interface ClientAuditFields {
  Nickname: string | null;
  Group: string;
  Slug: string | null;
  RunOnLaunch: string | null;
  LaunchDelay: string | null;
  OfflineGrace: string | null;
}

const CLIENT_AUDIT_FIELDS: readonly FieldSpec<ClientAuditFields>[] = [
  { Key: 'Nickname', Label: 'Nickname' },
  { Key: 'Group', Label: 'Group' },
  { Key: 'Slug', Label: 'Slug' },
  { Key: 'RunOnLaunch', Label: 'Run on Launch' },
  { Key: 'LaunchDelay', Label: 'Launch Delay' },
  { Key: 'OfflineGrace', Label: 'Disconnect Grace Period' },
];

async function ClientAuditFieldsOf(Target: Client): Promise<ClientAuditFields> {
  return {
    Nickname: Target.Nickname,
    Group: await GroupTitle(Target.GroupID),
    Slug: Target.Slug,
    RunOnLaunch: await ScriptName(Target.RunOnLaunchScriptID),
    LaunchDelay: Seconds(Target.RunOnLaunchDelaySeconds),
    // Null inherits the Preferences value.
    OfflineGrace:
      Target.OfflineGraceSeconds === null ? 'Default' : Seconds(Target.OfflineGraceSeconds),
  };
}

Manager.Update = async (UUID: string, Data: unknown) => {
  const [Err, Client] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Client) return Fail('Client Not Found');
  // Recorded however the update ends: the setters that ran before a failure
  // have still landed. Variables are recorded by VariableManager.
  const Before = await AuditBefore(() => ClientAuditFieldsOf(Client));
  const Result = await ApplyClientUpdate(UUID, Client, Data);
  if (Before) {
    await AuditStep(async () =>
      RecordUpdate({
        ...ClientAuditBase(Client),
        Summary: Line('Edited ', Entity(ClientDisplayName(Client))),
        Changes: DiffFields(Before, await ClientAuditFieldsOf(Client), CLIENT_AUDIT_FIELDS),
      })
    );
  }
  return Result;
};

async function ApplyClientUpdate(
  UUID: string,
  Client: Client,
  Data: unknown
): Promise<Result<Client>> {
  const Fields = AsRecord(Data);
  const TouchesLaunch =
    Object.prototype.hasOwnProperty.call(Fields, 'RunOnLaunchScriptID') ||
    Object.prototype.hasOwnProperty.call(Fields, 'RunOnLaunchDelaySeconds');
  if (TouchesLaunch && Client.Integrated === true) {
    return Fail('Launch actions are not supported for integrated clients');
  }
  // Same reasoning as launch actions: an integrated client runs no local agent
  // and executes no scripts, so it has nothing to inject variables into.
  if (Object.prototype.hasOwnProperty.call(Fields, 'Variables') && Client.Integrated === true) {
    return Fail('Variables are not supported for integrated clients');
  }
  // Surface the first failed persist rather than reporting Ok unconditionally:
  // the setters roll their own RAM back on failure, so returning Fail here keeps
  // the UI's view aligned with what actually landed in the row.
  if (Object.prototype.hasOwnProperty.call(Fields, 'Nickname')) {
    const [SetErr] = await Client.SetNickname(Fields.Nickname as string | null);
    if (SetErr) return Fail(SetErr);
  }
  if (Object.prototype.hasOwnProperty.call(Fields, 'GroupID')) {
    const [SetErr] = await Client.SetGroupID(Fields.GroupID as number | string | null);
    if (SetErr) return Fail(SetErr);
  }
  if (Object.prototype.hasOwnProperty.call(Fields, 'Slug')) {
    const [SlugErr, Slug] = await SlugService.ResolveClientSlugEdit(
      Fields.Slug,
      SlugService.ClientOwner(UUID)
    );
    if (SlugErr) return Fail(SlugErr);
    // SlugErr falsy => Slug is the resolved string (tuple union isn't narrowed).
    const [SetErr] = await Client.SetSlug(Slug as string);
    if (SetErr) return Fail(SetErr);
  }
  if (Object.prototype.hasOwnProperty.call(Fields, 'RunOnLaunchScriptID')) {
    const [SetErr] = await Client.SetRunOnLaunchScriptID(
      Fields.RunOnLaunchScriptID as string | null
    );
    if (SetErr) return Fail(SetErr);
  }
  if (Object.prototype.hasOwnProperty.call(Fields, 'RunOnLaunchDelaySeconds')) {
    const [SetErr] = await Client.SetRunOnLaunchDelaySeconds(
      Fields.RunOnLaunchDelaySeconds as number | null
    );
    if (SetErr) return Fail(SetErr);
  }
  if (Object.prototype.hasOwnProperty.call(Fields, 'OfflineGraceSeconds')) {
    const [SetErr] = await Client.SetOfflineGraceSeconds(
      Fields.OfflineGraceSeconds as number | null
    );
    if (SetErr) return Fail(SetErr);
  }
  // Variable overrides live in their own table rather than on the client row, so
  // they are delegated instead of set through a Client setter; the Client entity
  // stays plain data describing the machine, not a carrier for show config.
  if (Object.prototype.hasOwnProperty.call(Fields, 'Variables')) {
    const [SetErr] = await VariableManager.SetClientValues(
      UUID,
      Fields.Variables as Record<string, unknown> | null
    );
    if (SetErr) return Fail(SetErr);
  }
  return Ok(Client);
}

// Adopt a client by creating a durable DB row and adding to the cache
Manager.Create = async (UUID: string) => {
  // Verify if the client already exists
  const [Err, ExistingClient] = await ClientsRepo.GetByUUID(UUID);
  if (Err) return Fail('Failed to fetch existing client');
  if (ExistingClient) return Fail('Client already exists');
  // Insert new client into the database
  const [InsertErr, _Res] = await ClientsRepo.Insert(UUID, Date.now());
  if (InsertErr) return Fail('Failed to insert new client');
  // A fresh adoption is the operator's say-so: whatever key an earlier client
  // with this UUID proved itself with no longer counts.
  SecureTransport.ForgetClientKey(UUID);
  const Created = applyCriticalState(
    new Client({
      UUID: UUID,
      Hostname: null,
      OperatingSystem: null,
      Version: 'X.X.X',
      IP: null,
      Timestamp: Date.now(),
    })
  );
  // Every client must have a non-null slug. A freshly adopted client has no
  // hostname/nickname yet, so seed from a generic base; the operator can rename
  // the slug later and it will never auto-change on its own.
  const NewSlug = await SlugService.GenerateUniqueClientSlug(
    Created.Hostname || Created.Nickname || 'client',
    SlugService.ClientOwner(UUID)
  );
  await Created.SetSlug(NewSlug);
  if (addClientToCache(Created)) {
    BroadcastManager.emit('ClientListChanged');
  }
  // The row has no hostname until the client reports in; the pending tile it
  // was adopted from already knows it.
  await AuditStep(() => {
    const Hostname = PendingHostname(UUID);
    RecordEdit({
      ...ClientAuditBase(Created),
      EntityName: Hostname || ClientDisplayName(Created),
      Summary: Line('Adopted ', Entity(Hostname || ClientDisplayName(Created))),
      Severity: 'success',
    });
  });
  return Ok(true);
};

// Operating system every reserved slot starts as. Matches the canonical value
// the first-party client reports, so platform-gated scripts resolve the same
// way they will once real hardware fills the slot.
const UNASSIGNED_DEFAULT_OS = 'Windows';

// Create one or more reserved slots: client rows with no hardware behind them,
// standing in for machines that have not arrived yet. Their UUIDs are random
// (nothing will ever connect with them) and every descriptive field is filler;
// the operator later points a real device at the slot via ReplaceClient, which
// clears the Unassigned flag and turns it into an ordinary client.
Manager.CreateUnassigned = async (Name: string, Count: number) => {
  if (!Name) return Fail('A name is required');
  if (!Number.isInteger(Count) || Count < 1) return Fail('Count must be a positive integer');

  const Created: Client[] = [];
  for (let Index = 0; Index < Count; Index++) {
    // A single slot keeps the bare name; a batch is numbered so the operator can
    // tell the slots apart before they are renamed.
    const Nickname = Count === 1 ? Name : `${Name} ${Index + 1}`;
    const UUID = UUIDManager.Generate();
    const Timestamp = Date.now();

    const [InsertErr] = await ClientsRepo.InsertUnassigned(
      UUID,
      Nickname,
      UNASSIGNED_DEFAULT_OS,
      Timestamp
    );
    if (InsertErr) {
      Logger.error('Failed to insert unassigned client', InsertErr);
      // Slots already inserted stay; they are independently valid, and the
      // caller is told how many landed rather than losing the whole batch.
      break;
    }

    const Slot = applyCriticalState(
      new Client({
        UUID,
        Nickname,
        Hostname: Nickname,
        OperatingSystem: UNASSIGNED_DEFAULT_OS,
        Version: 'X.X.X',
        IP: null,
        Unassigned: true,
        Timestamp,
      })
    );
    const SlotSlug = await SlugService.GenerateUniqueClientSlug(
      Nickname,
      SlugService.ClientOwner(UUID)
    );
    await Slot.SetSlug(SlotSlug);
    if (addClientToCache(Slot)) Created.push(Slot);
  }

  if (!Created.length) return Fail('Failed to create unassigned clients');
  BroadcastManager.emit('ClientListChanged');
  Logger.success(`Created ${Created.length} unassigned client(s)`);
  await AuditStep(() => {
    for (const Slot of Created) {
      RecordEdit({
        ...ClientAuditBase(Slot),
        Summary: Line('Created unassigned client ', Entity(ClientDisplayName(Slot))),
      });
    }
  });
  return Ok(Created);
};

// Unadopt or purge a client; remove from DB and cache
Manager.Delete = async (UUID: string) => {
  // Named before it goes, for the audit log.
  const Name = await AuditBefore(async () => {
    const Cached = ClientIndex.get(UUID);
    if (Cached) return ClientDisplayName(Cached);
    const [, Row] = await ClientsRepo.GetByUUID(UUID);
    return Row ? ClientDisplayName(Row) : null;
  });
  // One transaction across all five tables so a mid-sequence failure can never
  // leave the client row and its critical rows half-deleted.
  const [Err] = await ClientsRepo.DeleteClientCascade(UUID);
  if (Err) return Fail('Failed to delete client');
  // Remove from in-memory list
  removeClientFromCache(UUID);
  CancelPendingTimeout(UUID);
  SecureTransport.ForgetClientKey(UUID);
  for (const Index of CLIENT_SIDE_INDEXES) Index.clearForClient(UUID);
  Logger.success(`Client ${UUID} deleted successfully`);
  if (Name) {
    await AuditStep(() =>
      RecordEdit({
        EntityType: 'client',
        EntityID: UUID,
        EntityName: Name,
        Summary: Line('Deleted ', Entity(Name)),
        Severity: 'warning',
      })
    );
  }
  return Ok(true);
};

Manager.ReplaceClient = ManagerCache.ReplaceClient;
Manager.Exists = ManagerCache.Exists;
Manager.Get = ManagerCache.Get;
Manager.GetBySlug = ManagerCache.GetBySlug;
Manager.BackfillSlugs = ManagerCache.BackfillSlugs;
Manager.Initialized = false;
Manager.Init = ManagerCache.Init;
Manager.GetAll = ManagerCache.GetAll;

Manager.GetClientsInGroup = async (GroupID: unknown) => {
  return CachedClients().filter((c) => c.GroupID === GroupID);
};

// Move all clients from a specific group into the default no-group bucket (null).
Manager.MoveGroupToNoGroup = async (GroupID: unknown) => {
  if (!Manager.Initialized) await Manager.Init();
  const TargetGroupID = Number(GroupID);
  if (!Number.isFinite(TargetGroupID)) return Fail('Invalid GroupID');

  const [Err] = await ClientsRepo.MoveGroupToNoGroup(TargetGroupID);
  if (Err) return Fail('Failed to move clients to no group');

  let Changed = 0;
  for (const Client of CachedClients()) {
    if (Client.GroupID == null) continue;
    if (Number(Client.GroupID) !== TargetGroupID) continue;
    Client.GroupID = null;
    Changed += 1;
  }

  if (Changed > 0) BroadcastManager.emit('ClientListChanged');
  return Ok(Changed);
};

// Ensure all clients reference an existing group; unknown groups are reassigned to null.
Manager.ReconcileOrphanedGroups = async (ValidGroupIDs: unknown) => {
  if (!Manager.Initialized) await Manager.Init();
  const Valid = new Set(
    (Array.isArray(ValidGroupIDs) ? ValidGroupIDs : [])
      .map((ID: unknown) => Number(ID))
      .filter((ID: number) => Number.isFinite(ID))
  );

  let Changed = 0;
  for (const Client of CachedClients()) {
    if (Client.GroupID == null) continue;
    const ClientGroupID = Number(Client.GroupID);
    if (Valid.has(ClientGroupID)) continue;
    await Client.SetGroupID(null, { Silent: true });
    Changed += 1;
  }
  if (Changed > 0) BroadcastManager.emit('ClientListChanged');

  return Ok(Changed);
};

// Run a reorder's writes as one transaction: one commit (and one WAL fsync)
// for the whole drag, instead of one or two per client in the group. The
// per-client setters are unchanged and still emit ClientUpdated for each client
// (SDK consumers see those); their writes, issued inside the transaction's
// context, join it. If a transaction cannot be opened at all, the writes run
// on their own as they always did.
async function InOneCommit(Apply: () => Promise<void>): Promise<void> {
  let Applied = false;
  const [Err] = await DB.WithTransaction(async () => {
    Applied = true;
    await Apply();
  });
  if (!Err) return;
  Logger.error('Failed to commit the group order as one transaction:', Err);
  if (!Applied) await Apply();
}

// Persist a specific order of clients in a group and optionally move clients into that group
// orderedUUIDs: string[] in the desired order. Any client not in orderedUUIDs will retain existing weight.
Manager.SetGroupOrder = async (GroupID: unknown, orderedUUIDs: readonly string[]) => {
  if (!IsArray(orderedUUIDs)) return Fail('Invalid orderedUUIDs');
  // normalize GroupID null
  const TargetGroupID = (GroupID === undefined ? null : GroupID) as number | string | null;
  const Moved: Client[] = [];
  await InOneCommit(async () => {
    let weight = 10;
    for (const uuid of orderedUUIDs) {
      const [err, client] = await Manager.Get(uuid);
      if (err) continue;
      if (!client) continue;
      // move to target group if needed
      if (client.GroupID !== TargetGroupID) {
        const [MoveErr] = await client.SetGroupID(TargetGroupID, { Silent: true });
        if (!MoveErr) Moved.push(client);
      }
      await client.SetWeight(weight);
      weight += 10;
    }
  });
  // Emit a single list changed after batch
  BroadcastManager.emit('ClientListChanged');
  await RecordGroupMoves(Moved, TargetGroupID);
  return Ok(true);
};

// Like SetGroupOrder but accepts an explicit weight per UUID. Used when ordering
// is shared across multiple entity types (e.g. clients + monitoring targets).
Manager.SetGroupOrderWithWeights = async (
  GroupID: unknown,
  orderedUUIDs: readonly string[],
  weights: readonly number[]
) => {
  if (!IsArray(orderedUUIDs) || !IsArray(weights)) return Fail('Invalid input');
  if (orderedUUIDs.length !== weights.length) return Fail('Length mismatch');
  const TargetGroupID = (GroupID === undefined ? null : GroupID) as number | string | null;
  const Moved: Client[] = [];
  await InOneCommit(async () => {
    for (let i = 0; i < orderedUUIDs.length; i++) {
      // i < length, so in bounds.
      const uuid = orderedUUIDs[i]!;
      const w = Number(weights[i]) || 0;
      const [err, client] = await Manager.Get(uuid);
      if (err || !client) continue;
      if (client.GroupID !== TargetGroupID) {
        const [MoveErr] = await client.SetGroupID(TargetGroupID, { Silent: true });
        if (!MoveErr) Moved.push(client);
      }
      await client.SetWeight(w);
    }
  });
  BroadcastManager.emit('ClientListChanged');
  await RecordGroupMoves(Moved, TargetGroupID);
  return Ok(true);
};

// A drag between groups. Reordering within a group is not an edit worth a line.
async function RecordGroupMoves(Moved: Client[], GroupID: unknown): Promise<void> {
  if (!Moved.length) return;
  await AuditStep(async () => {
    const Title = await GroupTitle(GroupID);
    for (const Moving of Moved) {
      RecordEdit({ ...ClientAuditBase(Moving), Summary: Line('Moved to ', Value(Title)) });
    }
  });
}

Manager.ClearCache = ManagerCache.ClearCache;

export { Manager };
