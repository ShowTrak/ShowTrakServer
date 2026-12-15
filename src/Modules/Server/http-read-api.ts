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
// is how many matched before Limit/Offset. Query keys are case-insensitive, and
// a filter that takes a list accepts commas (Status=ONLINE,DEGRADED) or the key
// repeated.
import type { Request, Response } from 'express';
import { Config } from '../Config';
import { Manager as ClientManager } from '../ClientManager';
import { Manager as GroupManager } from '../GroupManager';
import { Manager as TagManager } from '../TagManager';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as ScriptWhitelistManager } from '../ScriptWhitelistManager';
import { Manager as ModeManager } from '../ModeManager';
import { Manager as AlertsManager } from '../AlertsManager';
import { Manager as AdoptionManager } from '../AdoptionManager';
import { Manager as MonitoringTargetManager } from '../MonitoringTargetManager';
import { Manager as DummyClientManager } from '../DummyClientManager';
import { Manager as FreeKioskManager } from '../FreeKioskManager';
import {
  Manager as ScriptExecutionManager,
  ToPublicScriptExecution,
} from '../ScriptExecutionManager';
import { ScopeCoversEntity, type ScopeShape, type ScopeTag } from '../ScopeMatching';
import { GetHandler } from '../../main/handler-registry';
import { FormatClientVersionLabel, ToPublicGroup } from './serializers';
import type { GroupView } from '@showtrak/protocol';

// --- Envelope ---------------------------------------------------------------

function sendApiError(res: Response, httpStatus: number, code: string | number, message: unknown) {
  return res.status(httpStatus).json({
    Error: true,
    Code: code || httpStatus,
    Message: String(message || 'Request failed'),
  });
}

function sendApiSuccess(res: Response, response: unknown) {
  return res.json({
    Error: false,
    Response: response,
  });
}

/** A request the API refuses: thrown anywhere below, answered by Route(). */
class ApiFailure extends Error {
  constructor(
    readonly HttpStatus: number,
    readonly Code: string,
    message: string
  ) {
    super(message);
  }
}

/** A query value that cannot be read: 400 INVALID_QUERY_<KEY>. */
function BadQuery(Key: string, Message?: string): never {
  throw new ApiFailure(
    400,
    `INVALID_QUERY_${Key.toUpperCase()}`,
    Message || `Invalid ${Key} query`
  );
}

function NotFound(Code: string, Message: string): never {
  throw new ApiFailure(404, Code, Message);
}

type ReadHandler = (req: Request, res: Response) => Promise<{ Body: unknown; Detail: string }>;

// Wrap a handler with the shared envelope and the debug-traffic detail line.
function Route(Handler: ReadHandler) {
  return async (req: Request, res: Response) => {
    try {
      const { Body, Detail } = await Handler(req, res);
      res.locals.debugTrafficDetail = Detail;
      return sendApiSuccess(res, Body);
    } catch (Err) {
      if (Err instanceof ApiFailure) {
        res.locals.debugTrafficDetail = Err.message;
        return sendApiError(res, Err.HttpStatus, Err.Code, Err.message);
      }
      const Message = String((Err && (Err as { message?: unknown }).message) || Err);
      res.locals.debugTrafficDetail = Message;
      return sendApiError(res, 500, 'API_READ_FAILED', 'Failed to read the requested data');
    }
  };
}

// --- Query parsing ----------------------------------------------------------

/**
 * The query string with its keys lower-cased, each holding every raw value it
 * was given (a repeated key gives several). Express already parsed the string;
 * anything that is not a plain string (a nested object) is dropped.
 */
type Query = Map<string, string[]>;

function ReadQuery(req: Request): Query {
  const Out: Query = new Map();
  const Raw = (req && req.query && typeof req.query === 'object' ? req.query : {}) as Record<
    string,
    unknown
  >;
  for (const [Key, Value] of Object.entries(Raw)) {
    const Values = (Array.isArray(Value) ? Value : [Value])
      .filter((V) => typeof V === 'string' || typeof V === 'number')
      .map((V) => String(V));
    const Lower = Key.toLowerCase();
    Out.set(Lower, [...(Out.get(Lower) || []), ...Values]);
  }
  return Out;
}

/** One value, trimmed; '' when absent. Repeats are joined back with commas. */
function One(Q: Query, Key: string): string {
  return (Q.get(Key.toLowerCase()) || []).join(',').trim();
}

/** A comma/repeat list, trimmed, empties dropped. */
function List(Q: Query, Key: string): string[] {
  return (Q.get(Key.toLowerCase()) || [])
    .flatMap((V) => V.split(','))
    .map((V) => V.trim())
    .filter((V) => V.length > 0);
}

const TRUE_WORDS = new Set(['true', '1', 'yes', 'on']);
const FALSE_WORDS = new Set(['false', '0', 'no', 'off']);

function Bool(Q: Query, Key: string): boolean | null {
  const Raw = One(Q, Key).toLowerCase();
  if (!Raw) return null;
  if (TRUE_WORDS.has(Raw)) return true;
  if (FALSE_WORDS.has(Raw)) return false;
  return BadQuery(Key, `Invalid ${Key} query (use true or false)`);
}

function Int(Q: Query, Key: string, Min: number, Max: number): number | null {
  const Raw = One(Q, Key);
  if (!Raw) return null;
  if (!/^-?\d+$/.test(Raw)) return BadQuery(Key);
  const N = Number(Raw);
  if (N < Min || N > Max) return BadQuery(Key, `${Key} must be between ${Min} and ${Max}`);
  return N;
}

/** A moment: epoch milliseconds, or anything Date can parse (ISO 8601). */
function Time(Q: Query, Key: string): number | null {
  const Raw = One(Q, Key);
  if (!Raw) return null;
  const Ms = /^\d+$/.test(Raw) ? Number(Raw) : Date.parse(Raw);
  if (!Number.isFinite(Ms)) return BadQuery(Key, `Invalid ${Key} query (use epoch ms or ISO 8601)`);
  return Ms;
}

const DURATION_UNITS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
};

/** A duration: milliseconds, or a number with a unit (90s, 15m, 6h, 1d). */
function Duration(Q: Query, Key: string): number | null {
  const Raw = One(Q, Key).toLowerCase();
  if (!Raw) return null;
  const Match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(Raw);
  if (!Match) return BadQuery(Key, `Invalid ${Key} query (use ms, or a number with s, m, h or d)`);
  const Ms = Number(Match[1]) * DURATION_UNITS[Match[2] || 'ms']!;
  if (!(Ms > 0)) return BadQuery(Key);
  return Math.round(Ms);
}

/** One of a fixed set of words, case-insensitive; returns the canonical spelling. */
function Choice<T extends string>(Q: Query, Key: string, Allowed: readonly T[]): T | null {
  const Raw = One(Q, Key);
  if (!Raw) return null;
  const Found = Allowed.find((A) => A.toLowerCase() === Raw.toLowerCase());
  if (!Found) return BadQuery(Key, `Invalid ${Key} query (use ${Allowed.join(', ')})`);
  return Found;
}

function Choices<T extends string>(Q: Query, Key: string, Allowed: readonly T[]): T[] {
  return List(Q, Key).map((Raw) => {
    const Found = Allowed.find((A) => A.toLowerCase() === Raw.toLowerCase());
    if (!Found) return BadQuery(Key, `Invalid ${Key} query (use ${Allowed.join(', ')})`);
    return Found;
  });
}

// --- Shared list options ----------------------------------------------------

type Row = Record<string, unknown>;

const MAX_LIMIT = 10000;

interface ListOptions {
  Sort: { Path: string; Desc: boolean }[];
  Limit: number | null;
  Offset: number;
  Fields: string[] | null;
}

function ReadListOptions(Q: Query): ListOptions {
  const Flip = Choice(Q, 'Order', ['asc', 'desc'] as const) === 'desc';
  const Sort = List(Q, 'Sort').map((Raw) => {
    const Desc = Raw.startsWith('-');
    const Path = Desc || Raw.startsWith('+') ? Raw.slice(1) : Raw;
    if (!Path) return BadQuery('Sort');
    return { Path, Desc: Desc !== Flip };
  });
  const Fields = List(Q, 'Fields');
  return {
    Sort,
    Limit: Int(Q, 'Limit', 0, MAX_LIMIT),
    Offset: Int(Q, 'Offset', 0, Number.MAX_SAFE_INTEGER) ?? 0,
    Fields: Fields.length ? Fields : null,
  };
}

// Read a field by a case-insensitive, optionally dotted path (Timer.Start).
function Pick(Source: unknown, Path: string): unknown {
  let Current: unknown = Source;
  for (const Part of Path.split('.')) {
    if (!Current || typeof Current !== 'object') return undefined;
    const Obj = Current as Row;
    if (Object.prototype.hasOwnProperty.call(Obj, Part)) {
      Current = Obj[Part];
      continue;
    }
    const Lower = Part.toLowerCase();
    const Key = Object.keys(Obj).find((K) => K.toLowerCase() === Lower);
    Current = Key === undefined ? undefined : Obj[Key];
  }
  return Current;
}

const Collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// Missing values sort last whichever way the list is ordered.
function CompareValues(A: unknown, B: unknown, Desc: boolean): number {
  const AMissing = A === null || A === undefined || A === '';
  const BMissing = B === null || B === undefined || B === '';
  if (AMissing || BMissing) return AMissing === BMissing ? 0 : AMissing ? 1 : -1;
  let Result: number;
  if (typeof A === 'number' && typeof B === 'number') Result = A - B;
  else if (typeof A === 'boolean' && typeof B === 'boolean') Result = Number(A) - Number(B);
  else Result = Collator.compare(String(A), String(B));
  return Desc ? -Result : Result;
}

function SortRows<T>(Rows: T[], Sort: ListOptions['Sort']): T[] {
  if (!Sort.length) return Rows;
  return [...Rows].sort((A, B) => {
    for (const Key of Sort) {
      const Result = CompareValues(Pick(A, Key.Path), Pick(B, Key.Path), Key.Desc);
      if (Result !== 0) return Result;
    }
    return 0;
  });
}

// Keep only the named top-level fields (case-insensitive), plus any always kept.
function Project(Item: Row, Fields: string[] | null, AlwaysKeep: readonly string[] = []): Row {
  if (!Fields) return Item;
  const Wanted = new Set([...Fields, ...AlwaysKeep].map((F) => F.toLowerCase()));
  const Out: Row = {};
  for (const Key of Object.keys(Item)) {
    if (Wanted.has(Key.toLowerCase())) Out[Key] = Item[Key];
  }
  return Out;
}

interface Page<T> {
  Data: T[];
  Count: number;
  Total: number;
  Offset: number;
  Limit: number | null;
}

/** Sort, then slice out the requested page. */
function Paginate<T>(Rows: T[], Options: ListOptions): Page<T> {
  const Sorted = SortRows(Rows, Options.Sort);
  const End = Options.Limit === null ? undefined : Options.Offset + Options.Limit;
  const Data = Options.Offset || End !== undefined ? Sorted.slice(Options.Offset, End) : Sorted;
  return {
    Data,
    Count: Data.length,
    Total: Rows.length,
    Offset: Options.Offset,
    Limit: Options.Limit,
  };
}

/** True when any of the fields contains the text (case-insensitive). */
function Matches(Text: string, ...Fields: unknown[]): boolean {
  if (!Text) return true;
  const Needle = Text.toLowerCase();
  return Fields.some(
    (F) => F !== null && F !== undefined && String(F).toLowerCase().includes(Needle)
  );
}

/** A `*` wildcard pattern, case-insensitive, matched against the whole value. */
function Glob(Pattern: string): RegExp {
  const Escaped = Pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${Escaped}$`, 'i');
}

// --- Entities (clients, monitors, dummies, FreeKiosk terminals) -------------

type EntityType = 'Remote' | 'Monitoring' | 'Dummy' | 'FreeKiosk';
const STATUSES = ['ONLINE', 'DEGRADED', 'OFFLINE', 'IDLE'] as const;
type EntityStatus = (typeof STATUSES)[number];

/**
 * A listed entity as /API/Clients has always returned it: the source object
 * spread as is, plus Type and Status (and VersionLabel for a ShowTrak Client).
 * ScopedID is the one key every type answers to: the UUID, or monitor:<TargetID>
 * for a monitor, which is also how tag scopes name it.
 */
type Entity = Row & {
  Type: EntityType;
  ScopedID: string;
  Status: EntityStatus;
};

// The subset of fields the status projection reads from a listed entity.
interface StatusSource {
  Type?: unknown;
  State?: unknown;
  Online?: unknown;
  Degraded?: unknown;
}

function ComputeStatus(Entity: StatusSource, Type: EntityType): EntityStatus {
  if (Type === 'Dummy' && String((Entity && Entity.State) || '').toUpperCase() === 'IDLE') {
    return 'IDLE';
  }
  if (Entity && Entity.Online && Entity.Degraded) return 'DEGRADED';
  if (Entity && Entity.Online) return 'ONLINE';
  return 'OFFLINE';
}

function CanonicalType(Value: unknown): EntityType | null {
  const Normalized = String(Value || '')
    .trim()
    .toUpperCase();
  if (Normalized === 'REMOTE' || Normalized === 'CLIENT') return 'Remote';
  if (Normalized === 'MONITORING' || Normalized === 'MONITOR') return 'Monitoring';
  if (Normalized === 'DUMMY') return 'Dummy';
  if (Normalized === 'FREEKIOSK' || Normalized === 'KIOSK') return 'FreeKiosk';
  return null;
}

/** The slug an entity is addressed by (a dummy's is its DummyID). */
function EntitySlug(E: Row): string | null {
  const Slug = E.Slug ?? (E.Type === 'Dummy' ? E.DummyID : null);
  return Slug === null || Slug === undefined || Slug === '' ? null : String(Slug);
}

async function CollectEntities(): Promise<Entity[]> {
  const [ClientsErr, Clients] = await ClientManager.GetAll();
  if (ClientsErr) {
    throw new ApiFailure(500, 'REMOTE_CLIENTS_FETCH_FAILED', 'Failed to fetch remote clients');
  }
  // Credential-masked: the HTTP API is unauthenticated.
  const [TargetsErr, Targets] = await MonitoringTargetManager.GetAllRedacted();
  if (TargetsErr) {
    throw new ApiFailure(500, 'MONITORING_TARGETS_FETCH_FAILED', 'Failed to fetch monitors');
  }
  const [DummiesErr, Dummies] = await DummyClientManager.GetAll();
  if (DummiesErr) {
    throw new ApiFailure(500, 'DUMMY_CLIENTS_FETCH_FAILED', 'Failed to fetch dummy clients');
  }
  const [KiosksErr, Kiosks] = await FreeKioskManager.GetAll();
  if (KiosksErr) {
    throw new ApiFailure(
      500,
      'FREEKIOSK_TERMINALS_FETCH_FAILED',
      'Failed to fetch FreeKiosk terminals'
    );
  }

  const Remote = (Clients || []).map((Client): Entity => ({
    ...(Client as unknown as Row),
    Type: 'Remote',
    ScopedID: String(Client.UUID),
    VersionLabel: FormatClientVersionLabel(Client),
    Status: ComputeStatus(Client as StatusSource, 'Remote'),
  }));
  const Monitoring = (Targets || []).map((Target): Entity => ({
    ...(Target as unknown as Row),
    Type: 'Monitoring',
    ScopedID: `monitor:${Target.TargetID}`,
    OperatingSystem: '',
    Status: ComputeStatus(Target as StatusSource, 'Monitoring'),
  }));
  const Dummy = (Dummies || []).map((D): Entity => ({
    ...(D as unknown as Row),
    Type: 'Dummy',
    ScopedID: String(D.UUID),
    OperatingSystem: '',
    Status: ComputeStatus(D as StatusSource, 'Dummy'),
  }));
  // Listed read-only. Commands go through the POST /API/FreeKiosk routes, which
  // are bounded by the FreeKiosk command allowlist.
  const FreeKiosk = (Kiosks || []).map((K): Entity => ({
    ...(K as unknown as Row),
    Type: 'FreeKiosk',
    ScopedID: String(K.UUID),
    OperatingSystem: '',
    Status: ComputeStatus(K as StatusSource, 'FreeKiosk'),
  }));
  return [...Remote, ...Monitoring, ...Dummy, ...FreeKiosk];
}

/** An entity by ScopedID, UUID, TargetID-style `monitor:<id>` or slug. */
function FindEntity(Entities: Entity[], Key: string): Entity | null {
  const Trimmed = String(Key || '').trim();
  if (!Trimmed) return null;
  const Lower = Trimmed.toLowerCase();
  return (
    Entities.find((E) => E.ScopedID === Trimmed) ||
    Entities.find((E) => String(E.ScopedID).toLowerCase() === Lower) ||
    Entities.find((E) => (EntitySlug(E) || '').toLowerCase() === Lower) ||
    null
  );
}

const SUMMARY_FIELDS = [
  'Type',
  'ScopedID',
  'UUID',
  'TargetID',
  'Slug',
  'Nickname',
  'Hostname',
  'GroupID',
  'Status',
  'Online',
  'Degraded',
  'DegradedWarnings',
  'IP',
  'Address',
  'OperatingSystem',
  'Version',
  'VersionLabel',
  'LastSeen',
] as const;

function Summarise(E: Row): Row {
  const Out: Row = {};
  for (const Key of SUMMARY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(E, Key)) Out[Key] = E[Key];
  }
  if (E.Type === 'Dummy' && Out.Slug === undefined) Out.Slug = EntitySlug(E);
  return Out;
}

function StatusCounts(Entities: readonly Entity[]) {
  const Counts: Record<EntityStatus | 'Total', number> = {
    Total: Entities.length,
    ONLINE: 0,
    DEGRADED: 0,
    OFFLINE: 0,
    IDLE: 0,
  };
  for (const E of Entities) Counts[E.Status] += 1;
  return Counts;
}

// --- Groups and tags --------------------------------------------------------

async function LoadGroups(): Promise<GroupView[]> {
  const [Err, Groups] = await GroupManager.GetAll();
  if (Err) throw new ApiFailure(500, 'GROUPS_FETCH_FAILED', 'Failed to fetch groups');
  return (Groups || []).map((G) => ToPublicGroup(G as unknown as GroupView));
}

type TagRecord = ScopeTag & { TagID: number; Slug: string | null; Scope: ScopeShape };

async function LoadTags(): Promise<TagRecord[]> {
  const Tags = await TagManager.GetAllViews();
  return (Tags || []) as unknown as TagRecord[];
}

/** A group by slug or numeric GroupID. */
function FindGroup(Groups: GroupView[], Key: string): GroupView | null {
  const Trimmed = String(Key || '').trim();
  if (/^\d+$/.test(Trimmed)) {
    const ByID = Groups.find((G) => Number(G.GroupID) === Number(Trimmed));
    if (ByID) return ByID;
  }
  const Lower = Trimmed.toLowerCase();
  return Groups.find((G) => (G.Slug || '').toLowerCase() === Lower) || null;
}

/** A tag by slug or numeric TagID. */
function FindTag(Tags: TagRecord[], Key: string): TagRecord | null {
  const Trimmed = String(Key || '').trim();
  if (/^\d+$/.test(Trimmed)) {
    const ByID = Tags.find((T) => Number(T.TagID) === Number(Trimmed));
    if (ByID) return ByID;
  }
  const Lower = Trimmed.toLowerCase();
  return Tags.find((T) => (T.Slug || '').toLowerCase() === Lower) || null;
}

function EntityGroupID(E: Row): number | null {
  return E.GroupID === null || E.GroupID === undefined ? null : Number(E.GroupID);
}

function InTag(Tag: TagRecord, E: Entity, AllTags: TagRecord[]): boolean {
  return ScopeCoversEntity(Tag.Scope, { ScopedID: E.ScopedID, GroupID: EntityGroupID(E) }, AllTags);
}

function TagsOf(E: Entity, AllTags: TagRecord[]) {
  return AllTags.filter((T) => InTag(T, E, AllTags)).map((T) => ({ TagID: T.TagID, Slug: T.Slug }));
}

function GroupOf(E: Entity, Groups: GroupView[]) {
  const ID = EntityGroupID(E);
  if (ID === null) return null;
  const Group = Groups.find((G) => Number(G.GroupID) === ID);
  return Group ? { GroupID: Group.GroupID, Title: Group.Title, Slug: Group.Slug ?? null } : null;
}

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
    const Wanted = RawTags.map(
      (Raw) => FindTag(AllTags, Raw) || BadQuery('Tag', `Unknown tag "${Raw}"`)
    );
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
