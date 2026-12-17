// The AJA device check's REST conversation (see aja-device.ts for the
// protocol): the bounded HTTP request, the caches, the login / session cookie
// handling and the one-probe status snapshot.
import crypto from 'crypto';
import http from 'http';
import { Manager as CacheManager } from '../CacheManager';
import { ResolveTimeoutMs } from './_blackmagic-shared';
import type { MonitoringTargetLike } from './types';
import { CachedLookup } from './_dns-cache';
import {
  DecodeAlarm,
  ParseDescriptors,
  ParseParamReply,
  type AjaAlarm,
  type AjaDescriptors,
  type AjaParam,
} from './_aja-device-protocol';

export const DEFAULT_PORT = 80;
// One parameter reply is ~100 bytes. desc.json is the whole descriptor table,
// which runs to megabytes on the larger products.
export const MAX_PARAM_BODY_BYTES = 64 * 1024;
const MAX_DESC_BODY_BYTES = 16 * 1024 * 1024;
// Bounds a device that reports a nonsense number of alarm parameters; the
// Timeout budget bounds the rest.
const MAX_ALARMS = 64;
const CONCURRENCY = 4;
// Descriptors only change with a firmware update. Re-reading them every tick
// would cost megabytes per probe, so they are kept for a while; a failed read
// is kept for less so a device that was booting is re-read soon.
const DESC_TTL_MS = 10 * 60 * 1000;
const DESC_FAILED_TTL_MS = 60 * 1000;
const SESSION_TTL_MS = 10 * 60 * 1000;

// --- Status parameters ------------------------------------------------------
//
// Only names with a public source. Each device answers a subset.
const STATUS_PARAMS = [
  // Companion aja-kipro (Ki Pro family).
  'eParamID_SysName',
  'eParamID_TransportState',
  'eParamID_CurrentClip',
  'eParamID_DisplayTimecode',
  // AJA REST docs (HELO chapter 03, Ki Pro chapter 06).
  'eParamID_ReplicatorRecordState',
  'eParamID_ReplicatorStreamState',
  'eParamID_MediaState',
  'eParamID_VideoInSelect',
  // Companion aja-kipro + aja-helo: percent of the current media still free.
  // The unit is Companion's reading (it appends "%"), not an AJA statement.
  'eParamID_CurrentMediaAvailable',
  // Companion aja-helo. The unit is not documented, so it is shown as reported.
  'eParamID_Temperature',
] as const;

type StatusParam = (typeof STATUS_PARAMS)[number];

// --- HTTP ---------------------------------------------------------------------

interface HttpReply {
  Status: number;
  Body: string;
  Headers: http.IncomingHttpHeaders;
  /** The body ran past the cap and was dropped. */
  TooLarge: boolean;
}

// A request that ran out its budget, as opposed to one the transport refused.
class ReplyTimeout extends Error {}

/**
 * One request bounded by `BudgetMs`. Rejects on transport failure. Uses the
 * lenient HTTP parser because Companion's Ki Pro module documents older Ki Pro
 * firmware sending headers Node's strict parser refuses
 * (HPE_UNEXPECTED_CONTENT_LENGTH).
 */
function HttpRequest(
  Address: string,
  Port: number,
  Method: 'GET' | 'POST',
  Path: string,
  BudgetMs: number,
  MaxBytes: number,
  Headers: Record<string, string> = {},
  Body?: string
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    let Settled = false;
    let Req: http.ClientRequest | null = null;
    const Finish = (Err: Error | null, Reply?: HttpReply) => {
      if (Settled) return;
      Settled = true;
      clearTimeout(Timer);
      if (Err) {
        try {
          Req?.destroy();
        } catch {
          // Already gone.
        }
        reject(Err);
      } else resolve(Reply as HttpReply);
    };
    const Timer = setTimeout(
      () => Finish(new ReplyTimeout(`No reply after ${Math.max(1, BudgetMs | 0)}ms`)),
      Math.max(1, BudgetMs | 0)
    );
    try {
      Req = http.request({
        host: Address,
        lookup: CachedLookup,
        port: Port,
        method: Method,
        path: Path,
        insecureHTTPParser: true,
        headers: {
          'User-Agent': 'ShowTrak-Monitoring/1.0',
          Accept: 'application/json, */*',
          Connection: 'close',
          ...(Body !== undefined
            ? {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': String(Buffer.byteLength(Body)),
              }
            : {}),
          ...Headers,
        },
      });
    } catch (Err) {
      Finish(Err instanceof Error ? Err : new Error(String(Err)));
      return;
    }
    Req.on('error', (Err) => Finish(Err));
    Req.on('response', (Res) => {
      const Chunks: Buffer[] = [];
      let Bytes = 0;
      let TooLarge = false;
      Res.on('data', (Chunk: Buffer) => {
        Bytes += Chunk.length;
        if (Bytes > MaxBytes) {
          TooLarge = true;
          Res.destroy();
          Finish(null, { Status: Res.statusCode || 0, Body: '', Headers: Res.headers, TooLarge });
          return;
        }
        Chunks.push(Chunk);
      });
      Res.on('end', () =>
        Finish(null, {
          Status: Res.statusCode || 0,
          Body: Buffer.concat(Chunks).toString('utf8'),
          Headers: Res.headers,
          TooLarge,
        })
      );
      Res.on('error', (Err) => Finish(Err));
    });
    Req.end(Body);
  });
}

// --- Caches -------------------------------------------------------------------

// Several checks on one device (alarms, recording, media) share one snapshot
// per tick.
export const SNAPSHOT_CACHE = CacheManager.GetBucket('MonitoringMethods:AjaDevice', {
  defaultTtlMs: 1000,
  maxEntries: 500,
});
export const DESC_CACHE = CacheManager.GetBucket('MonitoringMethods:AjaDevice:Descriptors', {
  defaultTtlMs: DESC_TTL_MS,
  maxEntries: 500,
});
export const SESSION_CACHE = CacheManager.GetBucket('MonitoringMethods:AjaDevice:Session', {
  defaultTtlMs: SESSION_TTL_MS,
  maxEntries: 500,
});

export const HostKey = (Address: string, Port: number) => `${Address.toLowerCase()}|${Port}`;
export const PasswordKey = (Password: string) =>
  crypto.createHash('sha256').update(Password).digest('hex').slice(0, 16);

// --- One-probe status snapshot ----------------------------------------------

export interface AjaSnapshot {
  Reachable: boolean;
  Error?: string;
  LatencyMs?: number;
  /** A parameter reply or descriptor table proved this is an AJA REST device. */
  IsAja: boolean;
  /** A password is configured and the device refused it. */
  AuthFailed: boolean;
  /** The device asked for a login and no password is configured. */
  AuthRequired: boolean;
  /** desc.json was read (from cache or now); false = every status param was tried blind. */
  HaveDescriptors: boolean;
  Params: Partial<Record<StatusParam, AjaParam>>;
  Alarms: AjaAlarm[];
  /** Which step the budget ran out in, when it did. */
  Incomplete: string | null;
}

function EmptySnapshot(): AjaSnapshot {
  return {
    Reachable: false,
    IsAja: false,
    AuthFailed: false,
    AuthRequired: false,
    HaveDescriptors: false,
    Params: {},
    Alarms: [],
    Incomplete: null,
  };
}

const IsAuthStatus = (Status: number) => Status === 401 || Status === 403 || Status === 404;

// One REST conversation with the device: the login, the cached session cookie
// and the one re-login on an expired session. Shared by the probe and the
// actions so both honour the same password.
export function CreateAjaClient(Address: string, Port: number, Password: string, Deadline: number) {
  // Set once a request bounded by the deadline itself times out. A timer can
  // fire a millisecond before Date.now() reaches the deadline, and the probe
  // must still see the budget as spent or it reports a cut-short read as whole.
  let Expired = false;
  const Remaining = () => (Expired ? 0 : Deadline - Date.now());
  const State = {
    Reachable: false,
    AuthFailed: false,
    LastError: '',
    FirstReplyAt: null as number | null,
  };
  const SessionKey = `${HostKey(Address, Port)}|${PasswordKey(Password)}`;
  let Cookie = Password ? (SESSION_CACHE.Get(SessionKey) as string | undefined) || '' : '';

  // Every request goes through here so the first reply marks the device
  // reachable and transport errors are remembered for the offline message.
  const Send = async (
    Method: 'GET' | 'POST',
    Path: string,
    MaxBytes: number,
    BudgetCapMs = Infinity,
    Body?: string
  ): Promise<HttpReply | null> => {
    const UntilDeadline = Remaining();
    const Left = Math.min(UntilDeadline, BudgetCapMs);
    if (Left <= 0) return null;
    try {
      const Reply = await HttpRequest(
        Address,
        Port,
        Method,
        Path,
        Left,
        MaxBytes,
        Cookie ? { Cookie } : {},
        Body
      );
      if (State.FirstReplyAt === null) State.FirstReplyAt = Date.now();
      State.Reachable = true;
      return Reply;
    } catch (Err) {
      if (Err instanceof ReplyTimeout && Left === UntilDeadline) Expired = true;
      State.LastError = Err instanceof Error ? Err.message : String(Err);
      return null;
    }
  };

  const Login = async (): Promise<boolean> => {
    const Reply = await Send(
      'POST',
      '/authenticator/login',
      MAX_PARAM_BODY_BYTES,
      Infinity,
      `password_provided=${encodeURIComponent(Password)}`
    );
    if (!Reply) return false;
    let Ok = false;
    try {
      Ok = (JSON.parse(Reply.Body) as Record<string, unknown>).login === 'success';
    } catch {
      Ok = false;
    }
    const SetCookie = Reply.Headers['set-cookie'];
    const First = Array.isArray(SetCookie) ? SetCookie[0] : SetCookie;
    if (!Ok || !First) {
      State.AuthFailed = true;
      return false;
    }
    // Only `name=value` goes back; attributes such as `path=/` are not part of a Cookie header.
    Cookie = String(First).split(';')[0] || '';
    SESSION_CACHE.Set(SessionKey, Cookie, SESSION_TTL_MS);
    return true;
  };

  // Log in first when a password is set and no session is cached. False when
  // that login failed (State says whether it was refused or unanswered).
  const Start = async (): Promise<boolean> => {
    if (!Password || Cookie) return true;
    return Login();
  };

  // A GET that re-logs in once when a cached session has expired.
  let Relogged = false;
  const Get = async (Path: string, MaxBytes: number, CapMs = Infinity) => {
    let Reply = await Send('GET', Path, MaxBytes, CapMs);
    if (Reply && IsAuthStatus(Reply.Status) && Password && !Relogged && !State.AuthFailed) {
      Relogged = true;
      SESSION_CACHE.Delete(SessionKey);
      Cookie = '';
      if (await Login()) Reply = await Send('GET', Path, MaxBytes, CapMs);
    }
    return Reply;
  };

  return { State, Start, Get, Remaining };
}

export async function QueryAja(
  Address: string,
  Port: number,
  Password: string,
  TimeoutMs: number
): Promise<AjaSnapshot> {
  const BudgetMs = Math.max(500, TimeoutMs | 0);
  const Started = Date.now();
  const Client = CreateAjaClient(Address, Port, Password, Started + BudgetMs);
  const { Get, Remaining } = Client;
  const Snap = EmptySnapshot();
  const Key = HostKey(Address, Port);

  const Finish = (): AjaSnapshot => {
    Snap.Reachable = Client.State.Reachable;
    Snap.AuthFailed = Client.State.AuthFailed;
    if (!Snap.Reachable) {
      return {
        ...Snap,
        Error: Client.State.LastError || `No reply from the AJA device after ${BudgetMs}ms`,
      };
    }
    return { ...Snap, LatencyMs: (Client.State.FirstReplyAt ?? Date.now()) - Started };
  };

  if (!(await Client.Start())) return Finish();

  // 1. Descriptors (cached). Capped at half the budget so a slow, huge
  //    desc.json on the first tick still leaves time for the status reads.
  let Desc = DESC_CACHE.Get(Key) as AjaDescriptors | 'missing' | null;
  if (!Desc) {
    const Reply = await Get('/desc.json', MAX_DESC_BODY_BYTES, BudgetMs / 2);
    const Parsed =
      Reply && Reply.Status === 200 && !Reply.TooLarge ? ParseDescriptors(Reply.Body) : null;
    if (Parsed) {
      Desc = Parsed;
      DESC_CACHE.Set(Key, Parsed, DESC_TTL_MS);
    } else if (Reply && !IsAuthStatus(Reply.Status)) {
      // Answered, but no usable table: remember for a while and read blind.
      Desc = 'missing';
      DESC_CACHE.Set(Key, 'missing', DESC_FAILED_TTL_MS);
    }
  }
  const Descriptors = Desc && Desc !== 'missing' ? Desc : null;
  Snap.HaveDescriptors = !!Descriptors;
  if (Descriptors) Snap.IsAja = true;

  // 2. Status parameters, then 3. alarms, a few at a time.
  const Wanted = STATUS_PARAMS.filter((P) => !Descriptors || Descriptors.Params.has(P));
  const AlarmIds = Descriptors ? Descriptors.Alarms.slice(0, MAX_ALARMS) : [];
  let AuthBlocked = false;

  const ReadParam = async (Param: string): Promise<AjaParam | null> => {
    const Reply = await Get(
      `/config?action=get&paramid=${encodeURIComponent(Param)}`,
      MAX_PARAM_BODY_BYTES
    );
    if (!Reply) return null;
    // 401 / 403 only: a 404 is just as likely a web server that is not AJA.
    if ((Reply.Status === 401 || Reply.Status === 403) && !Password) AuthBlocked = true;
    if (Reply.Status !== 200) return null;
    return ParseParamReply(Reply.Body, Param);
  };

  const RunPool = async (Items: string[], Each: (Item: string) => Promise<void>) => {
    let Next = 0;
    const Worker = async () => {
      while (Next < Items.length && Remaining() > 0) {
        const Item = Items[Next++] as string;
        await Each(Item);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Items.length) }, Worker));
  };

  await RunPool(Wanted, async (Param) => {
    const Value = await ReadParam(Param);
    if (Value) {
      Snap.Params[Param as StatusParam] = Value;
      Snap.IsAja = true;
    }
  });
  if (Remaining() <= 0 && Client.State.Reachable) Snap.Incomplete = 'status parameters';

  const Alarms: Array<AjaAlarm | null> = AlarmIds.map(() => null);
  if (!Snap.Incomplete) {
    await RunPool(
      AlarmIds.map((_, I) => String(I)),
      async (Index) => {
        const I = Number(Index);
        const Param = AlarmIds[I] as string;
        const Value = await ReadParam(Param);
        if (Value) Alarms[I] = DecodeAlarm(Param, Value.Value);
      }
    );
    if (Remaining() <= 0 && Client.State.Reachable && Alarms.some((A) => !A)) {
      Snap.Incomplete = 'alarms';
    }
  }
  Snap.Alarms = Alarms.filter((A): A is AjaAlarm => !!A);
  if (AuthBlocked && !Snap.IsAja) Snap.AuthRequired = true;

  return Finish();
}

// --- Config -------------------------------------------------------------------

export interface AjaConfig {
  Address: string;
  Port: number;
  Password: string;
  TimeoutMs: number;
}

export function ParseConfig(Target: MonitoringTargetLike): AjaConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number(Cfg.Port);
  return {
    Address: Target && Target.Address ? String(Target.Address).trim() : '',
    Port: Number.isFinite(Port) && Port > 0 ? Port | 0 : DEFAULT_PORT,
    Password: Cfg.Password == null ? '' : String(Cfg.Password),
    TimeoutMs: ResolveTimeoutMs(Cfg.Timeout),
  };
}
