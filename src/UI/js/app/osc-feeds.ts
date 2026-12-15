import { closeModal, openModal } from './lib/modal';
import { buildModalHeader } from '@showtrak/protocol/ui/modal-header';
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

/** One line rendered in the OSC/HTTP debug terminal. */
interface OscHttpDebugEntry {
  protocol: string;
  timestamp: number;
  valid: boolean;
  summary: string;
  detail: string;
}

/** Optional query-parameter descriptor attached to an HTTP route. */
interface RouteQueryParam {
  Key?: string;
  Type?: string;
  Example?: string;
}

/** Structural view of an OSC/HTTP route as consumed by the reference renderer. */
interface RouteDefinition {
  Protocol?: string;
  Methods?: string[] | string;
  Path?: string;
  Title?: string;
  QueryParams?: RouteQueryParam[];
  Values?: RouteValueList;
}

/** The fixed catalogue of values a route accepts (check actions, FreeKiosk commands). */
interface RouteValueList {
  Param: string;
  Entries: { Value: string; Label: string; Note?: string }[];
}

/** A grouped action holding its OSC and HTTP route variants. */
interface OscActionGroup {
  Title: string;
  OSC: RouteDefinition[];
  HTTP: RouteDefinition[];
}

// Options every GET list route takes (served by Server/http-read-api.ts).
const LIST_QUERY_PARAMS: RouteQueryParam[] = [
  { Key: 'Search', Type: 'string', Example: 'stage' },
  { Key: 'Sort', Type: 'field list', Example: 'Nickname | -LastSeen | Timer.Start' },
  { Key: 'Order', Type: 'enum', Example: 'asc | desc' },
  { Key: 'Limit', Type: 'number', Example: '50' },
  { Key: 'Offset', Type: 'number', Example: '100' },
  { Key: 'Fields', Type: 'field list', Example: 'Nickname,Status,IP' },
];

// Read-only GET routes. Query keys are case-insensitive, and a list filter
// takes commas (Status=ONLINE,DEGRADED) or the key repeated.
export const HttpApiRoutes: RouteDefinition[] = [
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Status',
    Title: 'Server status: version, mode, counts by status and type',
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/History',
    Title: 'Status history overview for every client, dummy, check and terminal',
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Clients',
    Title: 'List Remote/Monitoring/Dummy entities using optional filters',
    QueryParams: [
      { Key: 'Type', Type: 'enum list', Example: 'Remote | Monitoring | Dummy | FreeKiosk' },
      { Key: 'Status', Type: 'enum list', Example: 'ONLINE | OFFLINE | DEGRADED | IDLE' },
      { Key: 'GroupID', Type: 'number list', Example: '1 | none' },
      { Key: 'Group', Type: 'slug list', Example: 'stage-left | none' },
      { Key: 'Tag', Type: 'slug list', Example: 'projectors' },
      { Key: 'TagMode', Type: 'enum', Example: 'Any | All' },
      { Key: 'OperatingSystem', Type: 'string list', Example: 'Windows | macOS | Linux' },
      { Key: 'Slug', Type: 'string list', Example: 'foh-pc' },
      { Key: 'UUID', Type: 'string list', Example: 'UUID | monitor:<TargetID>' },
      { Key: 'IP', Type: 'pattern list', Example: '10.0.1.*' },
      { Key: 'Version', Type: 'prefix list', Example: '3.31' },
      { Key: 'Online', Type: 'boolean', Example: 'true | false' },
      { Key: 'Degraded', Type: 'boolean', Example: 'true | false' },
      { Key: 'Integrated', Type: 'boolean', Example: 'true | false' },
      { Key: 'Identifying', Type: 'boolean', Example: 'true | false' },
      { Key: 'Unassigned', Type: 'boolean', Example: 'true | false' },
      { Key: 'Include', Type: 'enum list', Example: 'Tags,Group' },
      { Key: 'View', Type: 'enum', Example: 'Full | Summary' },
      ...LIST_QUERY_PARAMS,
    ],
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Clients/:Key',
    Title: 'Get one client, monitor, dummy or terminal by slug or ID',
    QueryParams: [
      { Key: 'View', Type: 'enum', Example: 'Full | Summary' },
      { Key: 'Fields', Type: 'field list', Example: 'Nickname,Status,Tags' },
    ],
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Clients/:Key/History',
    Title: 'Get the history of one client, monitor, dummy or terminal',
    QueryParams: [
      {
        Key: 'Kind',
        Type: 'enum',
        Example:
          'Status | Vitals | Applications | USB | Displays | Audio | Network | Storage | SystemChecks | Metrics',
      },
      { Key: 'Window', Type: 'duration', Example: '15m | 6h | 1d | 3600000' },
      { Key: 'Check', Type: 'list (monitors)', Example: '12 | Ping' },
      { Key: 'Metrics', Type: 'list (FreeKiosk)', Example: 'battery' },
    ],
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Groups',
    Title: 'List groups with status counts',
    QueryParams: [
      { Key: 'Slug', Type: 'string list', Example: 'stage-left' },
      { Key: 'Include', Type: 'enum', Example: 'Members' },
      { Key: 'View', Type: 'enum (members)', Example: 'Summary | Full' },
      ...LIST_QUERY_PARAMS,
    ],
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Groups/:Key',
    Title: 'Get one group with its members',
    QueryParams: [{ Key: 'View', Type: 'enum (members)', Example: 'Summary | Full' }],
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Tags',
    Title: 'List tags with status counts',
    QueryParams: [
      { Key: 'Slug', Type: 'string list', Example: 'projectors' },
      { Key: 'Include', Type: 'enum', Example: 'Members' },
      { Key: 'View', Type: 'enum (members)', Example: 'Summary | Full' },
      ...LIST_QUERY_PARAMS,
    ],
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Tags/:Key',
    Title: 'Get one tag with its members',
    QueryParams: [{ Key: 'View', Type: 'enum (members)', Example: 'Summary | Full' }],
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Scripts',
    Title: 'List scripts',
    QueryParams: [
      { Key: 'Client', Type: 'slug or UUID', Example: 'foh-pc' },
      { Key: 'Platform', Type: 'enum list', Example: 'Windows | macOS | Linux' },
      { Key: 'Enabled', Type: 'boolean', Example: 'true | false' },
      { Key: 'Valid', Type: 'boolean', Example: 'true | false' },
      { Key: 'Elevated', Type: 'boolean', Example: 'true | false' },
      ...LIST_QUERY_PARAMS,
    ],
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Scripts/:ID',
    Title: 'Get one script and the clients it can run on',
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Executions',
    Title: 'List script executions',
    QueryParams: [
      { Key: 'Status', Type: 'enum list', Example: 'Pending | Failed | Completed' },
      { Key: 'Client', Type: 'slug or UUID list', Example: 'foh-pc' },
      { Key: 'Script', Type: 'string list', Example: 'ScriptID' },
      { Key: 'Internal', Type: 'boolean', Example: 'true | false' },
      { Key: 'Since', Type: 'time', Example: '1765700000000 | 2026-12-14T18:00:00Z' },
      { Key: 'Until', Type: 'time', Example: '1765700000000 | 2026-12-14T23:00:00Z' },
      ...LIST_QUERY_PARAMS,
    ],
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Executions/:RequestID',
    Title: 'Get one script execution',
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Events',
    Title: 'List integrated events and the clients offering them',
    QueryParams: [
      { Key: 'Client', Type: 'slug or UUID', Example: 'qlab-mac' },
      { Key: 'Online', Type: 'boolean', Example: 'true | false' },
      ...LIST_QUERY_PARAMS,
    ],
  },
  {
    Protocol: 'HTTP',
    Methods: ['GET'],
    Path: '/API/Adoption',
    Title: 'List devices pending adoption',
    QueryParams: [
      { Key: 'State', Type: 'enum list', Example: 'Pending | Adopting' },
      ...LIST_QUERY_PARAMS,
    ],
  },
];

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

export function RenderRouteEntry($Container: JQuery, _Route: RouteDefinition) {
  return $Container;
}

export function normalizeMethods(Value: string[] | string | undefined) {
  if (Array.isArray(Value)) {
    return Value.map((Method) =>
      String(Method || '')
        .trim()
        .toUpperCase()
    ).filter((Method) => Method);
  }
  if (typeof Value === 'string') {
    return Value.split(',')
      .map((Method) => Method.trim().toUpperCase())
      .filter((Method) => Method);
  }
  return [];
}

export function formatRoutePath(PathValue: string | undefined) {
  let PathFiller = '';
  for (const Segment of String(PathValue || '')
    .split('/')
    .filter((s) => s.length > 0)) {
    PathFiller += `<span>/</span>`;
    if (Segment.startsWith(':')) {
      PathFiller += `<span class="text-info">[${Safe(Segment.substring(1))}]</span>`;
    } else {
      PathFiller += `<span>${Safe(Segment)}</span>`;
    }
  }
  return PathFiller || '<span>/</span>';
}

export function renderQueryRows(Route: RouteDefinition) {
  if (!Route || !Array.isArray(Route.QueryParams) || Route.QueryParams.length === 0) return '';
  const Header = `
    <div class="osc-route-query-grid osc-route-query-header">
      <span>Key</span>
      <span>Value Type</span>
      <span>Example</span>
    </div>
  `;
  const Rows = Route.QueryParams.map((Param) => {
    return `
      <div class="osc-route-query-grid osc-route-query-row">
        <span class="osc-route-query-key">?${Safe(Param.Key || '')}=</span>
        <span class="osc-route-query-type">${Safe(Param.Type || 'string')}</span>
        <span class="osc-route-query-example">${Safe(Param.Example || '')}</span>
      </div>
    `;
  }).join('');
  return `<div class="osc-route-query-wrap">${Header}${Rows}</div>`;
}

export function renderProtocolRows(Protocol: string, Routes: RouteDefinition[]) {
  const Items = Array.isArray(Routes) ? Routes : [];
  if (Items.length === 0) {
    return `<div class="osc-action-route-unavailable">Unavailable</div>`;
  }

  return Items.map((Route) => {
    const Methods = normalizeMethods(Route.Methods)
      .filter((Method) => Method !== 'OSC')
      .join(', ');
    const MethodLabel =
      Protocol === 'HTTP' && Methods
        ? `<div class="osc-action-route-methods">${Safe(Methods)}</div>`
        : '';
    const QueryRows = Protocol === 'HTTP' ? renderQueryRows(Route) : '';
    return `
        ${MethodLabel}
        <code class="osc-route-path">${formatRoutePath(Route.Path)}</code>
        ${QueryRows}
      `;
  }).join('');
}

/** Renders one action card for the selected protocol, or nothing if the action
 *  has no route for that protocol. */
export function renderActionGroup(
  $Container: JQuery,
  Group: OscActionGroup,
  Protocol: 'OSC' | 'HTTP'
) {
  const Routes = Protocol === 'OSC' ? Group.OSC : Group.HTTP;
  if (!Array.isArray(Routes) || Routes.length === 0) return;

  $Container.append(`
		<div class="d-grid gap-2 p-2 rounded bg-ghost rounded-3 osc-action-card">
			<div class="fw-semibold osc-action-title">${Safe(Group.Title || 'Untitled Route')}</div>
			${renderProtocolRows(Protocol, Routes)}
			${renderValueRows(Routes)}
		</div>
	`);
}

/** Lists every value a route accepts, when it declares a fixed catalogue. Both
 *  protocols carry the same list, so the first route that has one speaks for
 *  the card. */
export function renderValueRows(Routes: RouteDefinition[]) {
  const List = (Array.isArray(Routes) ? Routes : []).find(
    (Route) => Route && Route.Values && Array.isArray(Route.Values.Entries)
  )?.Values;
  if (!List || List.Entries.length === 0) return '';
  const Rows = List.Entries.map(
    (Entry) => `
      <div class="osc-route-value-row">
        <code class="osc-route-value">${Safe(Entry.Value)}</code>
        <span class="osc-route-value-label">${Safe(Entry.Label)}${
          Entry.Note ? `<span class="osc-route-value-note">${Safe(Entry.Note)}</span>` : ''
        }</span>
      </div>
    `
  ).join('');
  return `
    <div class="osc-route-query-wrap osc-route-value-wrap">
      <div class="osc-route-value-header">Accepted [${Safe(List.Param)}] values</div>
      ${Rows}
    </div>
  `;
}

/** Renders the OSC/HTTP segmented toggle shown at the top of the reference.
 *  Uses the shared `.st-segmented-toggle` look; `.osc-protocol-toggle-btn` is the
 *  click hook wired in InitOscFeeds. */
export function renderProtocolToggle(Active: 'OSC' | 'HTTP') {
  const Button = (Protocol: 'OSC' | 'HTTP') => {
    const IsActive = Active === Protocol;
    return `<button type="button" class="st-segmented-toggle-btn osc-protocol-toggle-btn${
      IsActive ? ' is-active' : ''
    }" data-protocol="${Protocol}" aria-pressed="${IsActive ? 'true' : 'false'}">${Protocol}</button>`;
  };
  return `<div class="st-segmented-toggle osc-protocol-toggle" role="group" aria-label="Protocol">${Button(
    'OSC'
  )}${Button('HTTP')}</div>`;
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

export function normalizeRouteForOrdering(PathValue: string | undefined) {
  const Stripped = String(PathValue || '').replace(/^\/(?:ShowTrak|API)(?=\/|$)/i, '');
  return Stripped.startsWith('/') ? Stripped : `/${Stripped}`;
}

export const ROUTE_DISPLAY_ORDER = [
  '/Clients',
  '/Clients/:Key',
  '/Clients/:Key/History',
  '/Shutdown',
  '/Shutdown/Force',
  '/Client/:Slug/WakeOnLAN',
  '/Client/:Slug/RunScript/:ScriptID',
  '/Dummy/:Slug/Heartbeat',
  '/Group/:Slug/WakeOnLAN',
  '/Group/:Slug/RunScript/:ScriptID',
  '/Tag/:Slug/WakeOnLAN',
  '/Tag/:Slug/RunScript/:ScriptID',
  '/All/WakeOnLAN',
  '/All/RunScript/:ScriptID',
];

export const ROUTE_SECTION_ORDER: Record<string, number> = {
  Status: 0,
  History: 1,
  Clients: 0,
  Shutdown: 10,
  Client: 20,
  Dummy: 30,
  Groups: 39,
  Group: 40,
  Tags: 44,
  Tag: 45,
  All: 50,
  Monitor: 60,
  FreeKiosk: 70,
  Scripts: 80,
  Executions: 81,
  Events: 82,
  Adoption: 90,
};

export function getLogicalRouteOrder(PathValue: string) {
  const NormalizedPath = normalizeRouteForOrdering(PathValue);
  const ExplicitIndex = ROUTE_DISPLAY_ORDER.indexOf(NormalizedPath);
  if (ExplicitIndex >= 0) return ExplicitIndex;

  const Segment = NormalizedPath.split('/').filter(Boolean)[0] || '';
  const SectionBase = Object.prototype.hasOwnProperty.call(ROUTE_SECTION_ORDER, Segment)
    ? ROUTE_SECTION_ORDER[Segment]! * 100 // hasOwnProperty checked above
    : 9000;
  return SectionBase;
}

/**
 * Display sections for the reference, in render order. Each section owns one or
 * more leading path segments; anything unmatched falls through to "Other".
 */
export const ROUTE_SECTIONS: { Title: string; Segments: string[] }[] = [
  { Title: 'Server', Segments: ['Status', 'History'] },
  { Title: 'Control', Segments: ['Shutdown'] },
  { Title: 'Clients', Segments: ['Clients', 'Client', 'Dummy'] },
  { Title: 'Tags', Segments: ['Tags', 'Tag'] },
  { Title: 'Groups', Segments: ['Groups', 'Group'] },
  { Title: 'All', Segments: ['All'] },
  { Title: 'Monitoring', Segments: ['Monitor'] },
  { Title: 'FreeKiosk', Segments: ['FreeKiosk'] },
  { Title: 'Scripts', Segments: ['Scripts', 'Executions', 'Events'] },
  { Title: 'Adoption', Segments: ['Adoption'] },
  { Title: 'Selections', Segments: ['Selection'] },
];

/** Section index for a route path; ROUTE_SECTIONS.length means "Other". */
export function getRouteSectionIndex(PathValue: string) {
  const Segment = (normalizeRouteForOrdering(PathValue).split('/').filter(Boolean)[0] || '')
    .trim()
    .toLowerCase();
  const Index = ROUTE_SECTIONS.findIndex((Section) =>
    Section.Segments.some((Owned) => Owned.toLowerCase() === Segment)
  );
  return Index === -1 ? ROUTE_SECTIONS.length : Index;
}

export function getRouteSectionTitle(PathValue: string) {
  const Index = getRouteSectionIndex(PathValue);
  return ROUTE_SECTIONS[Index] ? ROUTE_SECTIONS[Index].Title : 'Other';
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
// runs at once. The DOM work (tiles, the list search, open modals) waits for
// the next animation frame and runs once for everything that changed in
// between; while the window is hidden no frame comes, so none of it runs until
// there is something to see.
const PendingTileUpdates = new Set<string>();
let TileFlushScheduled = false;

function RequestFrame(Callback: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(Callback);
  else setTimeout(Callback, 16);
}

export function HandleClientPatches(Patches: readonly ClientPatch[]): void {
  if (!IsArray(Patches)) return;
  for (const Patch of Patches) {
    try {
      ApplyLiveClientPatch(Patch);
    } catch (err) {
      HandleNonFatalError('ClientPatches:Apply', err);
    }
  }
  if (PendingTileUpdates.size && !TileFlushScheduled) {
    TileFlushScheduled = true;
    RequestFrame(() => {
      FlushClientTileUpdates().catch((err) => HandleNonFatalError('ClientPatches:Flush', err));
    });
  }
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
  PendingTileUpdates.add(UUID);
}

async function FlushClientTileUpdates(): Promise<void> {
  TileFlushScheduled = false;
  const UUIDs = Array.from(PendingTileUpdates);
  PendingTileUpdates.clear();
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
  // Both OSC modals are top-level (title + close). Titles are static, so the
  // headers are built once here; the title ids are kept for aria-labelledby.
  $('#OSC_ROUTE_LIST_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: 'OSC/API Reference',
        titleId: 'OSC_ROUTE_LIST_MODAL_Label',
        onClose: () => closeModal('OSC_ROUTE_LIST_MODAL'),
      }).$el
    );
  $('#OSC_HTTP_DEBUG_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: 'OSC/API Debug Terminal',
        titleId: 'OSC_HTTP_DEBUG_MODAL_Label',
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

  window.API.Notify(async (Message, Type, Duration) => {
    Notify(Message, Type, Duration);
  });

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
    const MirroredHttpRoutes = (Array.isArray(Routes) ? Routes : []).map((Route) => {
      // Keep OSC labels unchanged, but mirror HTTP paths without OSC namespace prefixes.
      const NormalizedPath =
        String((Route && Route.Path) || '').replace(/^\/(?:ShowTrak|API)(?=\/|$)/i, '') || '/';
      const ApiPath = `/API${NormalizedPath === '/' ? '' : NormalizedPath}`;
      return {
        Protocol: 'HTTP',
        // Actions are POST-only on the server (a GET answers 405).
        Methods: ['POST'],
        Path: ApiPath,
        Title: Route.Title || `HTTP mirror for ${Route.Path}`,
        Values: Route.Values,
      };
    });

    const OscRoutes = (Array.isArray(Routes) ? Routes : []).map((Route) => ({
      Protocol: 'OSC',
      Methods: ['OSC'],
      Path: Route.Path,
      Title: Route.Title || Route.Path,
      Values: Route.Values,
    }));

    const UnifiedRoutes = [...HttpApiRoutes, ...MirroredHttpRoutes, ...OscRoutes];
    const ActionGroups = new Map<string, OscActionGroup>();

    for (const Route of UnifiedRoutes) {
      const Key = String(Route.Title || Route.Path || '')
        .trim()
        .toLowerCase();
      if (!ActionGroups.has(Key)) {
        ActionGroups.set(Key, {
          Title: Route.Title || Route.Path || '',
          OSC: [],
          HTTP: [],
        });
      }
      const Group = ActionGroups.get(Key)!;
      if (String(Route.Protocol || '').toUpperCase() === 'OSC') {
        Group.OSC.push(Route);
      } else {
        Group.HTTP.push(Route);
      }
    }

    const SortedGroups = Array.from(ActionGroups.values()).sort((A, B) => {
      const APath = (A.HTTP[0] && A.HTTP[0].Path) || (A.OSC[0] && A.OSC[0].Path) || '';
      const BPath = (B.HTTP[0] && B.HTTP[0].Path) || (B.OSC[0] && B.OSC[0].Path) || '';
      // Section first (Control, Clients, Tags, etc.), then the intra-section order.
      const ASection = getRouteSectionIndex(APath);
      const BSection = getRouteSectionIndex(BPath);
      if (ASection !== BSection) return ASection - BSection;
      const AOrder = getLogicalRouteOrder(APath);
      const BOrder = getLogicalRouteOrder(BPath);
      if (AOrder !== BOrder) return AOrder - BOrder;
      return normalizeRouteForOrdering(APath).localeCompare(normalizeRouteForOrdering(BPath));
    });

    for (const Group of SortedGroups) {
      Group.OSC.sort((A, B) => String(A.Path || '').localeCompare(String(B.Path || '')));
      Group.HTTP.sort((A, B) => String(A.Path || '').localeCompare(String(B.Path || '')));
    }

    setOscReferenceGroups(SortedGroups);
    RenderOscReference();
    return;
  });

  // Live client changes. The server batches them (ClientPatches: per client,
  // only the fields that changed); a whole ClientUpdated is handled the same
  // way, as a patch that happens to carry every field.
  window.API.ClientPatches((Patches) => HandleClientPatches(Patches));
  window.API.ClientUpdated((Data) => HandleClientPatches([Data as unknown as ClientPatch]));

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
