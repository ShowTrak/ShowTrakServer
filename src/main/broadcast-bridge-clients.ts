// Broadcast bridge: the real-client fan-out. What the renderers are sent of a
// client, the desktop window's per-field patch baselines and the full-list
// push, the USB / application / audio / health alert fan-out, and
// ClientUpdated with its auto-deployment when a client comes online. Wired by
// RegisterBroadcastBridge in ./broadcast-bridge.

import type { USBDevice, ClientPatch } from '@showtrak/protocol';
import { CreateLogger } from '../Modules/Logger';
import { ONLINE_DEPLOY_COOLDOWN_MS } from '../Modules/Config/constants';
import { Manager as ClientManager } from '../Modules/ClientManager';
import { normalizeUSBNameKey } from '../Modules/ClientManager/normalizers';
import { Manager as GroupManager } from '../Modules/GroupManager';
import { recordClientVitalsSample, syncClientVitalsHistory } from './client-vitals-history';
import { Manager as AlertsManager } from '../Modules/AlertsManager';
import { PushToRenderers } from './renderer-bus';
import {
  DiffIntoBaseline,
  FlushClientPushes,
  QueueClientPush,
} from '../Modules/Server/client-push';
import type { ClientPushBatch, PushClient } from '../Modules/Server/client-push';
import { hasMainWindow } from './app-window';
import { TriggerScriptDeployment } from './deployment';
import {
  recordClientSystemCheckHistorySamples,
  syncClientSystemCheckHistoryStore,
  recordClientStorageHistorySamples,
  syncClientStorageHistoryStore,
  recordClientServiceHistorySamples,
  syncClientServiceHistoryStore,
  recordClientHistorySample,
  syncClientHistoryStore,
} from './monitoring-history';

const Logger = CreateLogger('Main');

// Per-UUID online-transition tracking, used to fire an auto-deployment exactly
// once when a client comes online (rate-limited by ONLINE_DEPLOY_COOLDOWN_MS).
const LastOnlineStateByUUID = new Map<string, boolean>();
const LastOnlineDeployAtByUUID = new Map<string, number>();

// Loose payload shapes for the domain events fanned out below. Broadcast events
// are delivered via EventEmitter (untyped at emit), so these describe only what
// the bridge itself reads or forwards to typed managers. `UUID` is required as a
// string where the handler feeds it to UUID-keyed ClientManager methods.
interface BroadcastClient {
  UUID: string;
  Online?: boolean;
  Degraded?: boolean;
  [key: string]: unknown;
}
interface BroadcastApplication {
  Name?: unknown;
}

// Client fields that exist only for the main process's own bookkeeping: the raw
// last reports the views are derived from, and change-detection signatures. No
// renderer reads them, yet structured-cloning them on every heartbeat (the
// running-application report alone holds up to 4096 entries) dominated the IPC
// cost of a large rig.
const RENDERER_INTERNAL_CLIENT_FIELDS = new Set([
  'ConnectedUSBDeviceList',
  'ConnectedDisplayList',
  'ObservedAudio',
  'ObservedStorage',
  'ObservedRunningApplications',
  'RunningApplicationsSignature',
  'ObservedRunningApplicationsSignature',
  // Advances with every heartbeat and is read by nothing in the renderer (the
  // tile and history show BootTime), so it would put a field in every patch.
  'UptimeSeconds',
]);

// Shallow copy of a client without its internal fields. Copies the same own
// enumerable properties structured clone would have sent, so the renderer sees
// an unchanged shape minus fields it never read. Anything that is not a plain
// client object is passed through untouched.
function ToRendererClient<T>(Client: T): T {
  if (!Client || typeof Client !== 'object') return Client;
  const Out: Record<string, unknown> = {};
  for (const Key of Object.keys(Client)) {
    if (RENDERER_INTERNAL_CLIENT_FIELDS.has(Key)) continue;
    Out[Key] = (Client as Record<string, unknown>)[Key];
  }
  return Out as T;
}

function ToRendererClientList<T>(Clients: T[] | null | undefined): T[] {
  return Array.isArray(Clients) ? Clients.map(ToRendererClient) : [];
}

// --- Desktop client patches ---------------------------------------------------
//
// What the desktop window last received for each client, field by field: the
// renderer-visible projection of the full list, then every patch applied on
// top. A flush of the client push pipeline (Modules/Server/client-push) diffs
// each changed client against this and sends the window only the fields that
// moved, all clients in one IPC message.
const DesktopBaselines = new Map<string, Record<string, unknown>>();

function PushClientPatchesToDesktop(Batch: ClientPushBatch): void {
  if (!hasMainWindow()) {
    // Nothing to keep in step with; the next window starts from a full list.
    DesktopBaselines.clear();
    return;
  }
  const Patches: ClientPatch[] = [];
  for (const Client of Batch.Clients) {
    let Baseline = DesktopBaselines.get(Client.UUID);
    if (!Baseline) {
      Baseline = {};
      DesktopBaselines.set(Client.UUID, Baseline);
    }
    const Patch = DiffIntoBaseline(Client.UUID, Baseline, Client, RENDERER_INTERNAL_CLIENT_FIELDS);
    if (Patch) Patches.push(Patch);
  }
  if (Patches.length) PushToRenderers('ClientPatches', Patches);
}

// Push a full client list to every surface. Anything still queued is flushed
// first, so no older patch can land on top of it, and the desktop baselines
// restart from exactly what the window was sent.
function PushFullClientList<T extends { UUID: string }>(
  Clients: readonly T[],
  Groups: unknown
): void {
  FlushClientPushes();
  const List = ToRendererClientList(Clients as T[]);
  DesktopBaselines.clear();
  for (const Entry of List) {
    if (Entry && typeof Entry.UUID === 'string') {
      // A copy: later patches update the baseline in place, and the pushed
      // entry belongs to the push.
      DesktopBaselines.set(Entry.UUID, { ...Entry } as Record<string, unknown>);
    }
  }
  PushToRenderers('SetFullClientList', List, Groups);
}

// A device counts as critical for alerting if it's guarded by serial number, or
// (for serial-less devices) if its name is guarded (name + quantity path).
async function ResolveUSBDeviceCritical(
  UUID: string,
  Device: USBDevice
): Promise<[unknown, boolean]> {
  const [serialErr, isSerialCritical] = await ClientManager.IsUSBDeviceCritical(
    UUID,
    Device && Device.SerialNumber
  );
  if (serialErr) return [serialErr, false];
  if (isSerialCritical) return [null, true];
  const Serial = Device && Device.SerialNumber;
  const HasSerial = typeof Serial === 'string' && Serial.trim().length > 0;
  if (HasSerial) return [null, false];
  const NameKey = normalizeUSBNameKey(
    Device && Device.ManufacturerName,
    Device && Device.ProductName
  );
  const [nameErr, isNameCritical] = await ClientManager.IsUSBNameCritical(UUID, NameKey);
  if (nameErr) return [nameErr, false];
  return [null, !!isNameCritical];
}

async function USBDeviceAdded(Client: BroadcastClient, Device: USBDevice): Promise<void> {
  if (!hasMainWindow()) return;
  Logger.log(
    `USB Device Added to ${Client.UUID} (${Device.ManufacturerName} ${Device.ProductName})`
  );
  // The SDK forwards this client object as-is, so it goes out whole: these
  // are rare, and the /sdk payload must not change under existing consumers.
  PushToRenderers('USBDeviceAdded', Client, Device);
  AlertsManager.HandleUSBDeviceConnected(Client, Device).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleUSBDeviceConnected failed', Err)
  );
  const [criticalErr, isCritical] = await ResolveUSBDeviceCritical(Client.UUID, Device);
  if (criticalErr) {
    Logger.error('ClientManager.IsUSBDeviceCritical failed', criticalErr);
  } else if (isCritical) {
    AlertsManager.HandleCriticalUSBDeviceConnected(Client, Device).catch((Err: unknown) =>
      Logger.error('AlertsManager.HandleCriticalUSBDeviceConnected failed', Err)
    );
  } else {
    AlertsManager.HandleNonCriticalUSBDeviceConnected(Client, Device).catch((Err: unknown) =>
      Logger.error('AlertsManager.HandleNonCriticalUSBDeviceConnected failed', Err)
    );
  }
  return;
}

async function USBDeviceRemoved(Client: BroadcastClient, Device: USBDevice): Promise<void> {
  if (!hasMainWindow()) return;
  Logger.log(
    `USB Device Removed from ${Client.UUID} (${Device.ManufacturerName} ${Device.ProductName})`
  );
  // The SDK forwards this client object as-is, so it goes out whole: these
  // are rare, and the /sdk payload must not change under existing consumers.
  PushToRenderers('USBDeviceRemoved', Client, Device);
  AlertsManager.HandleUSBDeviceDisconnected(Client, Device).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleUSBDeviceDisconnected failed', Err)
  );
  const [criticalErr, isCritical] = await ResolveUSBDeviceCritical(Client.UUID, Device);
  if (criticalErr) {
    Logger.error('ClientManager.IsUSBDeviceCritical failed', criticalErr);
  } else if (isCritical) {
    AlertsManager.HandleCriticalUSBDeviceDisconnected(Client, Device).catch((Err: unknown) =>
      Logger.error('AlertsManager.HandleCriticalUSBDeviceDisconnected failed', Err)
    );
  } else {
    AlertsManager.HandleNonCriticalUSBDeviceDisconnected(Client, Device).catch((Err: unknown) =>
      Logger.error('AlertsManager.HandleNonCriticalUSBDeviceDisconnected failed', Err)
    );
  }
  return;
}

async function ApplicationStarted(
  Client: BroadcastClient,
  Application: BroadcastApplication
): Promise<void> {
  if (!hasMainWindow()) return;
  AlertsManager.HandleApplicationStarted(Client, Application).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleApplicationStarted failed', Err)
  );
  const [criticalErr, isCritical] = await ClientManager.IsApplicationCritical(
    Client.UUID,
    Application && Application.Name
  );
  if (criticalErr) {
    Logger.error('ClientManager.IsApplicationCritical failed', criticalErr);
  } else if (isCritical) {
    AlertsManager.HandleCriticalApplicationStarted(Client, Application).catch((Err: unknown) =>
      Logger.error('AlertsManager.HandleCriticalApplicationStarted failed', Err)
    );
  } else {
    AlertsManager.HandleNonCriticalApplicationStarted(Client, Application).catch((Err: unknown) =>
      Logger.error('AlertsManager.HandleNonCriticalApplicationStarted failed', Err)
    );
  }
}

async function ApplicationStopped(
  Client: BroadcastClient,
  Application: BroadcastApplication
): Promise<void> {
  if (!hasMainWindow()) return;
  AlertsManager.HandleApplicationStopped(Client, Application).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleApplicationStopped failed', Err)
  );
  const [criticalErr, isCritical] = await ClientManager.IsApplicationCritical(
    Client.UUID,
    Application && Application.Name
  );
  if (criticalErr) {
    Logger.error('ClientManager.IsApplicationCritical failed', criticalErr);
  } else if (isCritical) {
    AlertsManager.HandleCriticalApplicationStopped(Client, Application).catch((Err: unknown) =>
      Logger.error('AlertsManager.HandleCriticalApplicationStopped failed', Err)
    );
  } else {
    AlertsManager.HandleNonCriticalApplicationStopped(Client, Application).catch((Err: unknown) =>
      Logger.error('AlertsManager.HandleNonCriticalApplicationStopped failed', Err)
    );
  }
}

// An audio transition derived by the Client entity (connect, disconnect, mute,
// format change, new default). Critical-ness travels with the change, resolved
// by the entity that owns the baselines, so no second lookup races it here.
async function AudioDeviceChanged(Client: BroadcastClient, Change: unknown): Promise<void> {
  if (!hasMainWindow()) return;
  AlertsManager.HandleAudioDeviceChange(Client, Change).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleAudioDeviceChange failed', Err)
  );
}

// A health event derived by the Client entity: thresholds, reboots, sleep,
// hung or unfocused applications, display/network/USB/audio transitions (see
// ClientManager/health). Deliberately NOT gated on the main window: these are
// alerts, and a server running with its window closed must still raise them.
async function ClientHealthEvent(Client: BroadcastClient, Event: unknown): Promise<void> {
  AlertsManager.HandleClientHealthEvent(Client, Event).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleClientHealthEvent failed', Err)
  );
}

async function ClientUpdated(Client: BroadcastClient): Promise<void> {
  // Batched: the window, the Web UI and the SDK hear about it with the next
  // flush (see Modules/Server/client-push), once however often it changed.
  if (hasMainWindow()) QueueClientPush(Client as unknown as PushClient);

  recordClientHistorySample(Client);
  recordClientVitalsSample(Client);
  recordClientSystemCheckHistorySamples(Client);
  recordClientStorageHistorySamples(Client);
  recordClientServiceHistorySamples(Client);

  const UUID = Client && Client.UUID ? Client.UUID : null;
  // An outdated client gets no scripts until it is updated, so that is when it
  // comes online as far as they are concerned.
  const IsOnline = !!(Client && Client.Online && !Client.Outdated);
  if (UUID) {
    const WasOnline = LastOnlineStateByUUID.get(UUID);
    LastOnlineStateByUUID.set(UUID, IsOnline);
    if (IsOnline && WasOnline !== true) {
      const Now = Date.now();
      const LastDeployAt = LastOnlineDeployAtByUUID.get(UUID) || 0;
      if (Now - LastDeployAt >= ONLINE_DEPLOY_COOLDOWN_MS) {
        LastOnlineDeployAtByUUID.set(UUID, Now);
        TriggerScriptDeployment([UUID], 'client-online').catch((Err) =>
          Logger.error('Auto deployment on online transition failed', Err)
        );
      }
    }
  }

  AlertsManager.HandleClientUpdated(Client).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleClientUpdated failed', Err)
  );
}

// Clients + Groups form the primary topology data model used by the UI.
async function UpdateFullClientList(): Promise<void> {
  if (!hasMainWindow()) return;
  const [ClientsErr, Clients] = await ClientManager.GetAll();
  if (ClientsErr) return Logger.error('Failed to fetch full client list:', ClientsErr);
  const [GroupsErr, Groups] = await GroupManager.GetAll();
  if (GroupsErr) return Logger.error('Failed to fetch client groups:', GroupsErr);
  syncClientHistoryStore(Clients || []);
  syncClientVitalsHistory(Clients || []);
  syncClientSystemCheckHistoryStore(Clients || []);
  syncClientStorageHistoryStore(Clients || []);
  syncClientServiceHistoryStore(Clients || []);
  PushFullClientList(Clients || [], Groups);
}

// Run `Fn` for a burst of triggers at most twice: once now, and once more after
// it if anything asked while it ran. The follow-up reads the state as it is when
// it starts, so the last change is always reflected; the triggers in between
// would only have re-sent the same list.
function Coalesce(Fn: () => Promise<void>): () => Promise<void> {
  let Running: Promise<void> | null = null;
  let Again = false;
  return () => {
    if (Running) {
      Again = true;
      return Running;
    }
    Running = (async () => {
      try {
        do {
          Again = false;
          try {
            await Fn();
          } catch (Err) {
            // A failed run must not drop the update queued behind it.
            Logger.error('Coalesced update failed', Err);
          }
        } while (Again);
      } finally {
        Running = null;
      }
    })();
    return Running;
  };
}

// The full list goes to every renderer surface, after a DB read and four
// history syncs; a burst of list changes (a multi-client drag, an identify
// toggle, a group delete) needs only the last.
const CoalescedUpdateFullClientList = Coalesce(UpdateFullClientList);

export {
  Coalesce,
  ToRendererClientList,
  PushClientPatchesToDesktop,
  PushFullClientList,
  USBDeviceAdded,
  USBDeviceRemoved,
  ApplicationStarted,
  ApplicationStopped,
  AudioDeviceChanged,
  ClientHealthEvent,
  ClientUpdated,
  UpdateFullClientList,
  CoalescedUpdateFullClientList,
};
