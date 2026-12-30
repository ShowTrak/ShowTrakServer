// Capability model for the server's REMOTE surfaces: the Web UI (`/ui`) and
// ShowTrak Remote (`/sdk`).
//
// Which invoke channels a remote surface may reach, and under what conditions.
// Anything not listed here is denied. Grouped by the gate that governs it.
//
// WHY THIS IS SHARED RATHER THAN COPIED PER SURFACE: two hand-maintained copies
// of a security allowlist is precisely the drift that becomes a vulnerability.
// Someone adds a channel to one surface and forgets the other; or removes a
// dangerous one from a surface and leaves it live on the other. The push list is
// already `satisfies`-checked against the IPC registry so a typo fails the build
// and that guarantee should protect both surfaces from ONE definition.
//
// What DOES differ per surface is the settings the permissions are read from,
// which is the single `Prefix` parameter threaded through everything below. The
// surfaces are otherwise deliberately identical: a phone and a browser are both
// "not the desktop", and inventing a second rule for one of them would mean
// re-explaining the difference every time someone compared the two panes.
//
// EDIT mode remains the master gate for every management category. It is
// authoritative on the desktop and every remote surface merely mirrors it; the
// per-category toggles further restrict, never widen.

import { Manager as SettingsManager } from '../SettingsManager';
import { Manager as ModeManager } from '../ModeManager';
import { MaskSecrets, RestoreSecrets } from './stored-secrets';
import type { SubscribeChannel } from '../IPCRegistry/channels';
import { IsArray } from '@showtrak/protocol/common';
import type { OSCBulkActionType, SdkRpcError } from '@showtrak/protocol';

/**
 * Settings prefix identifying a remote surface. Every permission this module
 * reads is `<Prefix>_ALLOW_<CATEGORY>`, so adding a third surface is a new
 * member here plus its settings, not another copy of the allowlists.
 */
export type SurfacePrefix = 'WEBUI' | 'REMOTE';

// Always allowed for an authed session (read-only / non-mutating).
const READ_CHANNELS = new Set([
  'Config:Get',
  'AuditLog:Get',
  'GetClient',
  'GetClientHistory',
  'GetStatusHistoryOverview',
  'GetClientApplicationHistory',
  'GetClientUSBHistory',
  'GetClientDisplayHistory',
  'GetClientAudioHistory',
  'GetClientNetworkHistory',
  'GetClientStorageHistory',
  'GetClientServiceHistory',
  'GetClientServices',
  'GetClientVitalsHistory',
  'GetClientSystemCheckHistory',
  'GetAllGroups',
  'Mode:Get',
  'GetMonitoringMethods',
  'GetAllMonitoringTargets',
  'GetMonitoringTarget',
  'GetMonitoringCheckHistory',
  'GetMonitoringCheckDebug',
  // The favourite list is what the browser's context menu is built from, so it
  // is a read like the method catalogue. Starring is a mutation and lives with
  // the other monitoring edits below.
  'GetMonitoringActionFavourites',
  'GetDummyClientHistory',
  'GetAllDummyClients',
  'GetDummyClient',
  'GenerateDummyClientDefaults',
  'FreeKiosk:GetMetrics',
  'FreeKiosk:GetCommands',
  'GetAllFreeKioskTerminals',
  'GetFreeKioskTerminal',
  'FreeKiosk:GetHistory',
  'GenerateFreeKioskTerminalDefaults',
  'FreeKiosk:GetCameraList',
  // Reading tags is not tag management: the browser needs the list to render the
  // badges on its client tiles. Editing them is client management (below).
  'Tags:GetAll',
  // Same reasoning as tags: reading variables is show documentation the browser
  // needs to explain what a client will do, not variable management. Every
  // Variables:Set*/Create/Delete channel is absent from every list below, so a
  // browser can see variables but never edit them.
  'Variables:GetAll',
  'Variables:GetForClient',
  // The open show file's name when it is read-only: the banner says so here too.
  'Show:GetReadOnlyFile',
  'GetAlertTriggers',
  'GetAlertActionTypes',
  'GetAllAlertRules',
  'GetAlertRule',
  'AlertActionsEnabled:Get',
  'Audio:GetAll',
  'Audio:GetData',
]);

// Allowed regardless of mode: non-destructive, show-time actions (identifying
// a client just flashes an overlay on its screen; no state is mutated).
const IDENTIFY_CHANNELS = new Set(['IdentifyClient', 'StopIdentifyingClient']);

// Switching between SHOW and EDIT. Not itself gated on mode (it is how you
// leave SHOW), but EDIT is the master gate for every management category below,
// so granting this lets a remote surface lift that gate for every connected
// surface at once. Hence its own permission, OFF by default.
const MODE_CHANNELS = new Set(['Mode:Set']);

// The global alert-actions switch. A SHOW-time control, so not gated on mode,
// but switching it off silences every alert rule's actions server-wide. OFF by
// default for the same reason.
const ALERT_ACTIONS_CHANNELS = new Set(['AlertActionsEnabled:Set']);

// Management mutations, split into finite capability categories so each can be
// permitted/denied independently from the Web UI Permissions settings. Every
// category ALSO requires the server to be in EDIT mode: edit-mode is
// authoritative on the desktop and the web merely mirrors it, so the per-category
// toggles further restrict (never widen) what a browser may mutate.
const CLIENT_CHANNELS = new Set([
  'UpdateClient',
  'MarkClientUSBDeviceCritical',
  'RemoveClientUSBDeviceCritical',
  'MarkClientUSBNameCritical',
  'RemoveClientUSBNameCritical',
  'MarkClientApplicationCritical',
  'RemoveClientApplicationCritical',
  'MarkClientDisplayCritical',
  'RemoveClientDisplayCritical',
  'MarkClientAudioDeviceCritical',
  'RemoveClientAudioDeviceCritical',
  'MarkClientNetworkInterfaceCritical',
  'RemoveClientNetworkInterfaceCritical',
  'MarkClientStorageVolumeCritical',
  'RemoveClientStorageVolumeCritical',
  'MarkClientServiceCritical',
  'RemoveClientServiceCritical',
  'MarkClientSystemCheck',
  'RemoveClientSystemCheck',
  'AddClientMacAddress',
  'RemoveClientMacAddress',
  'UnadoptClient',
  'ReplaceClient',
  'AdoptDevice',
  // Tags are labelled collections of clients, so managing them (the Tag
  // Manager and every editor's tag picker) rides the client permission.
  'Tags:Create',
  'Tags:SetSlug',
  'Tags:SetColour',
  'Tags:SetIcon',
  'Tags:SetDisplay',
  'Tags:SetScope',
  'Tags:SetOrder',
  'Tags:Delete',
]);
const GROUP_CHANNELS = new Set([
  'CreateGroup',
  'RenameGroup',
  'DeleteGroup',
  'Groups:SetOrder',
  'Groups:SetFullWidth',
  'Groups:SetColumnSpan',
  'Groups:SetColour',
  'Groups:SetKeyBind',
  'Groups:SetSlug',
  'SetGroupOrder',
]);
const MONITORING_CHANNELS = new Set([
  'CreateMonitoringTarget',
  'UpdateMonitoringTarget',
  'DeleteMonitoringTarget',
  'MoveMonitoringCheck',
  'RunMonitoringCheckNow',
  'RunAllMonitoringChecksNow',
  'SetMonitoringActionFavourite',
  'CreateDummyClient',
  'UpdateDummyClient',
  'DeleteDummyClient',
  'ResetDummyClientToIdle',
  'CreateFreeKioskTerminal',
  'UpdateFreeKioskTerminal',
  'DeleteFreeKioskTerminal',
  'FreeKiosk:RunNow',
  // Sending a command and taking a capture both act on the device, so they sit
  // with the other mutations rather than the readers. The command name is still
  // validated against the fixed FREEKIOSK_COMMANDS allowlist in the registrar.
  'FreeKiosk:Command',
  'FreeKiosk:CaptureScreenshot',
  'FreeKiosk:CaptureCamera',
]);

// Running a monitoring action drives a real device the way a script does (power
// a row of projectors on, close their shutters, move a fader), so it is a
// SHOW-time control, NOT a management mutation. The desktop runs these in any
// mode; the remote surfaces once lumped them in with monitoring management and
// so refused them outside EDIT mode, which made them unusable during a show,
// exactly when an operator reaches for a starred action on their phone or in a
// browser. They get their own category and permission so running actions can be
// allowed (or denied) on its own, without unlocking the rest of monitoring
// management and without having to leave SHOW mode. Like the script channels
// below, this category is deliberately NOT gated on EDIT mode.
//
// MonitorLiveLevels:Set (dragging a live fader or toggling a mute) acts on the
// device the same way a check action does, so it rides the same permission.
const MONITORING_ACTION_CHANNELS = new Set(['RunMonitoringAction', 'MonitorLiveLevels:Set']);
const ALERT_CHANNELS = new Set([
  'CreateAlertRule',
  'UpdateAlertRule',
  'DeleteAlertRule',
  'SetAlertRuleEnabled',
]);
// Creating unassigned slots is its own category because it is additionally
// gated on the global SYSTEM_ALLOW_UNASSIGNED_CLIENTS feature flag (the main
// registrar re-checks that flag and remains the authority).
const UNASSIGNED_CHANNELS = new Set(['CreateUnassignedClients']);

// Union of every edit-mode-gated channel. Retained for callers/tests that reason
// about "all management mutations" without caring about the category split.
const EDIT_CHANNELS = new Set([
  ...CLIENT_CHANNELS,
  ...GROUP_CHANNELS,
  ...MONITORING_CHANNELS,
  ...ALERT_CHANNELS,
  ...UNASSIGNED_CHANNELS,
]);

// Allowed when remote script execution is enabled (SHOW-time actions).
//
// Setting a client's audio level sits here rather than with client management:
// it changes what a live machine is doing in the room, exactly like running a
// script on it, and it must work in SHOW mode, which the management categories
// deliberately do not. It inherits the script permission's off-by-default stance.
// Starting and stopping its services and applications is the same kind of thing.
const SCRIPT_CHANNELS = new Set([
  'SetClientAudioLevel',
  'ControlClientService',
  'ControlClientApplication',
  'ExecuteScript',
  'TriggerIntegratedEvent',
  'Scripts:ClearSettledExecutions',
  'Scripts:RetryExecutions',
  'Scripts:GetExecutionOutput',
]);

// Allowed when the global Wake-on-LAN feature AND the Web UI WOL permission are
// both enabled.
const WOL_CHANNELS = new Set(['WakeOnLan']);

// Push channels the web surface receives. Desktop-only channels (menu actions,
// show-file, fullscreen, native/app updates, network-discovery, and settings
// that may contain secrets) are intentionally excluded.
// `satisfies` guarantees every entry is a real registry SubscribeChannel at
// compile time (a typo or a channel removed from the registry fails the build).
// The Set stays `Set<string>` so the hot-path `.has(channel: string)` lookup
// keeps its plain-string signature.
const PUSH_CHANNELS = [
  'ShowOpened',
  'SetFullClientList',
  'ClientUpdated',
  'SetScriptList',
  'SetOSCList',
  'SetDevicesPendingAdoption',
  'UpdateScriptExecutions',
  'USBDeviceAdded',
  'USBDeviceRemoved',
  'SetFullMonitoringTargetList',
  'MonitoringTargetUpdated',
  'SetFullMonitoringActionFavouriteList',
  'SetFullDummyClientList',
  'DummyClientUpdated',
  'SetFullFreeKioskTerminalList',
  'FreeKioskTerminalUpdated',
  'SetFullAlertRuleList',
  'SetTagList',
  'AlertTriggered',
  'CreateShowTrakAlert',
  'Notify',
  'PlaySound',
  'PlayCustomAudio',
  'OSCBulkAction',
  'DebugTrafficEntry',
  'ModeUpdated',
  'AlertActionsUpdated',
  'AudioAssetsUpdated',
  // Rainbow Mode is one flag for every surface, so open browsers follow it too.
  'RainbowModeUpdated',
  'AuditLogAppended',
  'ShowFileReadOnly',
  // Only ever delivered through ToPublicSettings: the raw payload carries the
  // Web UI passcode, the SDK key and the FOG tokens.
  'UpdateSettings',
] as const satisfies readonly SubscribeChannel[];
const PUSH_ALLOWLIST = new Set<string>(PUSH_CHANNELS);

// Settings a remote surface may read. Almost everything in the settings table is
// desktop behaviour or a secret, so this is an allowlist of what the shared
// renderer needs to draw the same picture as the desktop, never a list of keys
// to hide. A key added here is visible to anyone the surface lets in.
const PUBLIC_SETTING_KEYS = new Set<string>([
  'UI_GROUP_COLUMN_COUNT',
  // The Web UI opens in the same view as the desktop.
  'UI_DEFAULT_VIEW',
  // The Web UI applies this to its own selection after its own actions.
  'UI_CLEAR_SELECTION_AFTER_ACTION',
  // The browser's execution panel closes on the same dwell as the desktop's.
  'UI_EXECUTION_PANEL_DWELL_SECONDS',
  // The Web UI tints groups as strongly as the desktop does.
  'UI_GROUP_COLOUR_SATURATION',
]);

/**
 * Strip secrets from an invoke result before it leaves for a remote surface.
 *
 * GetFreeKioskTerminal answers the desktop editor, which shows the stored API
 * key so it can be edited; a remote surface gets HasApiKey only. Its editor
 * then treats a blank key field as "keep the stored key".
 */
export function ToRemoteResult(Channel: string, Result: unknown): unknown {
  if (Channel === 'GetFreeKioskTerminal' && Result && typeof Result === 'object') {
    const { ApiKey: _ApiKey, ...Rest } = Result as Record<string, unknown>;
    return Rest;
  }
  return MaskSecrets(Channel, Result);
}

/**
 * Answer an authorised invoke from a remote surface: what it was given in place of
 * a stored secret is the secret again for the handler, and no secret leaves with
 * the answer.
 */
export async function AnswerRemote(
  Channel: string,
  Handler: (event: null, ...args: unknown[]) => unknown,
  RawArgs: unknown
): Promise<unknown> {
  let Args: unknown[];
  try {
    Args = RestoreSecrets(Channel, IsArray(RawArgs) ? RawArgs : []);
  } catch (Err) {
    // The answer of a handler that refuses what it was sent.
    return [Err instanceof Error ? Err.message : String(Err), null];
  }
  return ToRemoteResult(Channel, await Handler(null, ...Args));
}

/** Reduce a settings list to the rows a remote surface may see. */
export function ToPublicSettings<T>(Settings: readonly T[] | null | undefined): T[] {
  if (!IsArray(Settings)) return [];
  const List: readonly T[] = Settings;
  return List.filter((Setting) => {
    const Key = Setting && (Setting as { Key?: unknown }).Key;
    return typeof Key === 'string' && PUBLIC_SETTING_KEYS.has(Key);
  });
}

// OSCBulkAction is allowlisted as a whole, but some of its types must reach the
// desktop window only. ExecuteScript and WOL are carried out by whichever
// renderer receives them, so a browser that got them too would run the script a
// second time (and a second browser a third). Opening or closing modals on every
// logged-in browser would yank the UI out from under whoever is using it.
const SUPPRESSED_BULK_ACTIONS = new Set<string>([
  'ExecuteScript',
  'WOL',
  'OpenClientModal',
  'CloseModals',
] satisfies OSCBulkActionType[]);

const ReadBool = async (Key: string, Default: boolean): Promise<boolean> => {
  const Value = await SettingsManager.GetValue(Key);
  return Value == null ? Default : !!Value;
};

/** The per-category permissions governing one remote surface. */
export interface SurfacePermissions {
  AllowIdentify: boolean;
  AllowModeChange: boolean;
  AllowAlertActionsToggle: boolean;
  AllowRemoteScripts: boolean;
  AllowWOL: boolean;
  AllowClientManagement: boolean;
  AllowGroupManagement: boolean;
  AllowMonitoringManagement: boolean;
  /**
   * Whether this surface may RUN monitoring actions (check actions and live
   * level/mute changes). A SHOW-time device control, independent of (and NOT
   * gated on) EDIT mode or the monitoring-management category above.
   */
  AllowMonitoringActions: boolean;
  AllowAlertManagement: boolean;
  AllowUnassignedClients: boolean;
  /** Global Wake-on-LAN feature flag; ANDed with the per-surface permission. */
  WOLEnabled: boolean;
  /** Global unassigned-slots feature flag; ANDed with the per-surface permission. */
  UnassignedClientsEnabled: boolean;
}

/**
 * Read one surface's permissions.
 *
 * Defaults match the historical Web UI behaviour: management categories ON
 * (they were "allowed while in Edit mode" long before the toggles existed),
 * script execution, mode changes and the alert-actions switch OFF (the last two
 * were denied outright before they had permissions). ShowTrak Remote has the same
 * defaults deliberately, but for those last two, which the app could always do:
 * one rule for both remote surfaces is easier to hold in your head than two, and
 * the controls that actually carry the weight for a lost phone are the PIN at
 * pairing, the EDIT-mode gate and revocation, not a conservative default.
 */
export async function ReadSurfacePermissions(Prefix: SurfacePrefix): Promise<SurfacePermissions> {
  let Permissions: SurfacePermissions = {
    AllowIdentify: true,
    AllowModeChange: false,
    AllowAlertActionsToggle: false,
    AllowRemoteScripts: false,
    AllowWOL: true,
    AllowClientManagement: true,
    AllowGroupManagement: true,
    AllowMonitoringManagement: true,
    AllowMonitoringActions: true,
    AllowAlertManagement: true,
    AllowUnassignedClients: true,
    WOLEnabled: false,
    UnassignedClientsEnabled: false,
  };
  try {
    Permissions = {
      AllowIdentify: await ReadBool(`${Prefix}_ALLOW_IDENTIFY`, true),
      AllowModeChange: await ReadBool(`${Prefix}_ALLOW_MODE_CHANGE`, Prefix === 'REMOTE'),
      AllowAlertActionsToggle: await ReadBool(
        `${Prefix}_ALLOW_ALERT_ACTIONS_TOGGLE`,
        Prefix === 'REMOTE'
      ),
      AllowRemoteScripts: await ReadBool(`${Prefix}_ALLOW_REMOTE_SCRIPT_EXECUTION`, false),
      AllowWOL: await ReadBool(`${Prefix}_ALLOW_WOL`, true),
      AllowClientManagement: await ReadBool(`${Prefix}_ALLOW_CLIENT_MANAGEMENT`, true),
      AllowGroupManagement: await ReadBool(`${Prefix}_ALLOW_GROUP_MANAGEMENT`, true),
      AllowMonitoringManagement: await ReadBool(`${Prefix}_ALLOW_MONITORING_MANAGEMENT`, true),
      AllowMonitoringActions: await ReadBool(`${Prefix}_ALLOW_MONITORING_ACTIONS`, true),
      AllowAlertManagement: await ReadBool(`${Prefix}_ALLOW_ALERT_MANAGEMENT`, true),
      AllowUnassignedClients: await ReadBool(`${Prefix}_ALLOW_UNASSIGNED_CLIENTS`, true),
      WOLEnabled: !!(await SettingsManager.GetValue('SYSTEM_ALLOW_WOL')),
      UnassignedClientsEnabled: !!(await SettingsManager.GetValue(
        'SYSTEM_ALLOW_UNASSIGNED_CLIENTS'
      )),
    };
  } catch {
    /* intentional: fall back to the safe defaults set above if settings can't be read */
  }
  return Permissions;
}

/** Why a channel was refused. Distinguishable because the two mean very different
 * things to whoever is holding the phone: one they can fix themselves. Both are
 * answers the protocol declares for an `/sdk` rpc call (SdkRpcError). */
export type DenyReason = Extract<SdkRpcError, 'edit_mode_required' | 'forbidden'>;

export interface ChannelDecision {
  allowed: boolean;
  reason: DenyReason | null;
}

/**
 * Decide whether an authed session on `Prefix` may invoke `channel`. Deny by
 * default; only explicitly allowlisted channels pass, subject to the governing
 * capability gate.
 */
export async function AuthorizeChannel(
  Prefix: SurfacePrefix,
  channel: string
): Promise<ChannelDecision> {
  if (READ_CHANNELS.has(channel)) return { allowed: true, reason: null };
  const Cfg = await ReadSurfacePermissions(Prefix);
  if (IDENTIFY_CHANNELS.has(channel)) {
    if (!Cfg.AllowIdentify) return { allowed: false, reason: 'forbidden' };
    return { allowed: true, reason: null };
  }
  if (MODE_CHANNELS.has(channel)) {
    if (!Cfg.AllowModeChange) return { allowed: false, reason: 'forbidden' };
    return { allowed: true, reason: null };
  }
  if (ALERT_ACTIONS_CHANNELS.has(channel)) {
    if (!Cfg.AllowAlertActionsToggle) return { allowed: false, reason: 'forbidden' };
    return { allowed: true, reason: null };
  }
  // Management categories: EDIT mode is the master gate, then the per-category
  // permission. Report the mode requirement first so the UX message is accurate.
  const Category = CLIENT_CHANNELS.has(channel)
    ? Cfg.AllowClientManagement
    : GROUP_CHANNELS.has(channel)
      ? Cfg.AllowGroupManagement
      : MONITORING_CHANNELS.has(channel)
        ? Cfg.AllowMonitoringManagement
        : ALERT_CHANNELS.has(channel)
          ? Cfg.AllowAlertManagement
          : UNASSIGNED_CHANNELS.has(channel)
            ? Cfg.UnassignedClientsEnabled && Cfg.AllowUnassignedClients
            : null;
  if (Category !== null) {
    if (ModeManager.Get() !== 'EDIT') return { allowed: false, reason: 'edit_mode_required' };
    if (!Category) return { allowed: false, reason: 'forbidden' };
    return { allowed: true, reason: null };
  }
  // Running a monitoring action is a SHOW-time device control, so (like scripts
  // and WOL below) it is governed by its own permission and NOT gated on EDIT
  // mode. This is what lets a browser or phone power a projector on mid-show.
  if (MONITORING_ACTION_CHANNELS.has(channel)) {
    if (!Cfg.AllowMonitoringActions) return { allowed: false, reason: 'forbidden' };
    return { allowed: true, reason: null };
  }
  if (SCRIPT_CHANNELS.has(channel)) {
    if (!Cfg.AllowRemoteScripts) return { allowed: false, reason: 'forbidden' };
    return { allowed: true, reason: null };
  }
  if (WOL_CHANNELS.has(channel)) {
    if (!Cfg.WOLEnabled || !Cfg.AllowWOL) return { allowed: false, reason: 'forbidden' };
    return { allowed: true, reason: null };
  }
  return { allowed: false, reason: 'forbidden' };
}

export {
  READ_CHANNELS,
  IDENTIFY_CHANNELS,
  MODE_CHANNELS,
  ALERT_ACTIONS_CHANNELS,
  CLIENT_CHANNELS,
  GROUP_CHANNELS,
  MONITORING_CHANNELS,
  MONITORING_ACTION_CHANNELS,
  ALERT_CHANNELS,
  UNASSIGNED_CHANNELS,
  EDIT_CHANNELS,
  SCRIPT_CHANNELS,
  WOL_CHANNELS,
  PUSH_CHANNELS,
  PUSH_ALLOWLIST,
  PUBLIC_SETTING_KEYS,
  SUPPRESSED_BULK_ACTIONS,
};
