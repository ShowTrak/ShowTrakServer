// Authoritative server-driven caches: the entity lists and config the main
// process pushes to the renderer, plus the last-rendered snapshots used for
// partial re-render. These mirror backend truth, distinct from the transient
// UI/editor drafts in ./ui-drafts. Each `export let` keeps its setter here
// (a setter can only reassign a binding declared in its own module); the
// state barrel re-exports all of it so consumers are unchanged.
import type {
  AppConfig,
  ClientView,
  ScriptCatalogEntry,
  MonitoringTargetView,
  MonitoringMethodView,
  MonitoringActionFavouriteView,
  DummyClientView,
  FreeKioskCommandDef,
  FreeKioskMetricCatalog,
  FreeKioskTerminalView,
  AlertRuleView,
  AlertActionType,
  AlertTriggerType,
  AudioAssetView,
  SettingView,
  SettingGroupView,
  GroupView,
  TagView,
  VariableView,
  PendingAdoptionView,
} from '@showtrak/protocol';

export let Config = {} as AppConfig;
export function setConfig(value: AppConfig): void {
  Config = value;
}

export let AllClients: ClientView[] = [];
export function setAllClients(value: ClientView[]): void {
  AllClients = value;
}

export let ScriptList: ScriptCatalogEntry[] = [];
export function setScriptList(value: ScriptCatalogEntry[]): void {
  ScriptList = value;
}

// Maps GroupID -> ShowTrak client UUIDs only. Consumed by the group manager,
// which feeds these into window.API.GetClient(), so it must hold real client
// UUIDs (no monitor:/dummy: prefixes).
export const GroupUUIDCache = new Map<string, string[]>();

// Maps GroupID -> every selectable tile's data-uuid in that group: ShowTrak
// clients plus prefixed monitor:/dummy: values. Used by SelectByGroup so the
// group-title button selects all client types, not just ShowTrak clients.
export const GroupSelectableUUIDCache = new Map<string, string[]>();

// Pending adoption devices (unadopted clients discovered by the server)
export let PendingAdoption: PendingAdoptionView[] = [];
export function setPendingAdoption(value: PendingAdoptionView[]): void {
  PendingAdoption = value;
}

// Monitoring targets (server-driven probes; not installed clients)
export let MonitoringTargets: MonitoringTargetView[] = [];
export function setMonitoringTargets(value: MonitoringTargetView[]): void {
  MonitoringTargets = value;
}

export let MonitoringMethodsCache: MonitoringMethodView[] = [];
export function setMonitoringMethodsCache(value: MonitoringMethodView[]): void {
  MonitoringMethodsCache = value;
}

// Starred check actions, in menu order. Server-owned: the star in the monitor
// modal round-trips through SetMonitoringActionFavourite and this list arrives
// back as the authoritative answer, so the two surfaces can never disagree.
export let MonitoringActionFavourites: MonitoringActionFavouriteView[] = [];
export function setMonitoringActionFavourites(value: MonitoringActionFavouriteView[]): void {
  MonitoringActionFavourites = Array.isArray(value) ? value : [];
}

// Dummy clients (virtual heartbeat-driven clients)
export let DummyClients: DummyClientView[] = [];
export function setDummyClients(value: DummyClientView[]): void {
  DummyClients = value;
}

// FreeKiosk terminals (Android kiosk tablets polled over their local REST API)
export let FreeKioskTerminals: FreeKioskTerminalView[] = [];
export function setFreeKioskTerminals(value: FreeKioskTerminalView[]): void {
  FreeKioskTerminals = Array.isArray(value) ? value : [];
}

// The server-declared metric registry and command map. Delivered over IPC
// rather than mirrored here, because the renderer cannot import from
// src/Modules and a hand-kept copy of ~60 metrics would drift.
export let FreeKioskMetricCatalogCache: FreeKioskMetricCatalog | null = null;
export function setFreeKioskMetricCatalogCache(value: FreeKioskMetricCatalog | null): void {
  FreeKioskMetricCatalogCache = value;
}

export let FreeKioskCommandsCache: FreeKioskCommandDef[] = [];
export function setFreeKioskCommandsCache(value: FreeKioskCommandDef[]): void {
  FreeKioskCommandsCache = Array.isArray(value) ? value : [];
}

// Tags, ordered by Weight (the Tag Manager's drag order). Membership is a
// dynamic scope, so which tags a tile carries is derived at render time from
// this list; see lib/tag-badges. Kept fresh by the SetTagList push, which the
// server re-emits on every tag change.
export let Tags: TagView[] = [];
export function setTags(value: TagView[]): void {
  Tags = Array.isArray(value) ? value : [];
}

// Show variable definitions, ordered by Weight. Kept fresh by the
// SetVariableList push so the script editor's reference list and an open client
// editor both stay correct when a variable is renamed or removed elsewhere.
export let Variables: VariableView[] = [];
export function setVariables(value: VariableView[]): void {
  Variables = Array.isArray(value) ? value : [];
}

export let AlertRulesCache: AlertRuleView[] = [];
export function setAlertRulesCache(value: AlertRuleView[]): void {
  AlertRulesCache = value;
}

export let AlertActionTypesCache: AlertActionType[] = [];
export function setAlertActionTypesCache(value: AlertActionType[]): void {
  AlertActionTypesCache = value;
}

export let AlertTriggerTypesCache: AlertTriggerType[] = [];
export function setAlertTriggerTypesCache(value: AlertTriggerType[]): void {
  AlertTriggerTypesCache = value;
}

// Cache of imported custom audio assets (metadata only; data URLs fetched
// on-demand for preview/playback). Keeps alert action warning icons in sync.
export let AudioAssetsCache: AudioAssetView[] = [];
export function setAudioAssetsCache(value: AudioAssetView[]): void {
  AudioAssetsCache = value;
}

export let SettingsGroups: SettingGroupView[] = [];
export function setSettingsGroups(value: SettingGroupView[]): void {
  SettingsGroups = value;
}

export let Settings: SettingView[] = [];
// Parts of the window that follow a setting (the Terminal tab, which goes when
// Live Terminal is switched off) hear whenever the settings are replaced.
const SettingsListeners: Array<() => void> = [];
export function OnSettingsChanged(Listener: () => void): void {
  SettingsListeners.push(Listener);
}
export function setSettings(value: SettingView[]): void {
  Settings = value;
  for (const Listener of SettingsListeners) {
    try {
      Listener();
    } catch {
      /* intentional: one listener's failure must not stop the others hearing it */
    }
  }
}

// Cache last full lists to allow partial re-render when only pending changes.
export let __LastClients: ClientView[] = [];
export function set__LastClients(value: ClientView[]): void {
  __LastClients = value;
}

export let __LastGroups: GroupView[] = [];
export function set__LastGroups(value: GroupView[]): void {
  __LastGroups = value;
}

// Per-client online/offline snapshot used by the OSC feed bridge to detect
// transitions. Folded in from the former `window.__CLIENT_ONLINE_STATE`
// side-channel (single consumer: osc-feeds) so it lives with the other
// authoritative caches instead of on `window`.
export const ClientOnlineState = new Map<string, boolean>();
