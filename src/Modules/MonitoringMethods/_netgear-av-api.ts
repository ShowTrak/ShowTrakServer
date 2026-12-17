// Netgear AV Line REST API session for the Netgear AV check (./netgear-av,
// which lists the endpoints and the token rules): the switch's connection
// settings, the login token cache, and one probe's requests against its
// deadline.
import { createHash } from 'crypto';
import {
  NumOrNull,
  RequestSwitchJson,
  StrOrNull,
  TimeoutOf,
  WithPath,
  type SwitchResponse,
} from './_switch-shared';
import { IsRecord } from '@showtrak/protocol/common';
import { MONITORING_INTEREST_TTL_MS } from '../Config/constants';
import type { MonitoringTargetLike } from './types';

export const DEFAULT_PORT = 8443;
const API_ROOT = '/api/v1';
// Bulk reads on larger switches have been seen to take 10 s (Companion module).
export const DEFAULT_TIMEOUT_MS = 20000;
// Renew this long before the token's reported lifetime runs out (clamped to
// half the lifetime, so a short-lived token is not renewed before every probe).
const TOKEN_REFRESH_MARGIN_MS = 60 * 1000;

// --- Config -------------------------------------------------------------------------

export interface NetgearConfig {
  Address: string;
  Port: number;
  Username: string;
  Password: string;
  IgnoreTlsErrors: boolean;
  TimeoutMs: number;
}

export function ParseConfig(Target: MonitoringTargetLike): NetgearConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number(Cfg.Port);
  return {
    Address: Target && Target.Address ? String(Target.Address).trim() : '',
    Port: Number.isFinite(Port) && Port > 0 ? Port | 0 : DEFAULT_PORT,
    Username:
      Cfg.Username == null || String(Cfg.Username).trim() === ''
        ? 'admin'
        : String(Cfg.Username).trim(),
    // Deliberately not trimmed; trailing whitespace can be part of a password.
    Password: Cfg.Password == null ? '' : String(Cfg.Password),
    IgnoreTlsErrors: Cfg.IgnoreTlsErrors == null ? true : !!Cfg.IgnoreTlsErrors,
    TimeoutMs: TimeoutOf(Cfg, DEFAULT_TIMEOUT_MS),
  };
}

// --- Session -------------------------------------------------------------------------

interface CachedToken {
  Token: string;
  // Epoch ms the switch said the token expires, or null when not reported.
  ExpiresAt: number | null;
  LifetimeMs: number;
  LastUsedAt: number;
}

export const Tokens = new Map<string, CachedToken>();

// Keyed by switch, account and a hash of the password, so the plaintext is not
// kept as a map key and a changed password never reuses the old token.
function TokenKey(Base: URL, Config: NetgearConfig): string {
  const Hash = createHash('sha256').update(Config.Password).digest('hex');
  return `${Base.host}\u0000${Config.Username}\u0000${Hash}`;
}

function PruneTokens(Now: number): void {
  for (const [Key, Entry] of Tokens) {
    if (Now - Entry.LastUsedAt > MONITORING_INTEREST_TTL_MS) Tokens.delete(Key);
  }
}

export function TokenIsStale(Entry: CachedToken, Now: number): boolean {
  if (Entry.ExpiresAt == null) return false;
  const Margin = Math.min(TOKEN_REFRESH_MARGIN_MS, Entry.LifetimeMs / 2);
  return Entry.ExpiresAt - Now < Margin;
}

// The resp envelope's verdict: null when it reports success (or is absent),
// else its message.
export function EnvelopeFailure(Json: unknown): string | null {
  if (!IsRecord(Json) || !IsRecord(Json.resp)) return null;
  const Status = StrOrNull(Json.resp.status);
  if (!Status || Status.toLowerCase() === 'success') return null;
  return StrOrNull(Json.resp.respMsg) || 'Unknown error';
}

const AUTH_MESSAGE = /token|authentic|login|session|expire/i;

export type ApiReply =
  | { Ok: true; Json: Record<string, unknown>; LatencyMs: number }
  // AuthFailed: the switch rejected the credentials (login) or the account.
  | { Ok: false; Error: string; Answered: boolean; AuthFailed?: boolean };

// One switch's API calls against a deadline, logged in on demand with the
// cached token. A request rejected for its token logs in once and is retried.
export class ApiSession {
  private readonly Key: string;
  private Token: string | null = null;
  private LoggedInThisProbe = false;

  constructor(
    private readonly Config: NetgearConfig,
    private readonly Base: URL,
    private readonly DeadlineAt: number
  ) {
    const Now = Date.now();
    PruneTokens(Now);
    this.Key = TokenKey(Base, Config);
    const Cached = Tokens.get(this.Key);
    if (Cached && !TokenIsStale(Cached, Now)) this.Token = Cached.Token;
  }

  private Url(Path: string): URL {
    return WithPath(this.Base, `${API_ROOT}/${Path}`);
  }

  private Drop(): void {
    Tokens.delete(this.Key);
    this.Token = null;
  }

  async Login(): Promise<ApiReply> {
    this.Drop();
    this.LoggedInThisProbe = true;
    const Res = await RequestSwitchJson(this.Url('login'), {
      Method: 'POST',
      Json: { login: { username: this.Config.Username, password: this.Config.Password } },
      DeadlineAt: this.DeadlineAt,
      IgnoreTlsErrors: this.Config.IgnoreTlsErrors,
    });
    if (!Res.Ok) return { Ok: false, Error: Res.Error, Answered: false };
    const Failure = EnvelopeFailure(Res.Json);
    if (Res.Status === 401 || Res.Status === 403 || Failure) {
      return {
        Ok: false,
        Error: `Login rejected${Failure ? `: ${Failure}` : ` (HTTP ${Res.Status})`}`,
        Answered: true,
        AuthFailed: true,
      };
    }
    const Login = IsRecord(Res.Json) && IsRecord(Res.Json.login) ? Res.Json.login : null;
    const Token = Login ? StrOrNull(Login.token) : null;
    if (Res.Status < 200 || Res.Status > 299 || !Token) {
      return {
        Ok: false,
        Error:
          Res.Status >= 200 && Res.Status <= 299
            ? 'The login reply had no token. Is this a Netgear AV Line REST API?'
            : `HTTP ${Res.Status} from login`,
        Answered: true,
      };
    }
    const Seconds = NumOrNull(Login ? Login.expires : null);
    const LifetimeMs = Seconds != null && Seconds > 0 ? Seconds * 1000 : 0;
    const Now = Date.now();
    this.Token = Token;
    Tokens.set(this.Key, {
      Token,
      ExpiresAt: LifetimeMs > 0 ? Now + LifetimeMs : null,
      LifetimeMs,
      LastUsedAt: Now,
    });
    return { Ok: true, Json: Res.Json as Record<string, unknown>, LatencyMs: Res.LatencyMs };
  }

  private Send(Path: string, Method: 'GET' | 'POST', Json?: unknown): Promise<SwitchResponse> {
    return RequestSwitchJson(this.Url(Path), {
      Method,
      ...(Json === undefined ? {} : { Json }),
      Headers: { Authorization: `Bearer ${this.Token}` },
      DeadlineAt: this.DeadlineAt,
      IgnoreTlsErrors: this.Config.IgnoreTlsErrors,
    });
  }

  // Classify one reply: Retry means the token was rejected.
  private Read(Res: SwitchResponse, Path: string): ApiReply | 'Retry' {
    if (!Res.Ok) return { Ok: false, Error: Res.Error, Answered: false };
    if (Res.Status === 401) return 'Retry';
    if (Res.Status === 403) {
      return {
        Ok: false,
        Error: `The switch refused ${Path} (HTTP 403). The account may not be allowed to do that.`,
        Answered: true,
        AuthFailed: true,
      };
    }
    const Failure = EnvelopeFailure(Res.Json);
    if (Failure) {
      // A refusal on grounds of privilege reads a lot like an authentication
      // failure, but logging in again would change nothing.
      if (/denied|permission|privilege|not allowed|read.?only|forbidden/i.test(Failure)) {
        return {
          Ok: false,
          Error: `The switch refused ${Path}: ${Failure}`,
          Answered: true,
          AuthFailed: true,
        };
      }
      if (AUTH_MESSAGE.test(Failure)) return 'Retry';
      return { Ok: false, Error: `${Path} failed: ${Failure}`, Answered: true };
    }
    if (Res.Status < 200 || Res.Status > 299) {
      return { Ok: false, Error: `HTTP ${Res.Status} from ${Path}`, Answered: true };
    }
    if (!IsRecord(Res.Json)) {
      return {
        Ok: false,
        Error: Res.Body.trim() ? `${Path} did not return JSON` : `${Path} returned an empty reply`,
        Answered: true,
      };
    }
    const Cached = Tokens.get(this.Key);
    if (Cached && Cached.Token === this.Token) Cached.LastUsedAt = Date.now();
    return { Ok: true, Json: Res.Json, LatencyMs: Res.LatencyMs };
  }

  async Request(Path: string, Method: 'GET' | 'POST' = 'GET', Json?: unknown): Promise<ApiReply> {
    if (!this.Token) {
      const Login = await this.Login();
      if (!Login.Ok) return Login;
    }
    const First = this.Read(await this.Send(Path, Method, Json), Path);
    if (First !== 'Retry') return First;
    if (this.LoggedInThisProbe) {
      // A token minted moments ago was refused: logging in again would loop.
      this.Drop();
      return {
        Ok: false,
        Error: `The switch rejected the login token for ${Path}`,
        Answered: true,
        AuthFailed: true,
      };
    }
    const Login = await this.Login();
    if (!Login.Ok) return Login;
    const Second = this.Read(await this.Send(Path, Method, Json), Path);
    if (Second === 'Retry') {
      this.Drop();
      return {
        Ok: false,
        Error: `The switch rejected the login token for ${Path}`,
        Answered: true,
        AuthFailed: true,
      };
    }
    return Second;
  }
}
