// The OSC/API reference's route data: the read-only HTTP routes the reference
// lists alongside the OSC actions, how routes are ordered and filed into
// sections, and how the OSC list pushed by the server becomes the reference's
// action groups (each action with its OSC and HTTP variants). Rendered by
// ./osc-feeds-reference and ./osc-feeds.
import type { OSCRoute } from '@showtrak/protocol';

/** Optional query-parameter descriptor attached to an HTTP route. */
export interface RouteQueryParam {
  Key?: string;
  Type?: string;
  Example?: string;
}

/** Structural view of an OSC/HTTP route as consumed by the reference renderer. */
export interface RouteDefinition {
  Protocol?: string;
  Methods?: string[] | string;
  Path?: string;
  Title?: string;
  QueryParams?: RouteQueryParam[];
  Values?: RouteValueList;
}

/** The fixed catalogue of values a route accepts (check actions, FreeKiosk commands). */
export interface RouteValueList {
  Param: string;
  Entries: { Value: string; Label: string; Note?: string }[];
}

/** A grouped action holding its OSC and HTTP route variants. */
export interface OscActionGroup {
  Title: string;
  OSC: RouteDefinition[];
  HTTP: RouteDefinition[];
}

// Options every GET list route takes (served by Server/http-read-api.ts).
const LIST_QUERY_PARAMS: RouteQueryParam[] = [
  { Key: 'Search', Type: 'string', Example: 'stage' },
  { Key: 'Sort', Type: 'field list (up to 8)', Example: 'Nickname | -LastSeen | Timer.Start' },
  { Key: 'Order', Type: 'enum', Example: 'asc | desc' },
  { Key: 'Limit', Type: 'number', Example: '50' },
  { Key: 'Offset', Type: 'number', Example: '100' },
  { Key: 'Fields', Type: 'field list (up to 100)', Example: 'Nickname,Status,IP' },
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
          'Status | Vitals | Applications | USB | Displays | Audio | Network | Storage | Services | SystemChecks | Metrics',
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

/** The reference's action groups for the OSC routes the server pushed: the
 *  read-only HTTP routes, an HTTP mirror of each OSC route and the OSC route
 *  itself, grouped by title, in section order and then path order. */
export function BuildOscActionGroups(Routes: OSCRoute[]): OscActionGroup[] {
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

  return SortedGroups;
}
