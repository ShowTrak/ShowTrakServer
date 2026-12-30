// The HTTP read API's client routes (./http-read-api): GET /API/Clients, one
// client, a client's history, and the status history overview.
import { GetHandler } from '../../main/handler-registry';
import {
  ApiFailure,
  BadQuery,
  Bool,
  Choice,
  Choices,
  Duration,
  Glob,
  List,
  Matches,
  NotFound,
  One,
  Paginate,
  Project,
  ReadListOptions,
  ReadQuery,
  Route,
} from './http-read-api-query';
import type { Query, Row } from './http-read-api-query';
import {
  CanonicalType,
  CollectEntities,
  EntityGroupID,
  EntitySlug,
  FindEntity,
  FindGroup,
  FindTag,
  GroupOf,
  InTag,
  LoadGroups,
  LoadTags,
  STATUSES,
  Summarise,
  TagsOf,
} from './http-read-api-entities';
import type { Entity, EntityType } from './http-read-api-entities';

// --- GET /API/Clients ---------------------------------------------------------

const ENTITY_INCLUDES = ['Tags', 'Group'] as const;
const VIEWS = ['Full', 'Summary'] as const;

// Build the entity filter from the query. Lookups (groups, tags) are only made
// when a filter needs them.
async function BuildEntityFilter(Q: Query): Promise<(E: Entity) => boolean> {
  const Tests: ((E: Entity) => boolean)[] = [];

  const RawTypes = List(Q, 'Type');
  if (RawTypes.length) {
    const Types = new Set(
      RawTypes.map((Raw) => CanonicalType(Raw) || BadQuery('Type', 'Invalid Type query'))
    );
    Tests.push((E) => Types.has(E.Type));
  }

  const RawStatuses = List(Q, 'Status');
  if (RawStatuses.length) {
    const Statuses = new Set(
      RawStatuses.map((Raw) => {
        const Upper = Raw.toUpperCase();
        return (STATUSES as readonly string[]).includes(Upper)
          ? Upper
          : BadQuery('Status', 'Invalid Status query');
      })
    );
    Tests.push((E) => Statuses.has(E.Status));
  }

  // GroupID: numeric IDs, or `none` for entities in no group. A numeric 0
  // matches no group too, as it always has (the comparison is numeric).
  const RawGroupIDs = List(Q, 'GroupID');
  if (RawGroupIDs.length) {
    let WantNone = false;
    const IDs = new Set<number>();
    for (const Raw of RawGroupIDs) {
      if (Raw.toLowerCase() === 'none') WantNone = true;
      else if (Number.isFinite(Number(Raw))) IDs.add(Number(Raw));
      else BadQuery('GroupID', 'Invalid GroupID query');
    }
    Tests.push((E) => (WantNone && EntityGroupID(E) === null) || IDs.has(Number(E.GroupID ?? 0)));
  }

  // Group: slugs (or IDs), or `none`.
  const RawGroups = List(Q, 'Group');
  if (RawGroups.length) {
    const Groups = await LoadGroups();
    let WantNone = false;
    const IDs = new Set<number>();
    for (const Raw of RawGroups) {
      if (Raw.toLowerCase() === 'none') {
        WantNone = true;
        continue;
      }
      const Group = FindGroup(Groups, Raw);
      if (!Group) BadQuery('Group', `Unknown group "${Raw}"`);
      IDs.add(Number(Group.GroupID));
    }
    Tests.push((E) => {
      const ID = EntityGroupID(E);
      return ID === null ? WantNone : IDs.has(ID);
    });
  }

  // Tag: slugs (or IDs). Tags nest, so membership is resolved against them all.
  // TagMode=All asks for entities carrying every tag listed instead of any.
  const RawTags = List(Q, 'Tag');
  if (RawTags.length) {
    const AllTags = await LoadTags();
    // Each tag once, however often it is named: every one is resolved for every entity.
    const Named = RawTags.map(
      (Raw) => FindTag(AllTags, Raw) || BadQuery('Tag', `Unknown tag "${Raw}"`)
    );
    const Wanted = [...new Set(Named)];
    const RequireAll = Choice(Q, 'TagMode', ['Any', 'All'] as const) === 'All';
    Tests.push((E) =>
      RequireAll
        ? Wanted.every((T) => InTag(T, E, AllTags))
        : Wanted.some((T) => InTag(T, E, AllTags))
    );
  }

  const OperatingSystems = new Set(List(Q, 'OperatingSystem').map((V) => V.toLowerCase()));
  if (OperatingSystems.size) {
    Tests.push((E) => OperatingSystems.has(String(E.OperatingSystem || '').toLowerCase()));
  }

  const Slugs = new Set(List(Q, 'Slug').map((V) => V.toLowerCase()));
  if (Slugs.size) Tests.push((E) => Slugs.has((EntitySlug(E) || '').toLowerCase()));

  const IDs = new Set(List(Q, 'UUID').map((V) => V.toLowerCase()));
  if (IDs.size) {
    Tests.push(
      (E) =>
        IDs.has(String(E.ScopedID).toLowerCase()) || IDs.has(String(E.UUID ?? '').toLowerCase())
    );
  }

  const IPs = List(Q, 'IP').map(Glob);
  if (IPs.length) {
    Tests.push((E) => {
      const IP = String(E.IP ?? E.Address ?? '');
      return !!IP && IPs.some((Pattern) => Pattern.test(IP));
    });
  }

  // Version: a prefix, so 3.31 matches 3.31.0 and 3.31.2. A leading v is ignored.
  const Versions = List(Q, 'Version').map((V) => V.replace(/^v\s*/i, '').toLowerCase());
  if (Versions.length) {
    Tests.push((E) => {
      const Version = String(E.Version || '')
        .replace(/^v\s*/i, '')
        .toLowerCase();
      return Versions.some((Prefix) => Version.startsWith(Prefix));
    });
  }

  for (const Flag of ['Online', 'Degraded', 'Integrated', 'Identifying', 'Unassigned'] as const) {
    const Wanted = Bool(Q, Flag);
    if (Wanted !== null) Tests.push((E) => !!E[Flag] === Wanted);
  }

  const Search = One(Q, 'Search');
  if (Search) {
    Tests.push((E) =>
      Matches(
        Search,
        E.Nickname,
        E.Hostname,
        EntitySlug(E),
        E.IP,
        E.Address,
        E.UUID,
        E.ScopedID,
        E.OperatingSystem,
        E.VersionLabel
      )
    );
  }

  return (E) => Tests.every((Test) => Test(E));
}

interface EntityShapeOptions {
  Include: Set<(typeof ENTITY_INCLUDES)[number]>;
  View: (typeof VIEWS)[number];
  Fields: string[] | null;
}

async function ShapeEntities(Rows: Entity[], Options: EntityShapeOptions): Promise<Row[]> {
  const Groups = Options.Include.has('Group') ? await LoadGroups() : [];
  const AllTags = Options.Include.has('Tags') ? await LoadTags() : [];
  return Rows.map((E) => {
    let Out: Row = Options.View === 'Summary' ? Summarise(E) : { ...E };
    if (Options.Include.has('Tags')) Out = { ...Out, Tags: TagsOf(E, AllTags) };
    if (Options.Include.has('Group')) Out = { ...Out, Group: GroupOf(E, Groups) };
    return Project(Out, Options.Fields, [...Options.Include]);
  });
}

function ReadEntityShape(Q: Query, Fields: string[] | null): EntityShapeOptions {
  return {
    Include: new Set(Choices(Q, 'Include', ENTITY_INCLUDES)),
    View: Choice(Q, 'View', VIEWS) || 'Full',
    Fields,
  };
}

const ClientsListHandler = Route(async (req) => {
  const Q = ReadQuery(req);
  const Options = ReadListOptions(Q);
  const Shape = ReadEntityShape(Q, Options.Fields);
  const Filter = await BuildEntityFilter(Q);
  const Matched = (await CollectEntities()).filter(Filter);
  const Page = Paginate(Matched, Options);
  const Data = await ShapeEntities(Page.Data, Shape);
  return {
    Body: { ...Page, Data },
    Detail: `Returned ${Data.length} entities`,
  };
});

const ClientHandler = Route(async (req) => {
  const Q = ReadQuery(req);
  const Key = String((req.params && req.params.Key) || '');
  const Entity = FindEntity(await CollectEntities(), Key);
  if (!Entity) NotFound('CLIENT_NOT_FOUND', `No client, monitor, dummy or terminal "${Key}"`);
  const Fields = List(Q, 'Fields');
  // A single entity always says which group and tags it is in.
  const [Data] = await ShapeEntities([Entity], {
    Include: new Set(ENTITY_INCLUDES),
    View: Choice(Q, 'View', VIEWS) || 'Full',
    Fields: Fields.length ? Fields : null,
  });
  return { Body: Data, Detail: `Returned ${Entity.ScopedID}` };
});

// --- GET /API/Clients/:Key/History -------------------------------------------

// Which IPC history reader answers each kind, per entity type. These are the
// same read-only handlers the client modals and ShowTrak Remote use.
const REMOTE_HISTORY: Record<string, string> = {
  Status: 'GetClientHistory',
  Vitals: 'GetClientVitalsHistory',
  Applications: 'GetClientApplicationHistory',
  USB: 'GetClientUSBHistory',
  Displays: 'GetClientDisplayHistory',
  Audio: 'GetClientAudioHistory',
  Network: 'GetClientNetworkHistory',
  Storage: 'GetClientStorageHistory',
  Services: 'GetClientServiceHistory',
  SystemChecks: 'GetClientSystemCheckHistory',
};

const HISTORY_KINDS: Record<EntityType, readonly string[]> = {
  Remote: Object.keys(REMOTE_HISTORY),
  Monitoring: ['Status'],
  Dummy: ['Status'],
  FreeKiosk: ['Status', 'Metrics'],
};

async function CallHistory(Channel: string, ...Args: unknown[]): Promise<unknown> {
  const Handler = GetHandler(Channel);
  if (typeof Handler !== 'function') {
    throw new ApiFailure(503, 'HISTORY_UNAVAILABLE', 'History is not available yet');
  }
  return Handler(null, ...Args);
}

function SamplesSince<T>(Samples: unknown, Cutoff: number | null): T[] {
  const List = Array.isArray(Samples) ? (Samples as T[]) : [];
  if (Cutoff === null) return List;
  return List.filter((S) => {
    const Ts = Number((S as { ts?: unknown } | null)?.ts);
    return !Number.isFinite(Ts) || Ts >= Cutoff;
  });
}

const ClientHistoryHandler = Route(async (req) => {
  const Q = ReadQuery(req);
  const Key = String((req.params && req.params.Key) || '');
  const Entity = FindEntity(await CollectEntities(), Key);
  if (!Entity) NotFound('CLIENT_NOT_FOUND', `No client, monitor, dummy or terminal "${Key}"`);

  const Kinds = HISTORY_KINDS[Entity.Type];
  const Kind = Choice(Q, 'Kind', Kinds) || 'Status';
  const WindowMs = Duration(Q, 'Window') ?? Duration(Q, 'WindowMs');
  const Cutoff = WindowMs === null ? null : Date.now() - WindowMs;

  let Data: unknown;
  if (Entity.Type === 'Remote') {
    const Channel = REMOTE_HISTORY[Kind]!;
    // Vitals keep their own short window and take no WindowMs; trim here.
    if (Kind === 'Vitals') {
      const Vitals = (await CallHistory(Channel, Entity.UUID)) as Record<string, unknown> | null;
      Data = {
        Cpu: SamplesSince(Vitals && Vitals.Cpu, Cutoff),
        Ram: SamplesSince(Vitals && Vitals.Ram, Cutoff),
      };
    } else {
      Data = await CallHistory(Channel, Entity.UUID, WindowMs ?? undefined);
    }
  } else if (Entity.Type === 'Dummy') {
    Data = await CallHistory('GetDummyClientHistory', Entity.UUID, WindowMs ?? undefined);
  } else if (Entity.Type === 'Monitoring') {
    // A monitor's history is kept per check. Check= narrows it to some of them
    // (by CheckID or name).
    const Wanted = List(Q, 'Check').map((V) => V.toLowerCase());
    const Checks = (Array.isArray(Entity.Checks) ? Entity.Checks : []) as Row[];
    const Selected = Wanted.length
      ? Checks.filter(
          (C) =>
            Wanted.includes(String(C.CheckID).toLowerCase()) ||
            Wanted.includes(String(C.Name || '').toLowerCase())
        )
      : Checks;
    const Out: Row[] = [];
    for (const Check of Selected) {
      Out.push({
        CheckID: Check.CheckID,
        Name: Check.Name ?? null,
        Method: Check.Method ?? null,
        Samples: await CallHistory(
          'GetMonitoringCheckHistory',
          Check.CheckID,
          WindowMs ?? undefined
        ),
      });
    }
    Data = Out;
  } else if (Kind === 'Metrics') {
    // Metrics= narrows to the named metric keys; all of them otherwise.
    const Series = await CallHistory('FreeKiosk:GetHistory', Entity.UUID, List(Q, 'Metrics'));
    Data = (Array.isArray(Series) ? (Series as Row[]) : []).map((S) => ({
      ...S,
      Samples: SamplesSince(S.Samples, Cutoff),
    }));
  } else {
    // A terminal's reachability is only kept for the overview's window.
    const Overview = (await CallHistory('GetStatusHistoryOverview')) as {
      Kiosks?: Record<string, unknown>;
    } | null;
    Data = SamplesSince(
      Overview && Overview.Kiosks && Overview.Kiosks[String(Entity.UUID)],
      Cutoff
    );
  }

  return {
    Body: {
      ScopedID: Entity.ScopedID,
      Type: Entity.Type,
      Kind,
      WindowMs,
      Data,
    },
    Detail: `History ${Kind} for ${Entity.ScopedID}`,
  };
});

// GET /API/History: the status overview the list view's history column draws
// (every client, dummy, check and terminal over the overview window).
const HistoryOverviewHandler = Route(async () => {
  return {
    Body: await CallHistory('GetStatusHistoryOverview'),
    Detail: 'Status history overview',
  };
});

export { VIEWS, ClientsListHandler, ClientHandler, ClientHistoryHandler, HistoryOverviewHandler };
