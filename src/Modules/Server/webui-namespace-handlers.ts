// What a browser can ask of the Web UI namespace (./webui-namespace) once
// connected: signing in and out, its config and a fresh bootstrap, the rpc
// bridge to the desktop's IPC handlers, and the streams kept off that bridge
// (log console, live meters) plus Rainbow Mode. Each is registered before the
// connection handler awaits anything (see there).
import type { WebUiResponse } from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { IsArray } from '@showtrak/protocol/common';
import { GetHandler } from '../../main/handler-registry';
import { CloseLogConsole, OpenLogConsole } from '../../main/log-console';
import {
  CloseMonitorLiveLevels,
  CloseMonitorTileLevels,
  OpenMonitorLiveLevels,
  OpenMonitorTileLevels,
} from '../../main/monitoring-live';
import { GetRainbowMode, SetRainbowMode } from '../../main/rainbow-mode';
import { RunWithAuditSource } from '../AuditLog/source';
import { ToRemoteResult } from '../RemoteAccess';
import {
  AuthorizeWebChannel,
  ClearLoginFailures,
  GetPublicConfig,
  GetWebConfig,
  IsAuthed,
  IssueToken,
  LoginRetryAfterMs,
  PasscodeMatches,
  RecordLoginFailure,
  WebSessions,
} from './webui-namespace-session';
import type { AckOf, WebSocket } from './webui-namespace-session';

const Logger = CreateLogger('WebServer');

/** Emits the full initial state to one socket (SendWebUiInitialState). */
type InitialStateSender = (socket: WebSocket) => Promise<void>;

// --- Authentication handlers -------------------------------------------
function RegisterAuthHandlers(socket: WebSocket, SendInitialState: InitialStateSender): void {
  socket.on(
    'auth:login',
    async (payload: { password?: unknown } | undefined, cb: AckOf<'auth:login'>) => {
      try {
        const Cfg = await GetWebConfig();
        if (!Cfg.Enabled) {
          return cb && cb({ error: 'disabled' });
        }
        const Now = Date.now();
        if (!Cfg.RequireAuth) {
          socket.Authed = true;
          const token = IssueToken(Now);
          socket.SessionToken = token;
          await SendInitialState(socket);
          return cb && cb({ ok: true, token });
        }
        // Throttle brute force against the 4-digit PIN: an IP that has tripped
        // the failure threshold is refused outright until its lockout elapses.
        const IP = (socket.handshake && socket.handshake.address) || 'unknown';
        const RetryAfterMs = LoginRetryAfterMs(IP, Now);
        if (RetryAfterMs > 0) {
          return cb && cb({ error: 'rate_limited', retryAfterMs: RetryAfterMs });
        }
        const Passcode = String((payload && payload.password) || '').trim();
        if (!PasscodeMatches(Passcode, Cfg.Password)) {
          RecordLoginFailure(IP, Now);
          return cb && cb({ error: 'invalid_password' });
        }
        ClearLoginFailures(IP);
        const token = IssueToken(Now);
        socket.Authed = true;
        socket.SessionToken = token;
        await SendInitialState(socket);
        if (cb) cb({ ok: true, token });
      } catch (e) {
        if (cb) cb({ error: 'failed' });
      }
    }
  );

  socket.on('auth:logout', async (cb: AckOf<'auth:logout'>) => {
    try {
      if (socket.SessionToken) WebSessions.delete(socket.SessionToken);
      socket.Authed = false;
      socket.SessionToken = null;
      if (cb) cb({ ok: true });
    } catch (e) {
      if (cb) cb({ error: 'failed' });
    }
  });

  socket.on('config:get', async (cb: AckOf<'config:get'>) => {
    try {
      if (cb) cb({ data: await GetPublicConfig(socket) });
    } catch {
      if (cb) cb({ error: 'failed' });
    }
  });

  // Re-request the full initial state (e.g. after reconnect).
  socket.on('bootstrap:get', async () => {
    await SendInitialState(socket);
  });
}

// --- Generic RPC bridge -------------------------------------------------
// Dispatches to the SAME IPC handler the desktop uses, after auth + a strict
// allowlist + capability gate. `args` is the positional argument array; the
// handler's first (Electron event) argument is passed as null.
function RegisterRpcBridge(socket: WebSocket): void {
  socket.on('rpc', async (channel: unknown, args: unknown, cb: AckOf<'rpc'>) => {
    try {
      if (!(await IsAuthed(socket))) return cb && cb({ error: 'unauthorized' });
      if (typeof channel !== 'string') return cb && cb({ error: 'invalid_channel' });
      const Decision = await AuthorizeWebChannel(channel);
      if (!Decision.allowed) return cb && cb({ error: Decision.reason || 'forbidden' });
      const Handler = GetHandler(channel);
      if (typeof Handler !== 'function') return cb && cb({ error: 'unknown_channel' });
      const Args = IsArray(args) ? args : [];
      const Address = (socket.handshake && socket.handshake.address) || '';
      const Result = await RunWithAuditSource(Address ? `Web UI (${Address})` : 'Web UI', () =>
        Handler(null, ...Args)
      );
      if (cb) cb({ result: ToRemoteResult(channel, Result) });
    } catch (e) {
      Logger.error('Web UI rpc failed:', e);
      if (cb) cb({ error: 'failed' });
    }
  });
}

// Answer a request only a session may make: 'unauthorized' without one, else
// what Produce returns, or 'failed' if anything throws.
async function AnswerAuthed<T>(
  socket: WebSocket,
  cb: ((response: WebUiResponse<T>) => void) | undefined,
  Produce: () => T
) {
  try {
    if (!(await IsAuthed(socket))) return cb && cb({ error: 'unauthorized' });
    const Result = Produce();
    if (cb) cb({ result: Result });
  } catch {
    if (cb) cb({ error: 'failed' });
  }
}

function RegisterStreamHandlers(socket: WebSocket): void {
  // --- Log console ----------------------------------------------------------
  // Not on the rpc bridge: lines must stream to THIS socket only, and only
  // between open and close, so a browser without the console open costs no
  // bandwidth. Delivery stops on close, disconnect, or losing the session.
  const LogConsoleKey = `web:${socket.id}`;
  socket.on('logconsole:open', (Level: unknown, cb: AckOf<'logconsole:open'>) =>
    AnswerAuthed(socket, cb, () =>
      OpenLogConsole(LogConsoleKey, Level, (Entries) => {
        if (!socket.Authed) throw new Error('Session ended');
        socket.emit('LogConsole:Entries', Entries);
      })
    )
  );
  socket.on('logconsole:close', () => CloseLogConsole(LogConsoleKey));
  socket.on('disconnect', () => CloseLogConsole(LogConsoleKey));

  // --- Live levels ----------------------------------------------------------
  // Same reasoning as the log console: meters stream to THIS socket only, and
  // only while its monitor view is open. A stream can hold a device's only
  // control connection, so it stops on close, disconnect, or losing the session.
  const LiveLevelsKey = `web:${socket.id}`;
  socket.on('monitorlive:open', (TargetID: unknown, cb: AckOf<'monitorlive:open'>) =>
    AnswerAuthed(socket, cb, () =>
      OpenMonitorLiveLevels(LiveLevelsKey, TargetID, (Frames) => {
        if (!socket.Authed) throw new Error('Session ended');
        socket.emit('MonitorLiveLevels:Frames', Frames);
      })
    )
  );
  socket.on('monitorlive:close', () => CloseMonitorLiveLevels(LiveLevelsKey));
  socket.on('disconnect', () => CloseMonitorLiveLevels(LiveLevelsKey));
  // The dashboard's tile meters, on the same terms.
  socket.on('monitortiles:open', (cb: AckOf<'monitortiles:open'>) =>
    AnswerAuthed(socket, cb, () =>
      OpenMonitorTileLevels(LiveLevelsKey, (Frames) => {
        if (!socket.Authed) throw new Error('Session ended');
        socket.emit('MonitorTileLevels:Frames', Frames);
      })
    )
  );
  socket.on('monitortiles:close', () => CloseMonitorTileLevels(LiveLevelsKey));
  socket.on('disconnect', () => CloseMonitorTileLevels(LiveLevelsKey));
}

function RegisterRainbowHandlers(socket: WebSocket): void {
  // Rainbow Mode, toggled from the console. Same reasoning: kept off the rpc
  // bridge so it never appears in the documented surface.
  // Not AnswerAuthed: the flag is only read when there is an ack to answer.
  socket.on('rainbow:get', async (cb: AckOf<'rainbow:get'>) => {
    try {
      if (!(await IsAuthed(socket))) return cb && cb({ error: 'unauthorized' });
      if (cb) cb({ result: GetRainbowMode() });
    } catch {
      if (cb) cb({ error: 'failed' });
    }
  });
  socket.on('rainbow:set', (Enabled: unknown, cb: AckOf<'rainbow:set'>) =>
    AnswerAuthed(socket, cb, () => SetRainbowMode(Enabled))
  );
}

async function GreetWebUiSocket(socket: WebSocket, SendInitialState: InitialStateSender) {
  // When no passcode is configured, every session is implicitly authed. Mark
  // the flag so the (synchronous) renderer sink can decide delivery without
  // an async settings lookup on the hot push path.
  try {
    const Cfg = await GetWebConfig();
    if (Cfg.Enabled && !Cfg.RequireAuth) socket.Authed = true;
  } catch {
    /* intentional: leave socket.Authed as-is (default false) if config can't be read */
  }

  // Tell the client whether it must authenticate before anything else.
  socket.emit('hello', await GetPublicConfig(socket));
  await SendInitialState(socket);
}

export {
  GreetWebUiSocket,
  RegisterAuthHandlers,
  RegisterRainbowHandlers,
  RegisterRpcBridge,
  RegisterStreamHandlers,
};
