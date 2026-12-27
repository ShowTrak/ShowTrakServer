import { PruneSelection } from './selection';
import {
  AppMode,
  ClientInfoOpenUUID,
  Config,
  DummyClients,
  FreeKioskTerminals,
  GroupSelectableUUIDCache,
  GroupUUIDCache,
  MonitoringTargets,
  PendingAdoption,
  Selected,
  Settings,
  __LastClients,
  __LastGroups,
  setAllClients,
  setPendingAdoption,
  setScriptList,
  set__LastClients,
  set__LastGroups,
} from './state';
import { ClearClientTileRefs, RenderClientTile } from './client-list-tiles';
import {
  BuildGroupRenderOrder,
  BuildGroupSelectableIDs,
  BuildMergedTiles,
  GetGroupSpan,
  GetGroupTintHex,
  ParseGroupColumnCount,
  SelectGroupMembers,
  ShouldAnimateBars,
  ShouldRenderGroup,
  ShouldShowWelcomePanel,
  TruncateGroupLabel,
} from './lib/client-list-layout';
import type {
  ClientView,
  DummyClientView,
  FreeKioskTerminalView,
  GroupView,
  MonitoringTargetView,
} from '@showtrak/protocol';
import { InitExecutionPanelPush } from './client-list-executions';
import { HandleNonFatalError, Safe } from './utils';
import { RenderMonitoringTargetTile } from './monitoring';
import { initializeEditInteractions } from './dnd';
import { AddAlert, DismissAlert, PendingAdoptionAlerts } from './alerts-tray';
import { CloseAllModals } from './modals';
import {
  ConfirmationDialog,
  RenderClientInfoDetails,
  UpdateIdentifyStatusBanner,
} from './selection-init';
import { RenderDummyClientTile } from './dummy-clients';
import { RenderFreeKioskTile } from './freekiosk';
import {
  RenderListGroupHeaderCells,
  RenderListRowCells,
  RenderListTableHeader,
  SyncListView,
} from './list-view';
import { ApplyListSearch } from './list-filter';
import { SyncTileWidgets } from './tile-widgets';
import { IndexClients } from './lib/client-patches';

// Every client of the last full list, by UUID. The values are the list's own
// objects (shared with __LastClients and AllClients), so a live patch applied
// through here (see osc-feeds) is seen by every reader without a scan or copy.
let ClientsByUUID = new Map<string, ClientView>();

/** The merged live client for a UUID, if it is in the current list. */
export function GetCachedClient(UUID: string): ClientView | undefined {
  return ClientsByUUID.get(UUID);
}

// --- Frame scheduling ---------------------------------------------------------
//
// Several pushes each ask for a full list render at startup and on a show
// switch (the client list, monitors, dummies, kiosks, tags, settings). They are
// coalesced into one render per frame. While the window is hidden no frame
// comes, so a short timer stands in: the list must still be drawn before the
// window is first revealed, and full renders are rare enough that this costs
// nothing while minimised.
const HIDDEN_RENDER_DELAY_MS = 100;
let FullRenderPending = false;

function RunPendingFullRender(): void {
  if (!FullRenderPending) return;
  RenderFullClientAndMonitorList();
}

/** Render the full list at the next frame, once however often it is asked. */
export function ScheduleFullRender(): void {
  if (FullRenderPending) return;
  FullRenderPending = true;
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(RunPendingFullRender);
  setTimeout(RunPendingFullRender, HIDDEN_RENDER_DELAY_MS);
}

/** Render now if a render is pending (for callers that read the DOM after it). */
export function FlushFullRender(): void {
  RunPendingFullRender();
}

// Called by the bootstrap orchestrator in main.ts, never at import time.
export function InitClientList() {
  window.API.ShutdownRequested(async () => {
    await CloseAllModals();
    const Confirmation = await ConfirmationDialog('Are you sure you want to close ShowTrak?', {
      ConfirmLabel: 'Close ShowTrak',
    });
    if (!Confirmation) return;
    await window.API.Shutdown(true);
  });

  InitClientListPush();
  InitPendingAdoptionPush();

  window.API.USBDeviceAdded((Client) =>
    RefreshOpenClientInfo(Client, 'USBDeviceAdded:RefreshClientInfo')
  );
  window.API.USBDeviceRemoved((Client) =>
    RefreshOpenClientInfo(Client, 'USBDeviceRemoved:RefreshClientInfo')
  );
}

// A USB device came or went on a client.
async function RefreshOpenClientInfo(Client: ClientView, Context: string) {
  // If Client Info modal is open for this client, refresh its details
  try {
    const $modal = $('#SHOWTRAK_CLIENT_INFO');
    if (ClientInfoOpenUUID && ClientInfoOpenUUID === Client.UUID && $modal.hasClass('show')) {
      const fresh = await window.API.GetClient(Client.UUID);
      if (fresh) RenderClientInfoDetails(fresh);
    }
  } catch (e) {
    HandleNonFatalError(Context, e);
  }
}

// The status/layout rules now live in ./lib/client-list-layout (pure, tested).
// Re-exported here because the rest of the renderer imports them from this
// module; the definitions moved, the public surface did not.
export {
  GetClientStatusDisplayText,
  GetClientConnectionDisplayText,
  GetClientCompactStatusLabel,
  TruncateGroupLabel,
} from './lib/client-list-layout';

// Registers the script-execution / script-list / full-client-list push
// handlers. Bodies unchanged from the former import-time subscriptions.
function InitClientListPush() {
  InitExecutionPanelPush();

  window.API.SetScriptList(async (Scripts) => {
    setScriptList(Scripts);
    return;
  });

  window.API.SetFullClientList(async (Clients, Groups) => {
    // cache latest full lists
    const List = Array.isArray(Clients) ? Clients : [];
    set__LastClients(List);
    set__LastGroups(Array.isArray(Groups) ? Groups : []);
    // A copy of the array (callers may reorder it) holding the same objects.
    setAllClients(List.slice());
    ClientsByUUID = IndexClients(List);
    ScheduleFullRender();
  });
}

// Read the configured number of group layout columns (clamped 2-6, default 2).
export function GetGroupColumnCount() {
  return ParseGroupColumnCount(Settings);
}

// The client tile and its live updates live in client-list-tiles; re-exported
// because the rest of the renderer imports them from this module.
export { RenderClientTile, UpdateClientTile } from './client-list-tiles';

export function RenderFullClientAndMonitorList() {
  // This render satisfies any that was scheduled.
  FullRenderPending = false;
  const Clients = Array.isArray(__LastClients) ? __LastClients.slice() : [];
  if (typeof document !== 'undefined' && document.body) {
    document.body.classList.toggle('st-static-bars', !ShouldAnimateBars(Clients.length));
  }
  const Monitors = Array.isArray(MonitoringTargets) ? MonitoringTargets.slice() : [];
  const Dummies = Array.isArray(DummyClients) ? DummyClients.slice() : [];
  const Kiosks = Array.isArray(FreeKioskTerminals) ? FreeKioskTerminals.slice() : [];
  let Filler = '';

  // Appends the synthetic "No Group" bucket and pins it to the bottom.
  const Groups = BuildGroupRenderOrder(__LastGroups);
  const ColumnCount = GetGroupColumnCount();

  if (ShouldShowWelcomePanel(Groups.length, Clients, Monitors, Dummies, Kiosks)) {
    // The first list push can land before init has fetched the config; render
    // without the version rather than throwing out of the whole list render.
    const AppVersion = Config && Config.Application ? Config.Application.Version : null;
    Filler += `<div class="bg-ghost rounded m-3 mb-0 d-grid gap-0 gap-3 p-3">
            <h5 class="text-light mb-0">
                Welcome to ShowTrak Server${AppVersion ? ` v${Safe(AppVersion)}` : ''}
            </h5>
            <p class="text-light mb-0">
                You do not have any checks or clients configured yet. Discover clients on the network or set up monitoring checks.
            </p>
        </div>`;
  }

  // Groups are laid out on a fixed column grid. Full-width groups span every
  // column; the rest span their ColumnSpan (clamped to ColumnCount). Grid
  // auto-flow (non-dense) preserves strict group order and wraps a group onto a
  // new row, leaving a blank slot, when it cannot fit in the columns remaining
  // on the current row.
  // The list view's column headings: one row for the whole list, sticky.
  Filler += RenderListTableHeader();

  Filler += `<div class="group-column-grid" style="grid-template-columns: repeat(${ColumnCount}, minmax(0, 1fr));">`;

  for (const Group of Groups) {
    Filler += RenderGroupSection(Group, ColumnCount, Clients, Monitors, Dummies, Kiosks);
  }

  // Close the group column grid before appending non-group sections.
  Filler += `</div>`;

  // Append Pending Adoption section after groups, if any
  Filler += RenderPendingAdoptionSection();

  MountFullList(Filler);
}

// One group's title and drop zone with its tiles, or nothing when the group is
// not drawn. Its selection caches are refreshed either way.
function RenderGroupSection(
  Group: GroupView,
  ColumnCount: number,
  Clients: ClientView[],
  Monitors: MonitoringTargetView[],
  Dummies: DummyClientView[],
  Kiosks: FreeKioskTerminalView[]
): string {
  const { GroupID, Title } = Group;
  const FullGroupTitle = Title == null ? '' : String(Title);
  const GroupLabel = TruncateGroupLabel(FullGroupTitle);
  const GroupSpan = GetGroupSpan(Group, ColumnCount);
  const GroupTint = GetGroupTintHex(Group);
  const TintClass = GroupTint ? ' group-tinted' : '';
  const TintStyle = GroupTint ? ` style="--group-tint: ${Safe(GroupTint)};"` : '';
  const Members = SelectGroupMembers(GroupID, Clients, Monitors, Dummies, Kiosks);

  GroupUUIDCache.set(
    `${GroupID}`,
    Members.Clients.map((c) => c.UUID)
  );

  // Selection cache mirrors the tile data-uuid values so the group-title
  // button toggles every client type in the group (ShowTrak clients plus
  // prefixed monitor:/dummy:/kiosk: tiles), not just ShowTrak clients.
  GroupSelectableUUIDCache.set(`${GroupID}`, BuildGroupSelectableIDs(Members));

  if (!ShouldRenderGroup(GroupID, Members)) return '';

  // Merged and weight-ordered so a unified ordering set by drag/drop across
  // clients, monitors, dummies and FreeKiosk terminals is preserved.
  const Merged = BuildMergedTiles(Members);

  let Html = `<div class="d-flex justify-content-start group-column-item" data-flip-key="group:${GroupID}" style="grid-column: span ${GroupSpan};">
    <div class="GROUP_TITLE_CLICKABLE m-3 me-0 mb-0 rounded" data-groupid="${GroupID}" title="${Safe(FullGroupTitle)}" aria-label="${Safe(FullGroupTitle)}">
			<div class="d-flex align-items-center text-center h-100">
				<span class="GROUP_TITLE py-2">
          ${Safe(GroupLabel)}
				</span>
				${RenderListGroupHeaderCells()}
			</div>
		</div>
	<div class="bg-ghost rounded m-3 mb-0 d-flex flex-wrap justify-content-start align-items-center w-100 group-drop-zone${TintClass}"${TintStyle} data-groupid="${GroupID}">`;

  if (Merged.length == 0) {
    Html += `<div class="SHOWTRAK_PC_PLACEHOLDER w-100 p-3">
				<h5 class="text-muted mb-0">
					Empty Group
				</h5>
				<p class="text-muted mb-0">
					This group has no clients.
				</p>
			</div>`;
  } else {
    for (const Item of Merged) {
      if (Item.kind === 'client') {
        Html += RenderClientTile(Item.data);
      } else if (Item.kind === 'dummy') {
        Html += RenderDummyClientTile(Item.data);
      } else if (Item.kind === 'freekiosk') {
        Html += RenderFreeKioskTile(Item.data);
      } else {
        Html += RenderMonitoringTargetTile(Item.data);
      }
    }
  }

  Html += `</div></div>`;
  return Html;
}

// Put the rendered list on the page, then bring everything that hangs off its
// rows up to date.
function MountFullList(Filler: string) {
  // Animate structural changes (clients moving groups, groups reordering) by
  // capturing tile/group positions before the DOM is rebuilt and sliding them
  // to their new positions afterwards. Falls back to a plain render when the
  // helper is unavailable or reduced-motion is preferred.
  const ContentRoot = document.getElementById('APPLICATION_CONTENT');
  // The list's search is put back on the fresh rows before anything measures
  // them, so the reflow animation slides rows to where they actually end up.
  const Fill = () => {
    $('#APPLICATION_CONTENT').html(Filler);
    // Every tile is new; the cached element references are all stale.
    ClearClientTileRefs();
    try {
      ApplyListSearch();
    } catch (e) {
      HandleNonFatalError('RenderFullClientAndMonitorList:ApplyListSearch', e);
    }
  };
  if (
    ContentRoot &&
    window.ShowTrakFlip &&
    typeof window.ShowTrakFlip.AnimateReflow === 'function'
  ) {
    window.ShowTrakFlip.AnimateReflow(ContentRoot, Fill);
  } else {
    Fill();
  }
  // A row whose history was cached before this render already carries it; this
  // picks up any that were added or changed since.
  try {
    SyncListView();
  } catch (e) {
    HandleNonFatalError('RenderFullClientAndMonitorList:SyncListView', e);
  }
  PruneSelection();
  // Monitor tile widgets: fill the fresh rows from what has already streamed, and
  // open or close the tile meter stream for the monitors now on the dashboard.
  try {
    SyncTileWidgets();
  } catch (e) {
    HandleNonFatalError('RenderFullClientAndMonitorList:SyncTileWidgets', e);
  }
  // Initialize or teardown edit-mode interactions after render
  try {
    initializeEditInteractions();
  } catch (e) {
    HandleNonFatalError('RenderFullClientAndMonitorList:initializeEditInteractions', e);
  }
  UpdateIdentifyStatusBanner();
}

// Renderer receives live updates for devices pending adoption. Body unchanged
// from the former import-time subscription.
function InitPendingAdoptionPush() {
  window.API.SetDevicesPendingAdoption(async (Devices) => {
    const previous = Array.isArray(PendingAdoption) ? PendingAdoption : [];
    const next = Array.isArray(Devices) ? Devices : [];
    // Build fast lookup maps
    const prevMap = new Map(previous.map((d) => [d.UUID, d]));
    const nextMap = new Map(next.map((d) => [d.UUID, d]));

    // 1) Add alerts for newly available devices
    for (const dev of next) {
      const uuid = dev && dev.UUID;
      if (!uuid) continue;
      if (!prevMap.has(uuid) && !PendingAdoptionAlerts.has(uuid)) {
        const title = 'Device available for adoption';
        const msg = `${Safe(dev.Hostname || 'Unknown Host')} (${Safe(dev.IP || 'Unknown IP')})`;
        const id = AddAlert({
          type: 'adoption',
          severity: 'info',
          title,
          message: msg,
          clientUUID: uuid,
          iconHtml: '<i class="bi bi-person-plus"></i>',
        });
        PendingAdoptionAlerts.set(uuid, id);
      }
    }

    // 2) Auto-dismiss alerts for devices that are no longer pending (adopted/removed) or state changed to Adopting
    for (const dev of previous) {
      const uuid = dev && dev.UUID;
      if (!uuid) continue;
      const stillPending = nextMap.has(uuid);
      const now = nextMap.get(uuid) as
        { State?: string; status?: string; state?: string } | undefined;
      const status = now && (now.State || now.status || now.state);
      const shouldDismiss = !stillPending || String(status).toLowerCase() === 'adopting';
      if (shouldDismiss && PendingAdoptionAlerts.has(uuid)) {
        const alertId = PendingAdoptionAlerts.get(uuid);
        DismissAlert(alertId);
        PendingAdoptionAlerts.delete(uuid);
      }
    }

    setPendingAdoption(next);
    // If main content already rendered, update/insert the section in place
    try {
      if (AppMode !== 'EDIT') {
        const $existing = $('#PENDING_ADOPTION_SECTION');
        if ($existing.length) $existing.replaceWith('<div id="PENDING_ADOPTION_SECTION"></div>');
        UpdateIdentifyStatusBanner();
        return;
      }
      const html = RenderPendingAdoptionSection();
      const $existing = $('#PENDING_ADOPTION_SECTION');
      if ($existing.length) {
        $existing.replaceWith(html);
      } else {
        // If no section yet (e.g., first update before full list), append to content if present
        if ($('#APPLICATION_CONTENT').length) {
          $('#APPLICATION_CONTENT').append(html);
        }
      }
    } catch (e) {
      HandleNonFatalError('SetDevicesPendingAdoption:Render', e);
    }
    UpdateIdentifyStatusBanner();
  });
}

export function RenderPendingAdoptionSection() {
  try {
    if (AppMode !== 'EDIT') return '<div id="PENDING_ADOPTION_SECTION"></div>';
    const list = Array.isArray(PendingAdoption) ? PendingAdoption : [];
    if (!list.length) return '<div id="PENDING_ADOPTION_SECTION"></div>';
    let html = '';
    html += `<div id="PENDING_ADOPTION_SECTION" class="d-flex justify-content-start">`;
    html += `  <div class="GROUP_TITLE_CLICKABLE m-3 me-0 mb-0 rounded">`;
    html += `    <div class="d-flex align-items-center text-center h-100">`;
    html += `      <span class="GROUP_TITLE py-2">DISCOVER</span>`;
    html += `    </div>`;
    html += `  </div>`;
    html += `  <div class="bg-ghost rounded m-3 mb-0 d-flex flex-wrap justify-content-start align-items-center w-100 group-drop-zone">`;
    for (const dev of list) {
      const Hostname = dev && dev.Hostname ? dev.Hostname : 'Unknown Host';
      const IP = dev && dev.IP ? dev.IP : 'Unknown IP';
      const UUID = dev && dev.UUID ? dev.UUID : '';
      const IdentifyingClass = dev && dev.Identifying ? 'IDENTIFYING' : '';
      const SelectedClass = UUID && Selected.includes(UUID) ? 'SELECTED' : '';
      html += `
        <div class="SHOWTRAK_PC PENDING ${IdentifyingClass} ${SelectedClass}" data-uuid="${Safe(UUID)}">
          <h5 class="mb-0" data-type="PENDING_HOSTNAME" title="${Safe(Hostname)}">${Safe(
            Hostname
          )}</h5>
          <small class="text-sm text-light" data-type="PENDING_IP">${Safe(IP)}</small>
          <div class="d-grid" data-type="PENDING_ACTION">
            <button class="btn btn-sm btn-light SHOWTRAK_BTN_ROUNDED ADOPT_BTN" data-uuid="${Safe(
              UUID
            )}">Adopt</button>
          </div>
          ${RenderListRowCells(UUID, 'Discovered', { History: false })}
        </div>`;
    }
    html += `  </div>`;
    html += `</div>`;
    return html;
  } catch (e) {
    return '<div id="PENDING_ADOPTION_SECTION"></div>';
  }
}
