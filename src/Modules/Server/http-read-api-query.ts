// The HTTP read API's plumbing (./http-read-api): the envelope every route
// answers in, reading the query string, and the options every list shares
// (sorting, paging, field selection and search).
import type { Request, Response } from 'express';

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
// Both lists cost time for every row, and this API asks for no login: a request line
// holds thousands of names, and sorting by them held up the whole server for seconds.
const MAX_SORT_FIELDS = 8;
// The widest row there is (a ShowTrak Client's) has about 90 fields.
const MAX_FIELDS = 100;

interface ListOptions {
  Sort: { Path: string; Desc: boolean }[];
  Limit: number | null;
  Offset: number;
  Fields: string[] | null;
}

/** A list of field names, refused when it is longer than any use of it. */
function FieldList(Q: Query, Key: string, Max: number): string[] {
  const Names = List(Q, Key);
  if (Names.length > Max) return BadQuery(Key, `${Key} takes at most ${Max} fields`);
  return Names;
}

function ReadListOptions(Q: Query): ListOptions {
  const Flip = Choice(Q, 'Order', ['asc', 'desc'] as const) === 'desc';
  const Sort = FieldList(Q, 'Sort', MAX_SORT_FIELDS).map((Raw) => {
    const Desc = Raw.startsWith('-');
    const Path = Desc || Raw.startsWith('+') ? Raw.slice(1) : Raw;
    if (!Path) return BadQuery('Sort');
    return { Path, Desc: Desc !== Flip };
  });
  const Fields = FieldList(Q, 'Fields', MAX_FIELDS);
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
  // Each row's values are looked up once, not again for every comparison.
  const Keyed = Rows.map((Item) => ({ Item, Values: Sort.map((Key) => Pick(Item, Key.Path)) }));
  Keyed.sort((A, B) => {
    for (const [Index, Key] of Sort.entries()) {
      const Result = CompareValues(A.Values[Index], B.Values[Index], Key.Desc);
      if (Result !== 0) return Result;
    }
    return 0;
  });
  return Keyed.map((Entry) => Entry.Item);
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
function Glob(Pattern: string): { test(Value: string): boolean } {
  const Parts = Pattern.toLowerCase().split('*');
  return {
    // Each part is searched for once, left to right: the time taken grows with
    // the length of the value, never with the number of stars. (A regular
    // expression built from the pattern can take hours over a few dozen.)
    test(Value: string): boolean {
      const Text = Value.toLowerCase();
      const First = Parts[0]!;
      if (Parts.length === 1) return Text === First;
      const Last = Parts[Parts.length - 1]!;
      if (!Text.startsWith(First)) return false;
      let At = First.length;
      for (const Part of Parts.slice(1, -1)) {
        const Found = Text.indexOf(Part, At);
        if (Found < 0) return false;
        At = Found + Part.length;
      }
      return Text.length - Last.length >= At && Text.endsWith(Last);
    },
  };
}

export {
  sendApiError,
  sendApiSuccess,
  ApiFailure,
  BadQuery,
  NotFound,
  Route,
  ReadQuery,
  One,
  List,
  Bool,
  Time,
  Duration,
  Choice,
  Choices,
  ReadListOptions,
  Pick,
  Project,
  Paginate,
  Matches,
  Glob,
};
export type { Query, Row };
