// Web UI sessions (./webui-namespace): what a browser's socket carries, the
// in-memory session tokens, the login throttle, the passcode check, and the Web
// UI settings that decide whether a browser is let in and what it is told.
import crypto from 'crypto';
import type { Server } from 'socket.io';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
  WebUiClientToServerEvents,
  WebUiConfig,
  WebUiHandshakeAuth,
} from '@showtrak/protocol';
import type { FanoutNamespace } from './push-fanout';
import { Config } from '../Config';
import { Manager as SettingsManager } from '../SettingsManager';
import { Manager as ModeManager } from '../ModeManager';
import { AuthorizeChannel, ReadSurfacePermissions } from '../RemoteAccess';

// The `/ui` namespace is a generic string-keyed transport: it emits push
// channels and RPC events that are NOT part of the client wire contract (its
// own events are the protocol's webui.d.ts), and it stamps per-session auth
// state onto each socket. It is therefore modelled with a purpose-built
// structural type rather than the strictly-typed socket.io Socket, and obtained
// from the typed server via a single controlled assertion.
interface WebSocket {
  id: string;
  Authed?: boolean;
  SessionToken?: string | null;
  handshake: {
    address: string;
    auth: WebUiHandshakeAuth & Record<string, unknown>;
    query: { token?: string; [key: string]: string | string[] | undefined };
  };
  emit(event: string, ...args: unknown[]): boolean;
  on(event: string, listener: (...args: never[]) => void): void;
}
interface WebNamespace {
  use(fn: (socket: WebSocket, next: (err?: Error) => void) => void): void;
  on(event: 'connection', listener: (socket: WebSocket) => void | Promise<void>): void;
  sockets: { values(): IterableIterator<WebSocket> };
  // Broadcast operator (encode once); see push-fanout.ts.
  to?: FanoutNamespace['to'];
}
// The Socket.IO server bound to the shared client wire contract (as accepted by
// SetupClientNamespace); the web namespace is derived from it.
type WebIOServer = Server<ClientToServerEvents, ServerToClientEvents>;
// The ack the browser passes with one of the contract's requests, answered as
// the contract declares. Nothing guarantees one was passed, hence the checks
// before each call.
type AckOf<Event extends keyof WebUiClientToServerEvents> =
  | (Parameters<WebUiClientToServerEvents[Event]> extends [
      ...unknown[],
      infer Ack extends (response: never) => void,
    ]
      ? Ack
      : never)
  | undefined;

// In-memory map of currently valid Web UI session tokens to their expiry (epoch
// ms). Expiry is sliding: a token's lifetime is renewed on each validated use,
// so an active browser stays logged in while an abandoned token lapses after
// SESSION_TTL_MS of inactivity. Cleared on restart, on logout, and on a Web UI
// settings change.
const WebSessions = new Map<string, number>();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h idle lifetime
const SESSION_SWEEP_INTERVAL_MS = 10 * 60 * 1000; // background eviction cadence

// Mint a new session token valid for SESSION_TTL_MS from `now`.
function IssueToken(now: number): string {
  const token = crypto.randomBytes(24).toString('hex');
  WebSessions.set(token, now + SESSION_TTL_MS);
  return token;
}

// Validate a presented token, renewing its lifetime on success (sliding expiry).
// An expired token is evicted and treated as invalid.
function IsValidToken(token: string | null | undefined, now: number): boolean {
  if (!token) return false;
  const ExpiresAt = WebSessions.get(token);
  if (ExpiresAt === undefined) return false;
  if (ExpiresAt <= now) {
    WebSessions.delete(token);
    return false;
  }
  WebSessions.set(token, now + SESSION_TTL_MS);
  return true;
}

// Drop every token whose lifetime has lapsed, keeping the map bounded so
// abandoned sessions (tabs closed without logging out) cannot accumulate.
function SweepExpiredSessions(now: number): void {
  for (const [Token, ExpiresAt] of WebSessions) {
    if (ExpiresAt <= now) WebSessions.delete(Token);
  }
}

// --- Login rate limiting --------------------------------------------------
// WEBUI_PASSWORD is a 4-digit PIN (10k keyspace), so an unthrottled login
// handler is trivially brute-forceable. Track failed attempts per client IP and
// lock that IP out for a cooling-off window once it trips the threshold. State
// is in-memory (matching the session model) and swept alongside sessions.
const LOGIN_MAX_FAILURES = 10; // failures allowed within the window before lockout
const LOGIN_WINDOW_MS = 60 * 1000; // rolling window over which failures are counted
const LOGIN_LOCKOUT_MS = 5 * 60 * 1000; // lockout duration once the threshold trips
interface LoginAttemptRecord {
  failures: number;
  windowStart: number;
  lockedUntil: number;
}
const LoginAttempts = new Map<string, LoginAttemptRecord>();

// How long this IP must wait before another login attempt (0 = not limited).
function LoginRetryAfterMs(ip: string, now: number): number {
  const Rec = LoginAttempts.get(ip);
  if (Rec && Rec.lockedUntil > now) return Rec.lockedUntil - now;
  return 0;
}

// Record a failed attempt, arming a lockout once too many failures land inside
// the rolling window.
function RecordLoginFailure(ip: string, now: number): void {
  let Rec = LoginAttempts.get(ip);
  if (!Rec || now - Rec.windowStart > LOGIN_WINDOW_MS) {
    Rec = { failures: 0, windowStart: now, lockedUntil: 0 };
  }
  Rec.failures += 1;
  if (Rec.failures >= LOGIN_MAX_FAILURES) {
    Rec.lockedUntil = now + LOGIN_LOCKOUT_MS;
    Rec.failures = 0;
    Rec.windowStart = now;
  }
  LoginAttempts.set(ip, Rec);
}

// Clear an IP's failure record after a successful login.
function ClearLoginFailures(ip: string): void {
  LoginAttempts.delete(ip);
}

// Evict attempt records that are neither locked nor inside their counting
// window, keeping the map bounded to currently-active clients.
function SweepLoginAttempts(now: number): void {
  for (const [Ip, Rec] of LoginAttempts) {
    if (Rec.lockedUntil <= now && now - Rec.windowStart > LOGIN_WINDOW_MS) {
      LoginAttempts.delete(Ip);
    }
  }
}

// Constant-time passcode comparison. Hashing both sides to a fixed-width digest
// before timingSafeEqual keeps the comparison independent of both content and
// length (timingSafeEqual itself requires equal-length buffers). NOTE: the
// passcode is still stored in plaintext settings; hashing at rest is a separate,
// larger change; this only removes the compare-time timing side channel.
function PasscodeMatches(input: string, expected: string): boolean {
  const A = crypto.createHash('sha256').update(input, 'utf8').digest();
  const B = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(A, B);
}

// Read a boolean setting, treating an unset value (null/undefined) as the
// supplied default so the permission model matches DefaultSettings even if a key
// has never been persisted.
// Snapshot of the Web UI settings used for auth and permissions.
//
// The per-category permissions come from the shared capability model, so the
// browser and ShowTrak Remote can never drift apart on what a category means.
// Only the auth half (enabled, protection, passcode) is genuinely Web-UI
// specific and stays here.
const GetWebConfig = async () => {
  let Enabled = true;
  let ProtectionEnabled = false;
  let Password = '';
  try {
    Enabled = !!(await SettingsManager.GetValue('WEBUI_ENABLED'));
    ProtectionEnabled = !!(await SettingsManager.GetValue('WEBUI_PASSWORD_PROTECTION_ENABLED'));
    Password = String((await SettingsManager.GetValue('WEBUI_PASSWORD')) || '').trim();
  } catch {
    /* intentional: fall back to the safe defaults set above if settings can't be read */
  }
  if (Enabled === undefined) Enabled = true;
  const Permissions = await ReadSurfacePermissions('WEBUI');
  // Protection is only meaningful when a passcode is actually set.
  const RequireAuth = ProtectionEnabled && Password.length > 0;
  return {
    Enabled,
    ProtectionEnabled,
    Password,
    AllowRemoteScripts: Permissions.AllowRemoteScripts,
    WOLEnabled: Permissions.WOLEnabled,
    AllowIdentify: Permissions.AllowIdentify,
    AllowModeChange: Permissions.AllowModeChange,
    AllowAlertActionsToggle: Permissions.AllowAlertActionsToggle,
    AllowClientManagement: Permissions.AllowClientManagement,
    AllowGroupManagement: Permissions.AllowGroupManagement,
    AllowMonitoringManagement: Permissions.AllowMonitoringManagement,
    AllowAlertManagement: Permissions.AllowAlertManagement,
    AllowWebWOL: Permissions.AllowWOL,
    AllowUnassignedClients: Permissions.AllowUnassignedClients,
    UnassignedClientsEnabled: Permissions.UnassignedClientsEnabled,
    RequireAuth,
  };
};

// Public-facing config (never leaks the password itself). Also carries the
// capability hints the web renderer uses to build its Capabilities object.
const GetPublicConfig = async (socket: WebSocket): Promise<WebUiConfig> => {
  const Cfg = await GetWebConfig();
  return {
    Enabled: Cfg.Enabled,
    PasswordProtection: Cfg.RequireAuth,
    AllowRemoteScripts: Cfg.AllowRemoteScripts,
    // Effective WOL availability for the browser: the global feature AND the
    // dedicated Web UI WOL permission must both be on.
    WOLEnabled: Cfg.WOLEnabled && Cfg.AllowWebWOL,
    // Effective availability of unassigned-slot creation for the browser: the
    // global feature AND the dedicated Web UI permission must both be on. The
    // browser uses this to show/hide the + menu entry, since it cannot read
    // settings directly.
    UnassignedClientsEnabled: Cfg.UnassignedClientsEnabled && Cfg.AllowUnassignedClients,
    // Whether the browser may drive the SHOW/EDIT toggle and the alert-actions
    // switch. The rpc gate enforces both regardless; these only enable the UI.
    AllowModeChange: Cfg.AllowModeChange,
    AllowAlertActionsToggle: Cfg.AllowAlertActionsToggle,
    // Whether the view modals offer their editing controls in Edit mode. The rpc
    // gate (Edit mode + category permission) stays the authority.
    AllowClientManagement: Cfg.AllowClientManagement,
    AllowMonitoringManagement: Cfg.AllowMonitoringManagement,
    Authed: !Cfg.RequireAuth || !!(socket && socket.Authed),
    Mode: ModeManager.Get(),
    Version: Config.Application.Version,
  };
};

// Is this socket allowed to receive/act on data right now?
const IsAuthed = async (socket: WebSocket) => {
  const Cfg = await GetWebConfig();
  if (!Cfg.Enabled) return false;
  if (!Cfg.RequireAuth) return true;
  return !!(socket && socket.Authed);
};

// Decide whether an authed web session may invoke a given channel. Deny by
// default; the shared capability model owns the decision so the browser and
// ShowTrak Remote cannot diverge on what any single channel costs.
const AuthorizeWebChannel = (channel: string) => AuthorizeChannel('WEBUI', channel);

export {
  WebSessions,
  SESSION_TTL_MS,
  SESSION_SWEEP_INTERVAL_MS,
  IssueToken,
  IsValidToken,
  SweepExpiredSessions,
  LOGIN_MAX_FAILURES,
  LOGIN_LOCKOUT_MS,
  LoginRetryAfterMs,
  RecordLoginFailure,
  ClearLoginFailures,
  SweepLoginAttempts,
  PasscodeMatches,
  GetWebConfig,
  GetPublicConfig,
  IsAuthed,
  AuthorizeWebChannel,
};
export type { AckOf, WebIOServer, WebNamespace, WebSocket };
