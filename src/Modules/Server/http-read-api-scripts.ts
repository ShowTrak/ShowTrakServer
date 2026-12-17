// The HTTP read API's script routes (./http-read-api): the script catalogue,
// script executions, and the events integrated clients offer.
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as ScriptWhitelistManager } from '../ScriptWhitelistManager';
import {
  Manager as ScriptExecutionManager,
  ToPublicScriptExecution,
} from '../ScriptExecutionManager';
import { ScopeCoversEntity, type ScopeShape } from '../ScopeMatching';
import {
  BadQuery,
  Bool,
  Choices,
  List,
  Matches,
  NotFound,
  One,
  Paginate,
  Pick,
  Project,
  ReadListOptions,
  ReadQuery,
  Route,
  Time,
} from './http-read-api-query';
import type { Row } from './http-read-api-query';
import {
  CollectEntities,
  EntityGroupID,
  FindEntity,
  LoadTags,
  Summarise,
} from './http-read-api-entities';
import type { Entity, TagRecord } from './http-read-api-entities';

// --- GET /API/Scripts, /API/Scripts/:ID --------------------------------------

type CatalogScript = Row & { ID: string; Whitelist: ScopeShape | null };

async function LoadScripts(): Promise<CatalogScript[]> {
  const Catalog = (await ScriptManager.GetScripts()) || [];
  return (await ScriptWhitelistManager.DecorateCatalog(Catalog)) as unknown as CatalogScript[];
}

/** Whether a script may run on an entity: its whitelist, then its platforms. */
function ScriptRunsOn(Script: CatalogScript, E: Entity, AllTags: TagRecord[]): boolean {
  if (E.Type !== 'Remote') return false;
  const Scope = Script.Whitelist;
  if (
    Scope &&
    !Scope.Workspace &&
    !ScopeCoversEntity(Scope, { ScopedID: E.ScopedID, GroupID: EntityGroupID(E) }, AllTags)
  ) {
    return false;
  }
  const OS = String(E.OperatingSystem || '').toLowerCase();
  const Platforms = Array.isArray(Script.CompatiblePlatforms)
    ? (Script.CompatiblePlatforms as unknown[]).map((P) => String(P).toLowerCase())
    : [];
  // An unknown OS (or an integrated client) is not ruled out by platform.
  return !OS || OS === 'integrated' || Platforms.includes(OS);
}

const ScriptsListHandler = Route(async (req) => {
  const Q = ReadQuery(req);
  const Options = ReadListOptions(Q);
  const Search = One(Q, 'Search');
  const Platforms = List(Q, 'Platform').map((V) => V.toLowerCase());
  const Enabled = Bool(Q, 'Enabled');
  const Valid = Bool(Q, 'Valid');
  const Elevated = Bool(Q, 'Elevated');
  const ClientKey = One(Q, 'Client');

  let Runnable: ((S: CatalogScript) => boolean) | null = null;
  if (ClientKey) {
    const Entity = FindEntity(await CollectEntities(), ClientKey);
    if (!Entity) BadQuery('Client', `Unknown client "${ClientKey}"`);
    const AllTags = await LoadTags();
    Runnable = (S) => ScriptRunsOn(S, Entity, AllTags);
  }

  const Rows = (await LoadScripts()).filter((S) => {
    if (!Matches(Search, S.ID, S.Name, S.Description)) return false;
    if (Platforms.length) {
      const Has = Array.isArray(S.CompatiblePlatforms)
        ? (S.CompatiblePlatforms as unknown[]).map((P) => String(P).toLowerCase())
        : [];
      if (!Platforms.some((P) => Has.includes(P))) return false;
    }
    if (Enabled !== null && !!S.isEnabled !== Enabled) return false;
    if (Valid !== null && !!S.isValid !== Valid) return false;
    if (Elevated !== null && !!S.Elevated !== Elevated) return false;
    if (Runnable && !Runnable(S)) return false;
    return true;
  });
  const Page = Paginate(Rows, Options);
  return {
    Body: { ...Page, Data: Page.Data.map((S) => Project(S, Options.Fields)) },
    Detail: `Returned ${Page.Count} scripts`,
  };
});

const ScriptHandler = Route(async (req) => {
  const Key = String((req.params && req.params.ID) || '').trim();
  const Script = (await LoadScripts()).find((S) => S.ID.toLowerCase() === Key.toLowerCase());
  if (!Script) NotFound('SCRIPT_NOT_FOUND', `No script "${Key}"`);
  const AllTags = await LoadTags();
  const Clients = (await CollectEntities()).filter((E) => ScriptRunsOn(Script, E, AllTags));
  return {
    Body: { ...Script, Clients: Clients.map(Summarise) },
    Detail: `Returned script ${Script.ID}`,
  };
});

// --- GET /API/Executions, /API/Executions/:RequestID -------------------------

const EXECUTION_STATUSES = ['Pending', 'Failed', 'Completed'] as const;

async function LoadExecutions(): Promise<Row[]> {
  const Executions = (await ScriptExecutionManager.GetAllExecutions()) || [];
  return Executions.map((E) => ToPublicScriptExecution(E) as unknown as Row);
}

const ExecutionsListHandler = Route(async (req) => {
  const Q = ReadQuery(req);
  const Options = ReadListOptions(Q);
  const Statuses = new Set<string>(Choices(Q, 'Status', EXECUTION_STATUSES));
  const Scripts = new Set(List(Q, 'Script').map((V) => V.toLowerCase()));
  const Internal = Bool(Q, 'Internal');
  const Since = Time(Q, 'Since');
  const Until = Time(Q, 'Until');
  const Search = One(Q, 'Search');

  // Client= takes slugs as well as UUIDs; resolve them to UUIDs once.
  const ClientKeys = List(Q, 'Client');
  let ClientUUIDs: Set<string> | null = null;
  if (ClientKeys.length) {
    const Entities = await CollectEntities();
    ClientUUIDs = new Set(
      ClientKeys.map((Raw) => {
        const Found = FindEntity(Entities, Raw);
        return String(Found ? (Found.UUID ?? Found.ScopedID) : Raw).toLowerCase();
      })
    );
  }

  const Rows = (await LoadExecutions()).filter((X) => {
    const Client = (X.Client || {}) as Row;
    const Script = (X.Script || {}) as Row;
    const Started = Number(Pick(X, 'Timer.Start'));
    if (Statuses.size && !Statuses.has(String(X.Status))) return false;
    if (Scripts.size && !Scripts.has(String(Script.ID || '').toLowerCase())) return false;
    if (Internal !== null && !!X.Internal !== Internal) return false;
    if (ClientUUIDs && !ClientUUIDs.has(String(Client.UUID || '').toLowerCase())) return false;
    if (Since !== null && !(Started >= Since)) return false;
    if (Until !== null && !(Started <= Until)) return false;
    return Matches(
      Search,
      Script.Name,
      Script.ID,
      Client.Nickname,
      Client.Hostname,
      X.StatusText,
      X.Error
    );
  });
  const Page = Paginate(Rows, Options);
  return {
    Body: { ...Page, Data: Page.Data.map((X) => Project(X, Options.Fields)) },
    Detail: `Returned ${Page.Count} executions`,
  };
});

const ExecutionHandler = Route(async (req) => {
  const Key = String((req.params && req.params.RequestID) || '').trim();
  const Execution = (await LoadExecutions()).find((X) => String(X.RequestID) === Key);
  if (!Execution) NotFound('EXECUTION_NOT_FOUND', `No execution "${Key}"`);
  return { Body: Execution, Detail: `Returned execution ${Key}` };
});

// --- GET /API/Events -----------------------------------------------------------

// Integrated events (actions SDK-integrated clients declare), one row per event
// ID with the clients offering it: what /API/.../TriggerEvent/:EventID can fire.
const EventsListHandler = Route(async (req) => {
  const Q = ReadQuery(req);
  const Options = ReadListOptions(Q);
  const Search = One(Q, 'Search');
  const Online = Bool(Q, 'Online');
  const ClientKey = One(Q, 'Client');

  let Entities = (await CollectEntities()).filter(
    (E) => E.Type === 'Remote' && Array.isArray(E.IntegratedActions)
  );
  if (ClientKey) {
    const Found = FindEntity(Entities, ClientKey);
    if (!Found) BadQuery('Client', `Unknown integrated client "${ClientKey}"`);
    Entities = [Found];
  }
  if (Online !== null) Entities = Entities.filter((E) => !!E.Online === Online);

  const Events = new Map<string, Row & { Clients: Row[] }>();
  for (const E of Entities) {
    for (const Action of E.IntegratedActions as Row[]) {
      if (!Action || !Action.ID) continue;
      const ID = String(Action.ID);
      let Event = Events.get(ID);
      if (!Event) {
        Event = {
          ID,
          Label: Action.Label ?? ID,
          Icon: Action.Icon ?? null,
          ColourIndex: Action.ColourIndex ?? null,
          HasFeedback: !!Action.HasFeedback,
          Clients: [],
        };
        Events.set(ID, Event);
      }
      Event.Clients.push({
        UUID: E.UUID,
        Slug: E.Slug ?? null,
        Nickname: E.Nickname ?? null,
        Online: !!E.Online,
      });
    }
  }
  const Rows = [...Events.values()]
    .filter((Event) => Matches(Search, Event.ID, Event.Label))
    .map((Event) => ({
      ...Event,
      OnlineCount: Event.Clients.filter((C) => C.Online).length,
    }));
  const Page = Paginate(Rows as Row[], Options);
  return {
    Body: { ...Page, Data: Page.Data.map((Event) => Project(Event, Options.Fields)) },
    Detail: `Returned ${Page.Count} events`,
  };
});

export {
  EXECUTION_STATUSES,
  LoadScripts,
  LoadExecutions,
  ScriptsListHandler,
  ScriptHandler,
  ExecutionsListHandler,
  ExecutionHandler,
  EventsListHandler,
};
