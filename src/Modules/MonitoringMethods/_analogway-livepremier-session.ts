// The LivePremier check's API session (see analogway-livepremier.ts for the
// protocol and the login rules): the per-unit session cookie cache and the
// ApiSession that logs in on demand, shared by the check and the actions.
import {
  WithPath,
  RequestJson,
  type JsonRequest,
  type JsonResponse,
} from './_videoproc-http-shared';
import { createHash } from 'crypto';
import { MONITORING_INTEREST_TTL_MS } from '../Config/constants';

export const API_BASE = '/api/tpp/v1';
const LOGIN_IDENTIFIER = 'Admin';

// --- Session cookie cache ---------------------------------------------------

export interface CachedSession {
  Cookie: string;
  LastUsedAt: number;
}

export const Sessions = new Map<string, CachedSession>();

// Keyed by unit and a hash of the password, so the plaintext is not kept as a
// map key and a changed password never reuses the old session.
export function SessionKey(Base: URL, Password: string): string {
  return `${Base.host}\u0000${createHash('sha256').update(Password).digest('hex')}`;
}

function PruneSessions(Now: number): void {
  for (const [Key, Entry] of Sessions) {
    if (Now - Entry.LastUsedAt > MONITORING_INTEREST_TTL_MS) Sessions.delete(Key);
  }
}

// The auth-jwt cookie from a login reply's Set-Cookie header(s).
export function ExtractAuthCookie(Res: JsonResponse): string | null {
  if (!Res.Ok) return null;
  const Raw = Res.Headers['set-cookie'];
  const List = Array.isArray(Raw) ? Raw : Raw ? [Raw] : [];
  for (const Line of List) {
    const Match = String(Line).match(/(?:^|;\s*)(auth-jwt=[^;]+)/);
    if (Match) return Match[1] as string;
  }
  return null;
}

// One unit's API calls against a shared deadline, logged in on demand: a 401
// with a password configured triggers one login and one retry, and a session
// the unit rejects is dropped. A 401 that survives that is returned as is
// (password missing or wrong) for the caller to word.
export class ApiSession {
  private Cookie: string | null;
  private readonly Key: string;
  private LoggedIn = false;

  constructor(
    private readonly Base: URL,
    private readonly Password: string,
    private readonly DeadlineAt: number
  ) {
    const Now = Date.now();
    PruneSessions(Now);
    this.Key = SessionKey(Base, Password);
    this.Cookie = Password ? Sessions.get(this.Key)?.Cookie || null : null;
  }

  private Send(
    Path: string,
    Request: Omit<JsonRequest, 'DeadlineAt' | 'Headers'>
  ): Promise<JsonResponse> {
    return RequestJson(WithPath(this.Base, `${API_BASE}${Path}`), {
      ...Request,
      DeadlineAt: this.DeadlineAt,
      ...(this.Cookie ? { Headers: { Cookie: this.Cookie } } : {}),
    });
  }

  // The documented login. Returns null on success, else the transport error.
  private async Login(): Promise<string | null> {
    Sessions.delete(this.Key);
    this.Cookie = null;
    this.LoggedIn = true;
    // The only place the password enters a URL (see the header comment in
    // analogway-livepremier.ts).
    const LoginPath =
      `/auth/login?identifier=${encodeURIComponent(LOGIN_IDENTIFIER)}` +
      `&password=${encodeURIComponent(this.Password)}`;
    const Res = await RequestJson(WithPath(this.Base, LoginPath), {
      Method: 'POST',
      DeadlineAt: this.DeadlineAt,
    });
    if (!Res.Ok) return Res.Error;
    this.Cookie = ExtractAuthCookie(Res);
    if (this.Cookie) Sessions.set(this.Key, { Cookie: this.Cookie, LastUsedAt: Date.now() });
    return null;
  }

  async Request(
    Path: string,
    Request: Omit<JsonRequest, 'DeadlineAt' | 'Headers'>
  ): Promise<JsonResponse> {
    let Res = await this.Send(Path, Request);
    if (Res.Ok && Res.Status === 401 && this.Password && !this.LoggedIn) {
      // No session yet, or the cached one expired: log in once and retry.
      const LoginError = await this.Login();
      if (LoginError) return { Ok: false, Error: `Login failed: ${LoginError}` };
      if (!this.Cookie) return Res;
      Res = await this.Send(Path, Request);
    }
    if (Res.Ok && Res.Status === 401) {
      Sessions.delete(this.Key);
      this.Cookie = null;
    } else if (Res.Ok && this.Cookie) {
      Sessions.set(this.Key, { Cookie: this.Cookie, LastUsedAt: Date.now() });
    }
    return Res;
  }
}
