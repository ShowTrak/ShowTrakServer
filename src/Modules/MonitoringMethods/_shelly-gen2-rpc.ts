// The Shelly Gen2+ check's RPC client (see shelly-gen2.ts for the API): the
// settings it needs, the request URL, the SHA-256 digest login and one RPC call
// over HTTP GET.
import http from 'http';
import crypto from 'crypto';
import { URL } from 'url';
import { ParseDigestChallenge } from './_brightsign-shared';
import type { MonitoringTargetLike } from './types';
import { CachedLookup, RequestHostname } from './_dns-cache';

export const DEFAULT_PORT = 80;
export const DEFAULT_TIMEOUT_MS = 6000;
const MAX_BODY_BYTES = 512 * 1024;
// The only username Gen2+ devices accept, so it is not a setting.
const RPC_USERNAME = 'admin';

// --- Config -------------------------------------------------------------------

export interface ShellyConfig {
  Address: string;
  Port: number;
  Password: string;
  TimeoutMs: number;
}

export function ParseConfig(Target: MonitoringTargetLike): ShellyConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number(Cfg.Port);
  const Timeout = Number(Cfg.Timeout);
  return {
    Address: Target && Target.Address ? String(Target.Address).trim() : '',
    Port: Number.isFinite(Port) && Port !== 0 ? Port | 0 : DEFAULT_PORT,
    // Deliberately not trimmed; whitespace can be part of a password.
    Password: Cfg.Password == null ? '' : String(Cfg.Password),
    TimeoutMs: Number.isFinite(Timeout) ? Math.max(500, Timeout | 0) : DEFAULT_TIMEOUT_MS,
  };
}

// Build the URL for an RPC path. Accepts a bare host/IP or a pasted URL; any
// path or query on the address is discarded. An explicit (non-default) Port
// setting wins over a port pasted into the address.
export function BuildUrl(Config: ShellyConfig, PathAndQuery: string): URL | null {
  const Trimmed = String(Config.Address || '').trim();
  if (!Trimmed) return null;
  const Raw = /^https?:\/\//i.test(Trimmed) ? Trimmed : `http://${Trimmed}`;
  let Parsed: URL;
  try {
    Parsed = new URL(Raw);
  } catch {
    return null;
  }
  // The local RPC API is plain HTTP.
  if (Parsed.protocol !== 'http:') return null;
  const Q = PathAndQuery.indexOf('?');
  Parsed.pathname = Q >= 0 ? PathAndQuery.slice(0, Q) : PathAndQuery;
  Parsed.search = Q >= 0 ? PathAndQuery.slice(Q) : '';
  if (Config.Port !== DEFAULT_PORT || !Parsed.port) Parsed.port = String(Config.Port);
  return Parsed;
}

// --- Digest (SHA-256) -----------------------------------------------------------

function Sha256(Value: string): string {
  return crypto.createHash('sha256').update(Value, 'utf8').digest('hex');
}

// Escape a value for a quoted-string header parameter. Stripping CR/LF stops a
// configured value from injecting a header.
function EscapeQuoted(Value: unknown): string {
  return String(Value == null ? '' : Value)
    .replace(/[\r\n]/g, '')
    .replace(/(["\\])/g, '\\$1');
}

// The Authorization header answering a Shelly digest challenge, exactly as the
// Authentication page specifies: SHA-256 throughout, qop auth.
export function BuildShellyDigest(
  Challenge: Record<string, string>,
  Method: string,
  Uri: string,
  Password: string,
  Cnonce: string,
  Nc = '00000001'
): string {
  const Realm = Challenge.realm || '';
  const Nonce = Challenge.nonce || '';
  const HA1 = Sha256(`${RPC_USERNAME}:${Realm}:${Password}`);
  const HA2 = Sha256(`${Method}:${Uri}`);
  const Response = Sha256(`${HA1}:${Nonce}:${Nc}:${Cnonce}:auth:${HA2}`);
  return (
    'Digest ' +
    [
      `username="${RPC_USERNAME}"`,
      `realm="${EscapeQuoted(Realm)}"`,
      `nonce="${EscapeQuoted(Nonce)}"`,
      `uri="${EscapeQuoted(Uri)}"`,
      'algorithm=SHA-256',
      `response="${Response}"`,
      'qop=auth',
      `nc=${Nc}`,
      `cnonce="${EscapeQuoted(Cnonce)}"`,
    ].join(', ')
  );
}

// --- HTTP -------------------------------------------------------------------------

interface RawResponse {
  Status: number;
  Body: string;
  Headers: http.IncomingHttpHeaders;
}

// One GET with a hard kill timer. Rejects on transport error or timeout.
function SendOnce(Url: URL, AuthHeader: string | null, BudgetMs: number): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const TimeoutMs = Math.max(1, BudgetMs | 0);
    let Settled = false;
    const Fail = (Err: unknown) => {
      if (Settled) return;
      Settled = true;
      reject(Err instanceof Error ? Err : new Error(String(Err)));
    };
    const Headers: Record<string, string> = {
      Host: Url.host,
      'User-Agent': 'ShowTrak-Monitoring/1.0',
      Accept: 'application/json',
      Connection: 'close',
    };
    if (AuthHeader) Headers.Authorization = AuthHeader;

    let Req: http.ClientRequest;
    try {
      Req = http.request({
        method: 'GET',
        hostname: RequestHostname(Url),
        lookup: CachedLookup,
        port: Number(Url.port) || DEFAULT_PORT,
        path: `${Url.pathname}${Url.search || ''}`,
        headers: Headers,
      });
    } catch (Err) {
      Fail(Err);
      return;
    }
    const KillTimer = setTimeout(() => {
      try {
        Req.destroy(new Error(`Request timed out after ${TimeoutMs}ms`));
      } catch {
        // ignore
      }
    }, TimeoutMs);
    Req.on('error', (Err: Error) => {
      clearTimeout(KillTimer);
      Fail(Err);
    });
    Req.on('response', (Res: http.IncomingMessage) => {
      let Bytes = 0;
      const Chunks: Buffer[] = [];
      Res.on('data', (Chunk: Buffer) => {
        Bytes += Chunk.length;
        // Past the cap the body is simply truncated and fails JSON.parse.
        if (Bytes <= MAX_BODY_BYTES) Chunks.push(Chunk);
      });
      Res.on('end', () => {
        clearTimeout(KillTimer);
        if (Settled) return;
        Settled = true;
        resolve({
          Status: Res.statusCode || 0,
          Body: Buffer.concat(Chunks).toString('utf8'),
          Headers: Res.headers || {},
        });
      });
      Res.on('error', (Err: Error) => {
        clearTimeout(KillTimer);
        Fail(Err);
      });
    });
    try {
      Req.end();
    } catch (Err) {
      clearTimeout(KillTimer);
      Fail(Err);
    }
  });
}

export interface RpcResponse {
  Ok: boolean;
  Result?: unknown;
  Error?: string;
  // The device answered (any HTTP reply at all), as opposed to a transport failure.
  Answered?: boolean;
  // The RPC error code, when the device returned an error object.
  Code?: number;
  LatencyMs?: number;
}

// The error object the device returns in place of a result: {code, message}.
function RpcErrorOf(Json: unknown): { Code: number; Message: string } | null {
  if (!Json || typeof Json !== 'object' || Array.isArray(Json)) return null;
  const Obj = Json as Record<string, unknown>;
  // A full frame wraps it as {error:{code,message}}; /rpc/<method> returns it bare.
  const Inner = (Obj.error && typeof Obj.error === 'object' ? Obj.error : Obj) as Record<
    string,
    unknown
  >;
  if (typeof Inner.code === 'number' && typeof Inner.message === 'string') {
    return { Code: Inner.code, Message: Inner.message };
  }
  return null;
}

// Encode RPC params as a GET query string. Numbers and booleans go bare, which
// the RPC Channels page reads as those types.
export function RpcPath(Method: string, Params: Record<string, number | boolean> = {}): string {
  const Query = Object.entries(Params)
    .map(([Key, Value]) => `${encodeURIComponent(Key)}=${encodeURIComponent(String(Value))}`)
    .join('&');
  return `/rpc/${Method}${Query ? `?${Query}` : ''}`;
}

// Call one RPC method over HTTP GET, answering a digest challenge if one comes.
// `Deadline` is the absolute end of the whole probe's budget. Never throws.
export async function CallRpc(
  Config: ShellyConfig,
  PathAndQuery: string,
  Deadline: number
): Promise<RpcResponse> {
  const Url = BuildUrl(Config, PathAndQuery);
  if (!Url) return { Ok: false, Error: 'Invalid address' };
  const Started = Date.now();
  const Remaining = () => Deadline - Date.now();
  const TimedOut = (): RpcResponse => ({ Ok: false, Error: 'Timed out waiting for the device' });

  let Res: RawResponse;
  try {
    if (Remaining() <= 0) return TimedOut();
    Res = await SendOnce(Url, null, Remaining());
    if (Res.Status === 401) {
      const Challenge = ParseDigestChallenge(Res.Headers['www-authenticate']);
      if (!Challenge) {
        return {
          Ok: false,
          Answered: true,
          Error: 'The device asked for authentication but did not offer digest auth',
        };
      }
      if (!Config.Password) {
        return {
          Ok: false,
          Answered: true,
          Error: 'Authentication is enabled on the device; set its password',
        };
      }
      const Algorithm = String(Challenge.algorithm || '').toUpperCase();
      if (Algorithm !== 'SHA-256') {
        return {
          Ok: false,
          Answered: true,
          Error: `Unsupported digest algorithm "${String(Challenge.algorithm || 'MD5').slice(0, 20)}"`,
        };
      }
      const Uri = `${Url.pathname}${Url.search || ''}`;
      const Auth = BuildShellyDigest(
        Challenge,
        'GET',
        Uri,
        Config.Password,
        crypto.randomBytes(8).toString('hex')
      );
      if (Remaining() <= 0) return TimedOut();
      Res = await SendOnce(Url, Auth, Remaining());
      if (Res.Status === 401) {
        return { Ok: false, Answered: true, Error: 'Authentication failed; check the password' };
      }
    }
  } catch (Err) {
    return { Ok: false, Error: Err instanceof Error ? Err.message : String(Err) };
  }

  if (Res.Status === 429) {
    return {
      Ok: false,
      Answered: true,
      Error: 'The device is refusing logins after too many failed attempts; wait before retrying',
    };
  }

  let Json: unknown;
  let Parsed = false;
  try {
    Json = JSON.parse(Res.Body);
    Parsed = true;
  } catch {
    // handled below
  }
  const RpcError = Parsed ? RpcErrorOf(Json) : null;
  if (RpcError) {
    return {
      Ok: false,
      Answered: true,
      Code: RpcError.Code,
      Error: `${RpcError.Message.slice(0, 200)} (error ${RpcError.Code})`,
    };
  }
  if (Res.Status === 404) {
    return {
      Ok: false,
      Answered: true,
      Error: 'No RPC API at this address (HTTP 404). Gen1 Shelly devices do not have it',
    };
  }
  if (Res.Status < 200 || Res.Status > 299) {
    return { Ok: false, Answered: true, Error: `HTTP ${Res.Status}` };
  }
  if (!Parsed || !Json || typeof Json !== 'object' || Array.isArray(Json)) {
    return { Ok: false, Answered: true, Error: 'The reply was not a JSON object' };
  }
  return { Ok: true, Answered: true, Result: Json, LatencyMs: Date.now() - Started };
}
