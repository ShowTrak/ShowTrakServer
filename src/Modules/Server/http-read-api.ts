// Read-only HTTP API: every GET route under /API.
//
// The actions (WOL, scripts, events, FreeKiosk commands, shutdown) are the OSC
// routes mirrored as POST in ./index. This module is the other half: reading
// the show's state over plain HTTP, for dashboards, show-control scripts and
// anything else that would rather poll than hold an SDK connection open.
//
// What it publishes is bounded by what the HTTP API already published before
// it grew: the entity list (/API/Clients), and from there what an SDK holding
// an API key is pushed (groups, tags, the script catalogue, executions, mode,
// pending adoption) plus the history the client modals draw. It never reads
// settings (they hold the SDK API key and the workspace PIN), alert rules,
// variables, the audit log, remote devices or anything else a paired device
// has to authenticate for. Monitors are read through GetAllRedacted, so a
// check's credentials never leave the server.
//
// Every route answers in the API's one envelope ({ Error, Response } or
// { Error, Code, Message }). Lists share one set of options (Search, Sort,
// Order, Limit, Offset, Fields) and answer { Data, Count, Total, Offset, Limit }.
// Count is the number of rows in Data, as /API/Clients always answered; Total
// is how many matched before Limit/Offset. Sort takes at most 8 fields and Fields at
// most 100; a longer list is a 400. Query keys are case-insensitive, and
// a filter that takes a list accepts commas (Status=ONLINE,DEGRADED) or the key
// repeated.
//
// This file holds the route table, registered in order, and the smaller
// routes. The envelope, query parsing and list options are in
// ./http-read-api-query, the entities in ./http-read-api-entities, and the
// client and script routes in ./http-read-api-clients and ./http-read-api-scripts.
import type { Request, Response } from 'express';
import { Config } from '../Config';
import { Manager as ModeManager } from '../ModeManager';
import { Manager as AlertsManager } from '../AlertsManager';
import { Manager as AdoptionManager } from '../AdoptionManager';
import {
  Choice,
  Choices,
  List,
  Matches,
  NotFound,
  One,
  Paginate,
  Project,
  ReadListOptions,
  ReadQuery,
  Route,
  sendApiError,
  sendApiSuccess,
} from './http-read-api-query';
import type { Row } from './http-read-api-query';
import {
  CollectEntities,
  EntityGroupID,
  FindGroup,
  FindTag,
  InTag,
  LoadGroups,
  LoadTags,
  StatusCounts,
  Summarise,
} from './http-read-api-entities';
import type { Entity, EntityType } from './http-read-api-entities';
import {
  ClientHandler,
  ClientHistoryHandler,
  ClientsListHandler,
  HistoryOverviewHandler,
  VIEWS,
} from './http-read-api-clients';
import {
  EXECUTION_STATUSES,
  EventsListHandler,
  ExecutionHandler,
  ExecutionsListHandler,
  LoadExecutions,
  LoadScripts,
  ScriptHandler,
  ScriptsListHandler,
} from './http-read-api-scripts';

// --- GET /API/Groups, /API/Groups/:Key ---------------------------------------

const MEMBER_INCLUDES = ['Members'] as const;

function MemberRows(Members: Entity[], View: (typeof VIEWS)[number]): Row[] {
  return Members.map((E) => (View === 'Full' ? { ...E } : Summarise(E)));
}

const GroupsListHandler = Route(async (req) => {
  const Q = ReadQuery(req);
  const Options = ReadListOptions(Q);
  const Include = new Set(Choices(Q, 'Include', MEMBER_INCLUDES));
  const View = Choice(Q, 'View', VIEWS) || 'Summary';
  const Search = One(Q, 'Search');
  const Slugs = new Set(List(Q, 'Slug').map((V) => V.toLowerCase()));
  const Entities = await CollectEntities();

  const Rows = (await LoadGroups())
    .filter(
      (G) =>
        (!Slugs.size || Slugs.has((G.Slug || '').toLowerCase())) && Matches(Search, G.Title, G.Slug)
    )
    .map((G) => {
      const Members = Entities.filter((E) => EntityGroupID(E) === Number(G.GroupID));
      return {
        ...G,
        Counts: StatusCounts(Members),
        ...(Include.has('Members') ? { Members: MemberRows(Members, View) } : {}),
      } as Row;
    });
  const Page = Paginate(Rows, Options);
  // Entities in no group, so the counts add up to the whole show.
  const Ungrouped = StatusCounts(Entities.filter((E) => EntityGroupID(E) === null));
  return {
    Body: {
      ...Page,
      Data: Page.Data.map((G) => Project(G, Options.Fields, [...Include])),
      Ungrouped,
    },
    Detail: `Returned ${Page.Count} groups`,
  };
});

const GroupHandler = Route(async (req) => {
  const Q = ReadQuery(req);
  const Key = String((req.params && req.params.Key) || '');
  const Group = FindGroup(await LoadGroups(), Key);
  if (!Group) NotFound('GROUP_NOT_FOUND', `No group "${Key}"`);
  const Members = (await CollectEntities()).filter(
    (E) => EntityGroupID(E) === Number(Group.GroupID)
  );
  const View = Choice(Q, 'View', VIEWS) || 'Summary';
  return {
    Body: { ...Group, Counts: StatusCounts(Members), Members: MemberRows(Members, View) },
    Detail: `Returned group ${Group.Slug || Group.GroupID}`,
  };
});

// --- GET /API/Tags, /API/Tags/:Key -------------------------------------------

const TagsListHandler = Route(async (req) => {
  const Q = ReadQuery(req);
  const Options = ReadListOptions(Q);
  const Include = new Set(Choices(Q, 'Include', MEMBER_INCLUDES));
  const View = Choice(Q, 'View', VIEWS) || 'Summary';
  const Search = One(Q, 'Search');
  const Slugs = new Set(List(Q, 'Slug').map((V) => V.toLowerCase()));
  const [Entities, AllTags] = [await CollectEntities(), await LoadTags()];

  const Rows = AllTags.filter(
    (T) => (!Slugs.size || Slugs.has((T.Slug || '').toLowerCase())) && Matches(Search, T.Slug)
  ).map((T) => {
    const Members = Entities.filter((E) => InTag(T, E, AllTags));
    return {
      ...T,
      Counts: StatusCounts(Members),
      ...(Include.has('Members') ? { Members: MemberRows(Members, View) } : {}),
    } as Row;
  });
  const Page = Paginate(Rows, Options);
  return {
    Body: { ...Page, Data: Page.Data.map((T) => Project(T, Options.Fields, [...Include])) },
    Detail: `Returned ${Page.Count} tags`,
  };
});

const TagHandler = Route(async (req) => {
  const Q = ReadQuery(req);
  const Key = String((req.params && req.params.Key) || '');
  const AllTags = await LoadTags();
  const Tag = FindTag(AllTags, Key);
  if (!Tag) NotFound('TAG_NOT_FOUND', `No tag "${Key}"`);
  const Members = (await CollectEntities()).filter((E) => InTag(Tag, E, AllTags));
  const View = Choice(Q, 'View', VIEWS) || 'Summary';
  return {
    Body: { ...Tag, Counts: StatusCounts(Members), Members: MemberRows(Members, View) },
    Detail: `Returned tag ${Tag.Slug || Tag.TagID}`,
  };
});

// --- GET /API/Adoption -----------------------------------------------------------

const AdoptionListHandler = Route(async (req) => {
  const Q = ReadQuery(req);
  const Options = ReadListOptions(Q);
  const States = new Set<string>(Choices(Q, 'State', ['Pending', 'Adopting'] as const));
  const Search = One(Q, 'Search');
  const Rows = (AdoptionManager.GetClientsPendingAdoption() || [])
    .map((P): Row => ({
      State: P.State,
      UUID: P.UUID,
      Hostname: P.Hostname,
      Version: P.Version,
      IP: P.IP,
      Identifying: !!P.Identifying,
    }))
    .filter(
      (P) =>
        (!States.size || States.has(String(P.State))) &&
        Matches(Search, P.Hostname, P.IP, P.UUID, P.Version)
    );
  const Page = Paginate(Rows, Options);
  return {
    Body: { ...Page, Data: Page.Data.map((P) => Project(P, Options.Fields)) },
    Detail: `Returned ${Page.Count} devices pending adoption`,
  };
});

// --- GET /API/Status ---------------------------------------------------------------

const StartedAt = Date.now();

// One-call overview: what a dashboard header or a health probe wants.
const StatusHandler = Route(async () => {
  const Entities = await CollectEntities();
  const ByType: Record<EntityType, ReturnType<typeof StatusCounts>> = {
    Remote: StatusCounts(Entities.filter((E) => E.Type === 'Remote')),
    Monitoring: StatusCounts(Entities.filter((E) => E.Type === 'Monitoring')),
    Dummy: StatusCounts(Entities.filter((E) => E.Type === 'Dummy')),
    FreeKiosk: StatusCounts(Entities.filter((E) => E.Type === 'FreeKiosk')),
  };
  const Executions = await LoadExecutions();
  const ExecutionCounts = { Total: Executions.length, Pending: 0, Failed: 0, Completed: 0 };
  for (const X of Executions) {
    const Status = String(X.Status) as (typeof EXECUTION_STATUSES)[number];
    if (Status in ExecutionCounts) ExecutionCounts[Status] += 1;
  }
  const Scripts = await LoadScripts();
  return {
    Body: {
      Version: Config.Application.Version,
      Mode: ModeManager.Get(),
      AlertActionsEnabled: AlertsManager.GetActionsEnabled(),
      Time: Date.now(),
      StartedAt,
      UptimeSeconds: Math.round((Date.now() - StartedAt) / 1000),
      Clients: { ...StatusCounts(Entities), ByType },
      Groups: (await LoadGroups()).length,
      Tags: (await LoadTags()).length,
      Scripts: Scripts.length,
      PendingAdoption: (AdoptionManager.GetClientsPendingAdoption() || []).length,
      Executions: ExecutionCounts,
    },
    Detail: 'Server status',
  };
});

// --- Registration ------------------------------------------------------------------

interface RouteRegistrar {
  get(path: string, handler: (req: Request, res: Response) => unknown): unknown;
}

/**
 * Every GET route, for the reference the desktop and Web UI render. Kept next to
 * the registrations so a new route cannot be added without its documentation.
 */
const READ_ROUTES: {
  Path: string;
  Title: string;
  Handler: (req: Request, res: Response) => unknown;
}[] = [
  { Path: '/API/Status', Title: 'Server status summary', Handler: StatusHandler },
  {
    Path: '/API/Clients',
    Title: 'List clients, monitors, dummies and FreeKiosk terminals',
    Handler: ClientsListHandler,
  },
  { Path: '/API/Clients/:Key', Title: 'Get one client by slug or ID', Handler: ClientHandler },
  {
    Path: '/API/Clients/:Key/History',
    Title: 'Get a client history',
    Handler: ClientHistoryHandler,
  },
  { Path: '/API/History', Title: 'Status history overview', Handler: HistoryOverviewHandler },
  { Path: '/API/Groups', Title: 'List groups', Handler: GroupsListHandler },
  { Path: '/API/Groups/:Key', Title: 'Get one group and its members', Handler: GroupHandler },
  { Path: '/API/Tags', Title: 'List tags', Handler: TagsListHandler },
  { Path: '/API/Tags/:Key', Title: 'Get one tag and its members', Handler: TagHandler },
  { Path: '/API/Scripts', Title: 'List scripts', Handler: ScriptsListHandler },
  { Path: '/API/Scripts/:ID', Title: 'Get one script', Handler: ScriptHandler },
  { Path: '/API/Executions', Title: 'List script executions', Handler: ExecutionsListHandler },
  {
    Path: '/API/Executions/:RequestID',
    Title: 'Get one script execution',
    Handler: ExecutionHandler,
  },
  { Path: '/API/Events', Title: 'List integrated events', Handler: EventsListHandler },
  { Path: '/API/Adoption', Title: 'List devices pending adoption', Handler: AdoptionListHandler },
];

function RegisterReadRoutes(app: RouteRegistrar): void {
  for (const R of READ_ROUTES) app.get(R.Path, R.Handler);
}

export { RegisterReadRoutes, sendApiError, sendApiSuccess, READ_ROUTES };
