import { closeModal, openModal } from './lib/modal';
import { buildModalHeader } from '@showtrak/protocol/ui/modal-header';
import { HELP_PAGES } from './lib/help-links';
import { OpenHelp } from './help';
import {
  ClientInfoOpenUUID,
  ClientOnlineState,
  DummyClients,
  MonitorHistoryModalContext,
  MonitoringTargets,
  setAlertRulesCache,
  setDummyClients,
  setFreeKioskTerminals,
  FreeKioskTerminals,
  setMonitoringActionFavourites,
  setMonitoringTargets,
  setTags,
  setVariables,
} from './state';
import { HandleNonFatalError, Safe } from './utils';
import { GetCachedClient, ScheduleFullRender, UpdateClientTile } from './client-list';
import { ApplyClientPatch } from './lib/client-patches';
import { CreateTileUpdateQueue, IsRoutinePatch } from './lib/tile-update-queue';
import {
  IsMonitorHistoryContextFor,
  LoadHistorySamplesForContext,
  RenderMonitoringHistoryModal,
  UpdateMonitoringTargetTile,
} from './monitoring';
import {
  AddAlert,
  Alerts,
  AlertsVisible,
  RenderAlerts,
  UpdateAlertsIndicator,
} from './alerts-tray';
import { CloseAllModals, RenderUpdateManagerClientList } from './modals';
import {
  RefreshMonitoringCheckDebugIfOpen,
  RefreshMonitoringEditorIfOpen,
} from './monitoring-editor';
import { EnsureAlertCatalogsLoaded, RenderAlertRuleManagerList } from './alert-rules';
import { Notify, RenderClientInfoDetails, UpdateIdentifyStatusBanner } from './selection-init';
import { UpdateDummyClientTile } from './dummy-clients';
import { UpdateFreeKioskTile } from './freekiosk';
import { RefreshListSearch } from './list-filter';
import { RefreshTagPickerIfMounted } from './tag-picker';
import { RenderScriptEditorVariableList } from './variable-manager';
import { RefreshClientInfoTags, RefreshClientInfoVariables } from './client-info-edit';
import { RefreshMonitorInfoEditor, RefreshMonitorInfoTags } from './monitor-info-edit';
import { RefreshDummyInfoEditor, RefreshDummyInfoTags } from './dummy-info-edit';
import { RefreshFreeKioskInfoEditor, RefreshFreeKioskInfoTags } from './freekiosk-info-edit';
import { IsArray } from '@showtrak/protocol/common';
import type { ClientPatch } from '@showtrak/protocol';
import { renderActionGroup, renderProtocolToggle } from './osc-feeds-reference';
import {
  BuildOscActionGroups,
  getRouteSectionIndex,
  getRouteSectionTitle,
  type OscActionGroup,
} from './osc-feeds-routes';

/** One line rendered in the OSC/HTTP debug terminal. */
interface OscHttpDebugEntry {
  protocol: string;
  timestamp: number;
  valid: boolean;
  summary: string;
  detail: string;
}

// The reference's route data and markup live in ./osc-feeds-routes and
// ./osc-feeds-reference, and are exported from here as well.
export {
  HttpApiRoutes,
  normalizeRouteForOrdering,
  ROUTE_DISPLAY_ORDER,
  ROUTE_SECTION_ORDER,
  getLogicalRouteOrder,
  ROUTE_SECTIONS,
  getRouteSectionIndex,
  getRouteSectionTitle,
} from './osc-feeds-routes';
export {
  RenderRouteEntry,
  normalizeMethods,
  formatRoutePath,
  renderQueryRows,
  renderProtocolRows,
  renderActionGroup,
  renderValueRows,
  renderProtocolToggle,
} from './osc-feeds-reference';

export const OSC_HTTP_DEBUG_MAX_LINES = 300;
export let OscHttpDebugEntries: OscHttpDebugEntry[] = [];
export let OscHttpDebugModalOpen = false;

// Which protocol the reference is currently showing, and the last set of action
// groups pushed from the backend, cached so the toggle can re-render without a
// fresh push.
export let OscReferenceProtocol: 'OSC' | 'HTTP' = 'OSC';
export let OscReferenceGroups: OscActionGroup[] = [];

export function setOscReferenceProtocol(Protocol: 'OSC' | 'HTTP') {
  OscReferenceProtocol = Protocol;
}

export function setOscReferenceGroups(Groups: OscActionGroup[]) {
  OscReferenceGroups = Array.isArray(Groups) ? Groups : [];
}

export function FormatDebugTime(timestamp: number) {
  const date = new Date(Number(timestamp) || Date.now());
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  return `${hours}:${minutes}:${seconds}`;
}

export function RenderOscHttpDebugTerminal() {
  const $terminal = $('#OSC_HTTP_DEBUG_TERMINAL');
  if (!$terminal.length) return;

  if (!OscHttpDebugEntries.length) {
    $terminal.html(
      '<div class="osc-http-debug-empty">Send OSC or HTTP traffic to inspect requests.</div>'
    );
    return;
  }

  $terminal.html(
    OscHttpDebugEntries.map((entry) => {
      const stateClass = entry.valid ? 'is-valid' : 'is-invalid';
      const icon = entry.valid ? '&#10003;' : '&#10005;';
      const protocol = Safe(String(entry.protocol || '').toUpperCase());
      const summary = Safe(entry.summary || 'Unknown request');
      const detail = entry.detail
        ? `<span class="osc-http-debug-detail">${Safe(entry.detail)}</span>`
        : '';
      return `
		<div class="osc-http-debug-line ${stateClass}">
			<div class="osc-http-debug-status">${icon}</div>
			<div class="osc-http-debug-meta">[${Safe(FormatDebugTime(entry.timestamp))}] ${protocol}</div>
			<div class="osc-http-debug-text"><span class="osc-http-debug-summary">${summary}</span>${detail}</div>
		</div>
	`;
    }).join('')
  );

  const terminal = $terminal.get(0);
  if (terminal) terminal.scrollTop = terminal.scrollHeight;
}

export function AppendOscHttpDebugEntry(entry: OscHttpDebugEntry) {
  if (!OscHttpDebugModalOpen) return;
  OscHttpDebugEntries.push(entry);
  if (OscHttpDebugEntries.length > OSC_HTTP_DEBUG_MAX_LINES) {
    OscHttpDebugEntries = OscHttpDebugEntries.slice(-OSC_HTTP_DEBUG_MAX_LINES);
  }
  RenderOscHttpDebugTerminal();
}

/** (Re)renders the reference list for the currently-selected protocol from the
 *  cached action groups. Called on each backend push and on every toggle. */
export function RenderOscReference() {
  const $List = $('#OSC_ROUTE_LIST');
  if (!$List.length) return;

  const IntroNote =
    OscReferenceProtocol === 'OSC'
      ? 'Showing OSC message addresses. Use the toggle to view the HTTP API.'
      : 'Showing HTTP routes, served under the <code>/API</code> prefix. Use the toggle to view OSC addresses.';

  $List.html('');
  $List.append(`
		<div class="d-grid gap-2 p-2 rounded bg-ghost-light rounded-3">
			<div class="osc-reference-intro-head">
				<div class="fw-semibold">OSC/API Reference</div>
				${renderProtocolToggle(OscReferenceProtocol)}
			</div>
			<div class="text-muted small">${IntroNote}</div>
		</div>
	`);

  let CurrentSection = -1;
  for (const Group of OscReferenceGroups) {
    const Routes = OscReferenceProtocol === 'OSC' ? Group.OSC : Group.HTTP;
    if (!Array.isArray(Routes) || Routes.length === 0) continue;
    const GroupPath = (Routes[0] && Routes[0].Path) || '';
    const SectionIndex = getRouteSectionIndex(GroupPath);
    if (SectionIndex !== CurrentSection) {
      CurrentSection = SectionIndex;
      $List.append(
        `<div class="osc-route-section-header">${Safe(getRouteSectionTitle(GroupPath))}</div>`
      );
    }
    renderActionGroup($List, Group, OscReferenceProtocol);
  }
}

export async function OpenOSCDictionary() {
  await CloseAllModals();
  openModal('OSC_ROUTE_LIST_MODAL');
}

export async function OpenOscHttpDebugTerminal() {
  await CloseAllModals();
  openModal('OSC_HTTP_DEBUG_MODAL');
}

// --- Live client updates -------------------------------------------------------
//
// Each patch is merged into the client's one cached object straight away, so
// every reader sees current state, and the online/offline alert bookkeeping
// runs at once. The DOM work (tiles, the list search, open modals) is queued:
// see lib/tile-update-queue.ts for when it runs.
const TileUpdates = CreateTileUpdateQueue({
  RequestFrame: (Callback) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(Callback);
    else setTimeout(Callback, 16);
  },
  SetTimer: (Callback, Ms) => {
    setTimeout(Callback, Ms);
  },
  Now: () => performance.now(),
  Flush: (UUIDs) => {
    FlushClientTileUpdates(UUIDs).catch((err) => HandleNonFatalError('ClientPatches:Flush', err));
  },
});

export function HandleClientPatches(Patches: readonly ClientPatch[]): void {
  if (!IsArray(Patches)) return;
  for (const Patch of Patches) {
    try {
      ApplyLiveClientPatch(Patch);
    } catch (err) {
      HandleNonFatalError('ClientPatches:Apply', err);
    }
  }
  TileUpdates.Schedule();
}

function ApplyLiveClientPatch(Patch: ClientPatch): void {
  if (!Patch || typeof Patch.UUID !== 'string') return;
  const Client = GetCachedClient(Patch.UUID);
  // Not in the current list: a new client arrives with the full list push.
  if (!Client) return;
  ApplyClientPatch(Client, Patch);

  // Online transition handling: auto-dismiss any pending offline alerts when a
  // client comes back online. Offline transitions intentionally do not raise a
  // UI notification.
  const UUID = Patch.UUID;
  const Online = !!Client.Online;
  const prev = ClientOnlineState.get(UUID);
  if (typeof prev === 'boolean' && prev !== Online && Online) {
    try {
      let changed = false;
      for (const a of Alerts) {
        if (!a.dismissed && a.type === 'offline' && a.clientUUID === UUID) {
          a.dismissed = true;
          changed = true;
        }
      }
      if (changed) {
        UpdateAlertsIndicator();
        if (AlertsVisible) RenderAlerts();
      }
    } catch (err) {
      HandleNonFatalError('ClientUpdated:DismissOfflineAlert', err);
    }
  }
  ClientOnlineState.set(UUID, Online);
  TileUpdates.Mark(UUID, IsRoutinePatch(Patch));
}

async function FlushClientTileUpdates(UUIDs: string[]): Promise<void> {
  for (const UUID of UUIDs) {
    const Client = GetCachedClient(UUID);
    if (!Client) continue;
    try {
      UpdateClientTile(Client);
    } catch (err) {
      HandleNonFatalError('ClientUpdated:UpdateClientTile', err);
    }
  }
  RefreshListSearch();

  // Secondary views follow, once per frame rather than once per client.
  try {
    if ($('#SHOWTRAK_MODAL_UPDATE_MANAGER').hasClass('show')) RenderUpdateManagerClientList();
  } catch (err) {
    HandleNonFatalError('ClientUpdated:UpdateManagerCacheSync', err);
  }
  // If the Client Info modal is open for a changed client, refresh it.
  try {
    const OpenUUID = ClientInfoOpenUUID;
    if (OpenUUID && UUIDs.includes(OpenUUID) && $('#SHOWTRAK_CLIENT_INFO').hasClass('show')) {
      const Client = GetCachedClient(OpenUUID);
      if (Client) RenderClientInfoDetails(Client);
    }
  } catch (err) {
    HandleNonFatalError('ClientUpdated:RenderClientInfoDetails', err);
  }
  // If the shared status-timeline graph is showing a changed client, reload
  // its series live so the timeline and status card stay current.
  if (UUIDs.some((UUID) => IsMonitorHistoryContextFor('client', UUID))) {
    try {
      await LoadHistorySamplesForContext();
      RenderMonitoringHistoryModal();
    } catch (err) {
      HandleNonFatalError('ClientUpdated:RefreshClientHistory', err);
    }
  }
}

// Called by the bootstrap orchestrator in main.ts, never at import time.
// Wires the OSC/HTTP debug modal and registers every OSC-feed push handler;
// bodies unchanged from the former import-time subscriptions.
export function InitOscFeeds() {
  InitOscModals();

  window.API.Notify(async (Message, Type, Duration) => {
    Notify(Message, Type, Duration);
  });

  RegisterOscModalFeeds();

  // Live client changes. The server batches them (ClientPatches: per client,
  // only the fields that changed); a whole ClientUpdated is handled the same
  // way, as a patch that happens to carry every field.
  window.API.ClientPatches((Patches) => HandleClientPatches(Patches));
  window.API.ClientUpdated((Data) => HandleClientPatches([Data as unknown as ClientPatch]));

  RegisterMonitoringFeeds();
  RegisterShowListFeeds();
  RegisterDummyAndKioskFeeds();

  window.API.CreateShowTrakAlert(async (Payload) => {
    if (!Payload) return;
    AddAlert({
      type: 'warning',
      severity: Payload.Severity || 'info',
      title: Payload.Title || 'ShowTrak Alert',
      message: Payload.Message || '',
      clientUUID: Payload.UUID || null,
    });
  });
}

// The two OSC modals: their static headers, the debug terminal's open and
// close, and the reference's OSC/HTTP toggle.
function InitOscModals() {
  // Both OSC modals are top-level (title + close). Titles are static, so the
  // headers are built once here; the title ids are kept for aria-labelledby.
  $('#OSC_ROUTE_LIST_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: 'OSC/API Reference',
        titleId: 'OSC_ROUTE_LIST_MODAL_Label',
        onHelp: () => void OpenHelp(HELP_PAGES.OscReference),
        onClose: () => closeModal('OSC_ROUTE_LIST_MODAL'),
      }).$el
    );
  $('#OSC_HTTP_DEBUG_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: 'OSC/API Debug Terminal',
        titleId: 'OSC_HTTP_DEBUG_MODAL_Label',
        onHelp: () => void OpenHelp(HELP_PAGES.OscDebugTerminal),
        onClose: () => closeModal('OSC_HTTP_DEBUG_MODAL'),
      }).$el
    );

  $('#OSC_HTTP_DEBUG_MODAL')
    .off('shown.bs.modal.oschttpdebug hidden.bs.modal.oschttpdebug')
    .on('shown.bs.modal.oschttpdebug', () => {
      OscHttpDebugEntries = [];
      OscHttpDebugModalOpen = true;
      RenderOscHttpDebugTerminal();
    })
    .on('hidden.bs.modal.oschttpdebug', () => {
      OscHttpDebugModalOpen = false;
      OscHttpDebugEntries = [];
      RenderOscHttpDebugTerminal();
    });

  // Delegated so it survives the list being re-rendered on each toggle/push.
  $('#OSC_ROUTE_LIST')
    .off('click.oscprotocol')
    .on('click.oscprotocol', '.osc-protocol-toggle-btn', function () {
      const Protocol = $(this).attr('data-protocol') === 'HTTP' ? 'HTTP' : 'OSC';
      if (Protocol === OscReferenceProtocol) return;
      setOscReferenceProtocol(Protocol);
      RenderOscReference();
    });
}

// What the two OSC modals show: the debug terminal's traffic, and the route
// list the reference is built from.
function RegisterOscModalFeeds() {
  window.API.DebugTrafficEntry(async (Entry) => {
    AppendOscHttpDebugEntry({
      protocol: Entry && Entry.protocol ? Entry.protocol : 'unknown',
      timestamp: Entry && Entry.timestamp ? Entry.timestamp : Date.now(),
      valid: !!(Entry && Entry.valid),
      summary: Entry && Entry.summary ? Entry.summary : 'Unknown request',
      detail: Entry && Entry.detail ? Entry.detail : '',
    });
  });

  window.API.SetOSCList(async (Routes) => {
    setOscReferenceGroups(BuildOscActionGroups(Routes));
    RenderOscReference();
  });
}

function RegisterMonitoringFeeds() {
  // --- Monitoring Targets ---
  window.API.SetFullMonitoringTargetList(async (List) => {
    setMonitoringTargets(Array.isArray(List) ? List : []);
    // Re-render the full client+monitor view so monitors slot back into their groups.
    ScheduleFullRender();
    // An open Settings tab follows (a no-op for every monitor but the open one).
    for (const Target of MonitoringTargets) RefreshMonitorInfoEditor(Target);
    UpdateIdentifyStatusBanner();
  });

  window.API.MonitoringTargetUpdated(async (Target) => {
    if (!Target || !Target.TargetID) return;
    const idx = MonitoringTargets.findIndex((t) => t.TargetID === Target.TargetID);
    // A status update for a target we don't know about is not grounds to add it:
    // creation always follows up with a full list push, and a late update for a
    // deleted target would otherwise resurrect its tile until the next restart.
    if (idx === -1) return;
    const prev = MonitoringTargets[idx]!; // idx !== -1 guaranteed above
    MonitoringTargets[idx] = Target;
    // If a monitor changed groups, re-render. Otherwise update in place.
    if ((prev.GroupID || null) !== (Target.GroupID || null)) {
      ScheduleFullRender();
    } else {
      UpdateMonitoringTargetTile(Target);
      RefreshListSearch();
    }
    // Keep the open editor's per-check status list fresh, and a monitor's
    // Settings tab if that is what is open.
    RefreshMonitoringEditorIfOpen(Target.TargetID);
    RefreshMonitorInfoEditor(Target);
    // Keep the open check editor's "last response" debug panel fresh.
    RefreshMonitoringCheckDebugIfOpen(Target.TargetID);
    // If the history modal is showing this target, reload its series live.
    if (
      MonitorHistoryModalContext &&
      MonitorHistoryModalContext.type === 'target' &&
      Number(MonitorHistoryModalContext.id) === Number(Target.TargetID)
    ) {
      await LoadHistorySamplesForContext();
      RenderMonitoringHistoryModal();
    }
  });

  // Starred check actions. The list is small and changes only when the operator
  // stars one, so it is replaced wholesale; both surfaces that read it (the
  // monitor modal's stars and the right-click menu) rebuild from it on demand.
  window.API.SetFullMonitoringActionFavouriteList(async (List) => {
    setMonitoringActionFavourites(Array.isArray(List) ? List : []);
    // The open monitor modal draws a lit or unlit star per action, so it has to
    // redraw for the star the operator just pressed to change.
    RenderMonitoringHistoryModal();
  });
}

// The show-wide lists editors read from: alert rules, tags and show variables.
function RegisterShowListFeeds() {
  window.API.SetFullAlertRuleList(async (List) => {
    setAlertRulesCache(Array.isArray(List) ? List : []);
    // Rule summaries are phrased from the trigger catalog; without it every rule
    // would read "triggers" until the manager was next opened.
    await EnsureAlertCatalogsLoaded();
    RenderAlertRuleManagerList();
  });

  // --- Tags ---
  // Membership is a dynamic scope, so a tag edit can change the badges on any
  // tile in the show (a group added to a tag re-badges every machine in it).
  // There is no per-tile delta to apply, hence the full re-render.
  window.API.OnSetTagList(async (List) => {
    setTags(Array.isArray(List) ? List : []);
    ScheduleFullRender();
    // An editor's tag chips are written by this same push (a toggle round-trips
    // through the server), so an open picker has to redraw or it keeps showing
    // the state from before the click.
    RefreshTagPickerIfMounted();
    RefreshClientInfoTags();
    RefreshMonitorInfoTags();
    RefreshDummyInfoTags();
    RefreshFreeKioskInfoTags();
  });

  // --- Show Variables ---
  // The script editor's reference list and an open client's Variables tab both read
  // from this cache, so a rename or deletion made elsewhere (or by another
  // operator on the web UI) has to redraw them rather than leave stale names
  // that no longer resolve to anything.
  window.API.OnSetVariableList(async (List) => {
    setVariables(Array.isArray(List) ? List : []);
    RenderScriptEditorVariableList();
    await RefreshClientInfoVariables();
  });
}

function RegisterDummyAndKioskFeeds() {
  // --- Dummy Clients ---
  window.API.SetFullDummyClientList(async (List) => {
    setDummyClients(Array.isArray(List) ? List : []);
    // Re-render the full client+monitor view so dummies slot back into groups.
    ScheduleFullRender();
    // An open Settings tab follows (a no-op for every dummy but the open one).
    for (const Dummy of DummyClients) RefreshDummyInfoEditor(Dummy);
  });

  window.API.DummyClientUpdated(async (Dummy) => {
    if (!Dummy || !Dummy.UUID) return;
    const idx = DummyClients.findIndex((d) => d.UUID === Dummy.UUID);
    const prev = idx === -1 ? null : DummyClients[idx];
    if (idx === -1) {
      DummyClients.push(Dummy);
    } else {
      DummyClients[idx] = Dummy;
    }
    // If a dummy changed groups (or is new), re-render. Otherwise update in place.
    if (!prev || (prev.GroupID || null) !== (Dummy.GroupID || null)) {
      ScheduleFullRender();
    } else {
      UpdateDummyClientTile(Dummy);
      RefreshListSearch();
    }
    RefreshDummyInfoEditor(Dummy);
    if (IsMonitorHistoryContextFor('dummy', Dummy.UUID)) {
      await LoadHistorySamplesForContext();
      RenderMonitoringHistoryModal();
    }
  });

  window.API.SetFullFreeKioskTerminalList(async (List) => {
    setFreeKioskTerminals(Array.isArray(List) ? List : []);
    // Re-render the full list so terminals slot back into their groups.
    ScheduleFullRender();
  });

  window.API.FreeKioskTerminalUpdated(async (Terminal) => {
    if (!Terminal || !Terminal.UUID) return;
    const idx = FreeKioskTerminals.findIndex((k) => k.UUID === Terminal.UUID);
    const prev = idx === -1 ? null : FreeKioskTerminals[idx];
    if (idx === -1) {
      FreeKioskTerminals.push(Terminal);
    } else {
      FreeKioskTerminals[idx] = Terminal;
    }
    // A group change (or a new terminal) needs a full re-render; anything else
    // is an in-place patch, so a 30s poll does not rebuild the whole list.
    if (!prev || (prev.GroupID || null) !== (Terminal.GroupID || null)) {
      ScheduleFullRender();
    } else {
      UpdateFreeKioskTile(Terminal);
      RefreshListSearch();
    }
    // An open Settings tab follows real settings changes, not every poll.
    await RefreshFreeKioskInfoEditor(Terminal);
    if (IsMonitorHistoryContextFor('freekiosk', Terminal.UUID)) {
      await LoadHistorySamplesForContext();
      RenderMonitoringHistoryModal();
    }
  });
}
