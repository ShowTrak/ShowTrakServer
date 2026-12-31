// Broadcast → renderer bridge for the main process.
//
// The back-end managers emit domain events on the shared BroadcastManager
// ("ClientUpdated", "MonitoringTargetListChanged", etc.). This module subscribes to
// every one of them and fans the resulting state out to the renderer surfaces
// via the RendererBus (desktop window + authed Web UI sockets). It also owns the
// authoritative list-refresh functions (`Update*List`) that both the event
// subscribers and the initial-load hydration path call.
//
// Extracted verbatim from main.ts. The only structural change is the small
// `PASSTHROUGH` table for the pure-indirection push subscribers; every function
// body (including the `hasMainWindow()` guards that gate side effects such as
// alert handling and history recording) is preserved so behavior is unchanged.
//
// The real-client, monitoring and script fan-out live beside this file, in
// ./broadcast-bridge-clients, ./broadcast-bridge-monitoring and
// ./broadcast-bridge-scripts, each with its own state; RegisterBroadcastBridge
// below wires all of them, and every export is still made from here.

import { CreateLogger } from '../Modules/Logger';
import {
  ALERT_BASELINE_SETTLE_MS,
  ALERT_BASELINE_SWEEP_INTERVAL_MS,
  STATUS_HISTORY_SAMPLE_INTERVAL_MS,
} from '../Modules/Config/constants';
import { Manager as SettingsManager } from '../Modules/SettingsManager';
import { Manager as ClientManager } from '../Modules/ClientManager';
import { Manager as GroupManager } from '../Modules/GroupManager';
import { Manager as MonitoringTargetManager } from '../Modules/MonitoringTargetManager';
import { Manager as MonitoringActionFavourites } from '../Modules/MonitoringActionFavourites';
import { Manager as DummyClientManager } from '../Modules/DummyClientManager';
import { Manager as FreeKioskManager } from '../Modules/FreeKioskManager';
import { recordFreeKioskHistorySamples, syncFreeKioskHistoryStore } from './freekiosk-history';
import { Manager as AlertsManager } from '../Modules/AlertsManager';
import { Manager as TagManager } from '../Modules/TagManager';
import { Manager as VariableManager } from '../Modules/VariableManager';
import { Manager as FogManager } from '../Modules/FogManager';
import { Manager as AudioAssetManager } from '../Modules/AudioAssetManager';
import { Manager as AdoptionManager } from '../Modules/AdoptionManager';
import { Manager as ServerManager } from '../Modules/Server';
import { Manager as ModeManager } from '../Modules/ModeManager';
import { Manager as BroadcastManager } from '../Modules/Broadcast';
import { OSC } from '../Modules/OSC';
import { NextOpenShowID } from './open-show-id';
import { PushToRenderers } from './renderer-bus';
import { RegisterClientPushSink } from '../Modules/Server/client-push';
import { hasMainWindow } from './app-window';
import {
  recordDummyHistorySample,
  syncDummyHistoryStore,
  syncMonitoringHistoryStore,
  recordClientHistorySample,
} from './monitoring-history';
import {
  Coalesce,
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
} from './broadcast-bridge-clients';
import {
  UpdateMonitoringTargetList,
  UpdateMonitoringActionFavouriteList,
  MonitoringTargetUpdated,
} from './broadcast-bridge-monitoring';
import {
  UpdateScriptList,
  OnScriptsUpdated,
  OnScriptExecutionUpdated,
  ResetScriptExecutionPushes,
} from './broadcast-bridge-scripts';

const Logger = CreateLogger('Main');

// Loose payload shapes for the domain events fanned out below. Broadcast events
// are delivered via EventEmitter (untyped at emit), so these describe only what
// the bridge itself reads or forwards to typed managers.
interface BroadcastDummyClient {
  UUID?: string | null;
  Online?: boolean;
  Degraded?: boolean;
  [key: string]: unknown;
}
interface BroadcastFreeKioskTerminal {
  UUID?: string | null;
  Online?: boolean;
  Degraded?: boolean;
  Metrics?: unknown;
  Alarms?: unknown;
  [key: string]: unknown;
}

// Push the entire settings payload and group metadata to the renderer.
async function UpdateSettings(): Promise<void> {
  if (!hasMainWindow()) return;
  const Settings = await SettingsManager.GetAll();
  const SettingGroups = await SettingsManager.GetGroups();
  PushToRenderers('UpdateSettings', Settings, SettingGroups);
}

async function ReadoptDevice(UUID: string): Promise<void> {
  await ServerManager.SendMessageByGroup(UUID, 'Adopt');
}

function ForgetClientStates(UUIDs: string[]): void {
  for (const UUID of UUIDs || []) AlertsManager.ForgetClient(UUID);
}

// Full re-hydration: clear caches, re-fetch, and send authoritative lists.
async function ReinitializeSystem(): Promise<void> {
  if (!hasMainWindow()) {
    // Nothing to re-render, but the client cache must still be dropped: while
    // it is loaded, a UUID it does not hold is answered "not a client" without
    // asking the database, so a stale cache from the previous show would turn
    // this show's clients away. Cleared, misses fall back to the database.
    await ClientManager.ClearCache();
    return;
  }
  Logger.log('Reinitialising system...');
  // Before anything else: an editor or a selection still open from the last show
  // names its monitors by number, which are other monitors in this one.
  PushToRenderers('ShowOpened', NextOpenShowID());

  // Refresh manager caches that hold DB-backed state in memory.
  if (typeof SettingsManager.Reload === 'function') {
    await SettingsManager.Reload();
  }
  if (typeof AlertsManager.Reload === 'function') {
    await AlertsManager.Reload();
  }
  if (typeof MonitoringTargetManager.Reload === 'function') {
    await MonitoringTargetManager.Reload();
  }
  // Check ids start again at 1 in every show file, so the old show's timelines
  // would otherwise be drawn for the new show's checks.
  syncMonitoringHistoryStore([]);
  if (typeof MonitoringActionFavourites.Reload === 'function') {
    await MonitoringActionFavourites.Reload();
  }

  if (typeof FreeKioskManager.Reload === 'function') {
    await FreeKioskManager.Reload();
  }
  if (typeof DummyClientManager.Reload === 'function') {
    await DummyClientManager.Reload();
  }
  // The resolved-variable cache is keyed by client UUID, and the same rig keeps
  // its UUIDs across shows, so without this every client would go on resolving
  // the previous show's values until some unrelated edit happened to clear it.
  VariableManager.Reset();

  // Forget the previous show's clients before the group check below, which would
  // otherwise look for their groups in the new show and write "no group" into it
  // for every client that is in both.
  await ClientManager.ClearCache();
  if (typeof GroupManager.ReconcileOrphanedGroups === 'function') {
    const [OrphanErr] = await GroupManager.ReconcileOrphanedGroups();
    if (OrphanErr) Logger.error('Failed to reconcile orphaned group assignments:', OrphanErr);
  }

  // A show saved before slugs existed has none until they are filled in, and
  // its clients could not be addressed until the next start.
  for (const Owner of [
    ClientManager,
    MonitoringTargetManager,
    FreeKioskManager,
    GroupManager,
    TagManager,
  ]) {
    if (typeof Owner.BackfillSlugs !== 'function') continue;
    try {
      await Owner.BackfillSlugs();
    } catch (Err: unknown) {
      Logger.error('Failed to back-fill slugs:', Err);
    }
  }

  await AdoptionManager.ClearAllDevicesPendingAdoption();
  const [ClientsErr, Clients] = await ClientManager.GetAll();
  if (ClientsErr) return Logger.error('Failed to fetch full client list:', ClientsErr);
  const [GroupsErr, Groups] = await GroupManager.GetAll();
  if (GroupsErr) return Logger.error('Failed to fetch client groups:', GroupsErr);
  // The new entries read as offline until their next heartbeat, which is not news.
  // Forgotten when the list was loaded (see ClientListLoaded below), and again now
  // that the connected ones have been announced once.
  ForgetClientStates((Clients || []).map((Client) => Client.UUID));

  await UpdateSettings();
  await UpdateMonitoringTargetList();
  await UpdateDummyClientList();
  await UpdateFreeKioskTerminalList();
  await UpdateAlertRuleList();
  await UpdateTagList();
  await UpdateVariableList();

  PushFullClientList(Clients || [], Groups);

  // Re-send every connected client its variables for the new show, including
  // the removal of any the old show exported to the Windows user environment.
  BroadcastManager.emit('ClientVariablesChanged', null);
}

// OSC routes are read-only here; clone to avoid accidental mutation downstream.
async function UpdateOSCList(): Promise<void> {
  if (!hasMainWindow()) return;
  const Routes = OSC.GetRoutes();
  PushToRenderers('SetOSCList', JSON.parse(JSON.stringify(Routes)));
}

// Dummy client fan-out
async function UpdateDummyClientList(): Promise<void> {
  if (!hasMainWindow()) return;
  const [Err, List] = await DummyClientManager.GetAll();
  if (Err) return Logger.error('Failed to fetch dummy clients:', Err);
  const SafeList = List || [];
  syncDummyHistoryStore(SafeList);
  PushToRenderers('SetFullDummyClientList', SafeList);
}

async function DummyClientUpdated(Dummy: BroadcastDummyClient): Promise<void> {
  recordDummyHistorySample(Dummy);
  if (hasMainWindow()) {
    PushToRenderers('DummyClientUpdated', Dummy);
  }
  // Dummy clients fire the same online/degraded/offline alert triggers as real
  // clients. Their snapshot is shaped client-like, so reuse the client handler.
  AlertsManager.HandleClientUpdated(Dummy).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleClientUpdated (dummy) failed', Err)
  );
}

// FreeKiosk terminal fan-out
async function UpdateFreeKioskTerminalList(): Promise<void> {
  if (!hasMainWindow()) return;
  const [Err, List] = await FreeKioskManager.GetAll();
  if (Err) return Logger.error('Failed to fetch FreeKiosk terminals:', Err);
  const SafeList = List || [];
  syncFreeKioskHistoryStore(SafeList);
  PushToRenderers('SetFullFreeKioskTerminalList', SafeList);
}

async function FreeKioskTerminalUpdated(Terminal: BroadcastFreeKioskTerminal): Promise<void> {
  recordFreeKioskHistorySamples(Terminal);
  if (hasMainWindow()) {
    PushToRenderers('FreeKioskTerminalUpdated', Terminal);
  }
  // A terminal snapshot is client-shaped (UUID, Nickname, Online, Degraded,
  // GroupID, IP, DegradedWarnings), exactly as a dummy client's is, so the
  // online/degraded/offline lifecycle reuses the client handler unchanged.
  AlertsManager.HandleClientUpdated(Terminal).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleClientUpdated (FreeKiosk) failed', Err)
  );
  AlertsManager.HandleFreeKioskTerminalUpdated(Terminal).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleFreeKioskTerminalUpdated failed', Err)
  );
}

// Pending adoption list is ephemeral; pull from manager and push to UI.
async function UpdateAdoptionList(): Promise<void> {
  if (!hasMainWindow()) return;
  const DevicesPendingAdoption = AdoptionManager.GetClientsPendingAdoption();
  PushToRenderers('SetDevicesPendingAdoption', DevicesPendingAdoption);
}

async function UpdateAlertRuleList(): Promise<void> {
  if (!hasMainWindow()) return;
  const [Err, Rules] = await AlertsManager.GetAll();
  if (Err) return Logger.error('Failed to fetch alert rules:', Err);
  PushToRenderers('SetFullAlertRuleList', Rules || []);
}

async function UpdateTagList(): Promise<void> {
  if (!hasMainWindow()) return;
  const Tags = await TagManager.GetAllViews();
  PushToRenderers('SetTagList', Tags || []);
}

async function UpdateVariableList(): Promise<void> {
  if (!hasMainWindow()) return;
  const Variables = await VariableManager.GetAllViews();
  PushToRenderers('SetVariableList', Variables || []);
}

async function UpdateFogTaskList(): Promise<void> {
  if (!hasMainWindow()) return;
  const [Err, Tasks] = await FogManager.GetTasks();
  if (Err) return Logger.error('Failed to fetch FOG tasks:', Err);
  PushToRenderers('SetFogTaskList', Tasks || []);
}

async function UpdateFogStatus(): Promise<void> {
  if (!hasMainWindow()) return;
  PushToRenderers('FogStatusUpdated', await FogManager.GetStatus());
}

// Thin wrapper to surface system notifications in the renderer.
async function Notify(Message: unknown, Type = 'info', Duration = 5000): Promise<void> {
  if (!hasMainWindow()) return;
  PushToRenderers('Notify', Message, Type, Duration);
}

// On show load/boot, verify every alert action that references a custom audio
// asset still resolves to a file on disk. Missing assets are surfaced as a
// renderer notification so the operator knows an alert sound was deleted; the
// alert UI separately renders a warning icon on the affected actions.
async function ValidateAlertAudioAssets(): Promise<void> {
  try {
    const [Err, Rules] = await AlertsManager.GetAll();
    if (Err || !Array.isArray(Rules)) return;

    const ReferencedIDs = [];
    for (const Rule of Rules) {
      const Actions = Array.isArray(Rule.Actions) ? Rule.Actions : [];
      for (const Action of Actions) {
        if (Action && Action.Type === 'play-custom-audio') {
          const AssetID = Action.Settings && Action.Settings.AssetID ? Action.Settings.AssetID : '';
          if (AssetID) ReferencedIDs.push(String(AssetID));
        }
      }
    }

    const Missing = AudioAssetManager.FindMissing(ReferencedIDs);
    if (!Missing.length) return;

    Logger.warn(`Missing custom audio assets referenced by alerts: ${Missing.join(', ')}`);
    const Count = Missing.length;
    Notify(
      `${Count} alert audio asset${Count === 1 ? ' is' : 's are'} missing and will fall back to a built-in sound.`,
      'error',
      10000
    );
  } catch (Err) {
    Logger.error('Failed to validate alert audio assets', Err);
  }
}

// UI-triggered audio feedback (short, non-blocking). Note: intentionally has no
// window guard; matches the original main.ts behavior.
async function PlaySound(SoundName: unknown): Promise<void> {
  PushToRenderers('PlaySound', SoundName);
}

// Batch an OSC-triggered action and let the renderer decide the UX.
async function HandleOSCBulkAction(
  Type: unknown,
  Targets: unknown,
  Args: unknown = null
): Promise<void> {
  if (!hasMainWindow()) return;
  PushToRenderers('OSCBulkAction', Type, Targets, Args);
}

// --- Start-up fault sweep ----------------------------------------------------
//
// AlertsManager holds any fault that was already true the first time it saw an
// entity, because at server start that is a rig coming up rather than an outage
// happening. This sweep is what eventually announces the ones that were real:
// it runs on a slow timer and asks the manager to raise anything still faulty
// after ALERT_BASELINE_SETTLE_MS, handing it the client list so machines that
// never connected at all (which produce no events to hold) are included.
let AlertBaselineSweepTimer: ReturnType<typeof setInterval> | null = null;

async function SweepSettledAlertBaseline(): Promise<void> {
  try {
    const [ClientsErr, Clients] = await ClientManager.GetAll();
    if (ClientsErr) Logger.error('Failed to fetch clients for alert baseline sweep:', ClientsErr);
    // Projected rather than passed whole: the alert context is serialized into
    // history and posted by webhook actions, so it carries plain data only.
    const Snapshot = (ClientsErr ? [] : Clients || []).map((Client) => ({
      UUID: Client.UUID,
      Nickname: Client.Nickname,
      Hostname: Client.Hostname,
      GroupID: Client.GroupID,
      IP: Client.IP,
      Online: Client.Online,
      Unassigned: Client.Unassigned,
    }));
    const Raised = await AlertsManager.FlushSettledBaselineFaults(
      ALERT_BASELINE_SETTLE_MS,
      Snapshot
    );
    if (Raised > 0) {
      Logger.log(`Raised ${Raised} alert(s) for faults present since start-up`);
    }
  } catch (Err) {
    Logger.error('Alert baseline sweep failed', Err);
  }
}

function StartAlertBaselineSweep(): void {
  if (AlertBaselineSweepTimer) return;
  AlertBaselineSweepTimer = setInterval(() => {
    void SweepSettledAlertBaseline();
  }, ALERT_BASELINE_SWEEP_INTERVAL_MS);
  if (typeof AlertBaselineSweepTimer.unref === 'function') AlertBaselineSweepTimer.unref();
}

// Status history is recorded when an update arrives, which a connected client
// sends every second but an offline one never does, so a client that stayed
// down showed a single red block at the disconnect and grey for the rest of
// its outage. This writes every client's and dummy client's current status on
// a steady cadence so the timeline (list view and the Status tab) keeps
// drawing the state the tile shows. Both lists are in memory; no DB read.
let StatusHistorySampleTimer: ReturnType<typeof setInterval> | null = null;

async function SampleStatusHistory(): Promise<void> {
  try {
    const [ClientsErr, Clients] = await ClientManager.GetAll();
    if (ClientsErr) Logger.error('Failed to fetch clients for status history:', ClientsErr);
    for (const Client of ClientsErr ? [] : Clients || []) recordClientHistorySample(Client);

    const [DummiesErr, Dummies] = await DummyClientManager.GetAll();
    if (DummiesErr) Logger.error('Failed to fetch dummy clients for status history:', DummiesErr);
    for (const Dummy of DummiesErr ? [] : Dummies || []) recordDummyHistorySample(Dummy);
  } catch (Err) {
    Logger.error('Status history sample failed', Err);
  }
}

function StartStatusHistorySampler(): void {
  if (StatusHistorySampleTimer) return;
  StatusHistorySampleTimer = setInterval(() => {
    void SampleStatusHistory();
  }, STATUS_HISTORY_SAMPLE_INTERVAL_MS);
  if (typeof StatusHistorySampleTimer.unref === 'function') StatusHistorySampleTimer.unref();
}

// Pure-indirection push subscribers: guard against window teardown, then forward
// the emitted payload verbatim to the renderers. `[event, channel]` pairs.
const PASSTHROUGH: Array<[string, string]> = [
  ['AlertTriggered', 'AlertTriggered'],
  ['CreateShowTrakAlert', 'CreateShowTrakAlert'],
  ['PlayCustomAudio', 'PlayCustomAudio'],
  ['DebugTrafficEntry', 'DebugTrafficEntry'],
  // Global alert-actions toggle state, consumed by the SDK control API sink.
  ['AlertActionsUpdated', 'AlertActionsUpdated'],
  // Audit log entries as they are written, for an open Logs tab or Audit Log.
  ['AuditLogAppended', 'AuditLogAppended'],
];

// Each of these sends a whole list. A bulk edit changes dozens of entries within
// a moment, and only the last list of such a burst matters.
const CoalescedUpdateMonitoringTargetList = Coalesce(UpdateMonitoringTargetList);
const CoalescedUpdateDummyClientList = Coalesce(UpdateDummyClientList);
const CoalescedUpdateFreeKioskTerminalList = Coalesce(UpdateFreeKioskTerminalList);
const CoalescedUpdateTagList = Coalesce(UpdateTagList);

// Wire every BroadcastManager subscriber and the ModeManager relay. Called once
// from the main-process composition root after the managers are initialized.
function RegisterBroadcastBridge(): void {
  BroadcastManager.on('SettingsUpdated', UpdateSettings);
  BroadcastManager.on('USBDeviceAdded', USBDeviceAdded);
  BroadcastManager.on('USBDeviceRemoved', USBDeviceRemoved);
  BroadcastManager.on('ApplicationStarted', ApplicationStarted);
  BroadcastManager.on('ApplicationStopped', ApplicationStopped);
  BroadcastManager.on('AudioDeviceChanged', AudioDeviceChanged);
  BroadcastManager.on('ClientHealthEvent', ClientHealthEvent);
  BroadcastManager.on('ReadoptDevice', ReadoptDevice);
  BroadcastManager.on('ReinitializeSystem', ReinitializeSystem);
  BroadcastManager.on('ClientUpdated', ClientUpdated);
  BroadcastManager.on('ClientDeleted', (UUID: string) => ForgetClientStates([UUID]));
  BroadcastManager.on('ClientListLoaded', ForgetClientStates);
  BroadcastManager.on('MonitoringTargetDeleted', (TargetID: number, CheckIDs: number[]) =>
    AlertsManager.ForgetMonitor(TargetID, CheckIDs)
  );
  RegisterClientPushSink(PushClientPatchesToDesktop);
  BroadcastManager.on('ScriptsUpdated', OnScriptsUpdated);
  BroadcastManager.on('GroupListChanged', CoalescedUpdateFullClientList);
  BroadcastManager.on('ClientListChanged', CoalescedUpdateFullClientList);
  BroadcastManager.on('MonitoringTargetListChanged', CoalescedUpdateMonitoringTargetList);
  BroadcastManager.on('MonitoringTargetUpdated', MonitoringTargetUpdated);
  BroadcastManager.on('DummyClientListChanged', CoalescedUpdateDummyClientList);
  BroadcastManager.on('DummyClientUpdated', DummyClientUpdated);
  BroadcastManager.on('FreeKioskTerminalListChanged', CoalescedUpdateFreeKioskTerminalList);
  BroadcastManager.on('FreeKioskTerminalUpdated', FreeKioskTerminalUpdated);
  BroadcastManager.on('AdoptionListUpdated', UpdateAdoptionList);
  BroadcastManager.on('ScriptExecutionUpdated', OnScriptExecutionUpdated);
  BroadcastManager.on('AlertRuleListChanged', UpdateAlertRuleList);
  BroadcastManager.on('TagListChanged', CoalescedUpdateTagList);
  // Starring or unstarring a check action. The manager emits on every change;
  // without this the list only reached the renderers in the start-up state, so
  // the star and the right-click menu stayed stale until a restart.
  BroadcastManager.on('SetFullMonitoringActionFavouriteList', UpdateMonitoringActionFavouriteList);
  BroadcastManager.on('VariableListChanged', UpdateVariableList);
  // FOG: the poller emits FogTasksUpdated on any state change and FogStatusChanged
  // when the connection comes up or goes down. Status is pushed alongside the task
  // list because the panel renders both.
  BroadcastManager.on('FogTasksUpdated', UpdateFogTaskList);
  BroadcastManager.on('FogStatusChanged', UpdateFogStatus);
  BroadcastManager.on('FogStatusChanged', UpdateFogTaskList);
  // Editing any FOG setting re-probes immediately rather than waiting out the
  // poll interval, so a corrected token gives instant feedback.
  BroadcastManager.on('FogSettingsChanged', () => {
    void FogManager.SettingsChanged();
  });
  BroadcastManager.on('Notify', Notify);
  BroadcastManager.on('PlaySound', PlaySound);
  BroadcastManager.on('OSCBulkAction', HandleOSCBulkAction);

  for (const [event, channel] of PASSTHROUGH) {
    BroadcastManager.on(event, (...args: unknown[]) => {
      if (!hasMainWindow()) return;
      PushToRenderers(channel, ...args);
    });
  }

  // Relay application mode changes to renderer windows.
  ModeManager.on('ModeUpdated', (Mode: unknown) => {
    if (!hasMainWindow()) return;
    PushToRenderers('ModeUpdated', Mode);
  });
}

export {
  RegisterBroadcastBridge,
  StartAlertBaselineSweep,
  StartStatusHistorySampler,
  SampleStatusHistory,
  UpdateSettings,
  UpdateAdoptionList,
  UpdateFullClientList,
  UpdateScriptList,
  UpdateOSCList,
  UpdateMonitoringTargetList,
  UpdateMonitoringActionFavouriteList,
  UpdateDummyClientList,
  UpdateFreeKioskTerminalList,
  UpdateAlertRuleList,
  UpdateTagList,
  UpdateVariableList,
  UpdateFogTaskList,
  UpdateFogStatus,
  ValidateAlertAudioAssets,
  ResetScriptExecutionPushes,
};
