// Web UI (`/ui`) Socket.IO namespace: generic transport bridge.
//
// The Web UI runs the SAME renderer as the Electron desktop app. To achieve
// that, this namespace exposes the desktop's IPC surface to the browser over
// Socket.IO, split into two mechanisms:
//
//   1. PUSH: a renderer sink (registered with the shared RendererBus) forwards
//      every main-process push to authed web sockets, applying a per-channel
//      allowlist + serialization. This is the same fan-out the desktop window
//      receives, so the two surfaces cannot drift.
//
//   2. RPC: a generic `rpc` event dispatches to the SAME IPC handler functions
//      the desktop uses (via the shared HandlerRegistry), after applying a
//      strict server-side allowlist + capability gating. NEVER blind-proxy the
//      full IPC surface; deny by default (OWASP: broken access control).
//
// Auth remains a simple in-memory session-token model gated on the existing
// WEBUI_PASSWORD settings.
//
// This file wires the namespace and hydrates each browser. The session model
// and the Web UI settings are in ./webui-namespace-session, the pushes in
// ./webui-namespace-push, and what a browser can send in
// ./webui-namespace-handlers.
import { FlushClientPushes } from './client-push';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ClientManager } from '../ClientManager';
import { Manager as GroupManager } from '../GroupManager';
import { Manager as MonitoringTargetManager } from '../MonitoringTargetManager';
import { Manager as MonitoringActionFavourites } from '../MonitoringActionFavourites';
import { Manager as DummyClientManager } from '../DummyClientManager';
import { Manager as FreeKioskManager } from '../FreeKioskManager';
import { Manager as AlertsManager } from '../AlertsManager';
import { Manager as TagManager } from '../TagManager';
import { Manager as SettingsManager } from '../SettingsManager';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as ScriptWhitelistManager } from '../ScriptWhitelistManager';
import { Manager as ModeManager } from '../ModeManager';
import { ToPublicClient, ToPublicGroup } from './serializers';
import { GetOpenShowID } from '../../main/open-show-id';
import { GetRainbowMode } from '../../main/rainbow-mode';
import {
  READ_CHANNELS,
  IDENTIFY_CHANNELS,
  CLIENT_CHANNELS,
  GROUP_CHANNELS,
  MONITORING_CHANNELS,
  ALERT_CHANNELS,
  UNASSIGNED_CHANNELS,
  EDIT_CHANNELS,
  SCRIPT_CHANNELS,
  WOL_CHANNELS,
  PUSH_ALLOWLIST,
  SUPPRESSED_BULK_ACTIONS,
  ToPublicSettings,
} from '../RemoteAccess';
import { MaskSecrets } from '../RemoteAccess/stored-secrets';
import {
  AuthorizeWebChannel,
  ClearLoginFailures,
  GetPublicConfig,
  GetWebConfig,
  IsAuthed,
  IssueToken,
  IsValidToken,
  LOGIN_LOCKOUT_MS,
  LOGIN_MAX_FAILURES,
  LoginRetryAfterMs,
  PasscodeMatches,
  RecordLoginFailure,
  SESSION_SWEEP_INTERVAL_MS,
  SESSION_TTL_MS,
  SweepExpiredSessions,
  SweepLoginAttempts,
  WebSessions,
} from './webui-namespace-session';
import type { WebIOServer, WebNamespace, WebSocket } from './webui-namespace-session';
import { RegisterWebUiPushSinks, ResetWebBaselines } from './webui-namespace-push';
import {
  GreetWebUiSocket,
  RegisterAuthHandlers,
  RegisterRainbowHandlers,
  RegisterRpcBridge,
  RegisterStreamHandlers,
} from './webui-namespace-handlers';

const Logger = CreateLogger('WebServer');

// --- Capability model -----------------------------------------------------
// Lives in ../RemoteAccess, shared with the ShowTrak Remote surface on `/sdk`.
// Two hand-maintained copies of a security allowlist is precisely the drift that
// becomes a vulnerability, so both surfaces read ONE definition and differ only
// in the settings prefix their permissions come from.
//
// The WEB_* aliases below are kept because they are the names this namespace,
// its tests, and anything reasoning about "what the browser may reach" have
// always used. They are aliases, not copies.
const WEB_READ_CHANNELS = READ_CHANNELS;
const WEB_IDENTIFY_CHANNELS = IDENTIFY_CHANNELS;
const WEB_CLIENT_CHANNELS = CLIENT_CHANNELS;
const WEB_GROUP_CHANNELS = GROUP_CHANNELS;
const WEB_MONITORING_CHANNELS = MONITORING_CHANNELS;
const WEB_ALERT_CHANNELS = ALERT_CHANNELS;
const WEB_UNASSIGNED_CHANNELS = UNASSIGNED_CHANNELS;
const WEB_EDIT_CHANNELS = EDIT_CHANNELS;
const WEB_SCRIPT_CHANNELS = SCRIPT_CHANNELS;
const WEB_WOL_CHANNELS = WOL_CHANNELS;
const WEB_PUSH_ALLOWLIST = PUSH_ALLOWLIST;
const WEB_SUPPRESSED_BULK_ACTIONS = SUPPRESSED_BULK_ACTIONS;

// Emit the full initial state using the SAME channels the desktop renderer
// consumes, so the shared renderer hydrates identically on both surfaces.
async function SendWebUiInitialState(socket: WebSocket): Promise<void> {
  try {
    if (!(await IsAuthed(socket))) return;
    // First of all: a browser that was away while another show was opened starts
    // afresh instead of taking the lists below into the old show's page.
    socket.emit('ShowOpened', GetOpenShowID());
    // Settings go first so the client list below is laid out with the
    // server's column count rather than the renderer's default.
    try {
      socket.emit('UpdateSettings', ToPublicSettings(await SettingsManager.GetAll()), []);
    } catch {
      /* intentional: the renderer falls back to its default layout */
    }

    const [cErr, clients] = await ClientManager.GetAll();
    const [gErr, groups] = await GroupManager.GetAll();
    // Every other browser is brought up to date first, so the shared
    // patch baselines can restart from exactly the list this one gets.
    FlushClientPushes();
    const Views = cErr || !clients ? [] : clients.map(ToPublicClient);
    ResetWebBaselines(Views);
    socket.emit('SetFullClientList', Views, gErr ? [] : (groups || []).map(ToPublicGroup));

    const [mErr, monitors] = await MonitoringTargetManager.GetAll();
    socket.emit(
      'SetFullMonitoringTargetList',
      mErr ? [] : MaskSecrets('SetFullMonitoringTargetList', monitors || [])
    );

    // The favourite list is what the browser's right-click menu is built
    // from, so it has to arrive with the first paint like the monitor list
    // itself; otherwise a freshly-loaded browser shows no starred actions
    // until someone happens to star/unstar one and triggers a push.
    try {
      await MonitoringActionFavourites.Init();
      socket.emit('SetFullMonitoringActionFavouriteList', MonitoringActionFavourites.GetAll());
    } catch {
      socket.emit('SetFullMonitoringActionFavouriteList', []);
    }

    const [dErr, dummies] = await DummyClientManager.GetAll();
    socket.emit('SetFullDummyClientList', dErr ? [] : dummies || []);

    const [kErr, kiosks] = await FreeKioskManager.GetAll();
    socket.emit('SetFullFreeKioskTerminalList', kErr ? [] : kiosks || []);

    const [aErr, rules] = await AlertsManager.GetAll();
    socket.emit(
      'SetFullAlertRuleList',
      aErr ? [] : MaskSecrets('SetFullAlertRuleList', rules || [])
    );

    // Tile tag badges are derived from this list, so it has to arrive with
    // the first paint just like the client list itself.
    socket.emit('SetTagList', (await TagManager.GetAllViews()) || []);

    let scripts: unknown[] = [];
    try {
      // Decorate with per-show whitelist scopes (Whitelist: null when
      // unrestricted) so the browser context menu can hide a script for
      // non-whitelisted clients, matching the desktop push.
      scripts = await ScriptWhitelistManager.DecorateCatalog(
        (await ScriptManager.GetScripts()) || []
      );
    } catch {
      /* intentional: fall back to an empty script list if the read fails */
    }
    socket.emit('SetScriptList', scripts);

    socket.emit('ModeUpdated', ModeManager.Get());
    socket.emit('AlertActionsUpdated', AlertsManager.GetActionsEnabled());
    // Sent off as well as on: a browser that reconnects across a restart
    // must drop a rainbow the new process no longer has.
    socket.emit('RainbowModeUpdated', GetRainbowMode());
  } catch (e) {
    Logger.error('Web UI initial state failed:', e);
  }
}

// Re-evaluate every live session whenever the Web UI enable/protection/passcode
// settings change. Without this, enabling protection (or changing the passcode)
// would never re-prompt already-connected browsers, and disabling the Web UI
// would not eject in-flight sessions: the reported bug.
async function HandleWebUiSettingsChanged(ui: WebNamespace): Promise<void> {
  // Drop every token: reconnects and the re-greeting below must pass the NEW
  // gate. A session that is still valid simply re-authenticates seamlessly
  // (its stored passcode still matches); one that isn't is forced to log in.
  WebSessions.clear();
  let Cfg;
  try {
    Cfg = await GetWebConfig();
  } catch {
    return;
  }
  // Only sessions that need no passcode (enabled + protection off/unset) stay
  // implicitly authed; everyone else is dropped to unauthed. This also stops
  // the renderer sink (which reads socket.Authed) from pushing to them.
  const ImplicitlyAuthed = Cfg.Enabled && !Cfg.RequireAuth;
  const sockets =
    ui.sockets && typeof ui.sockets.values === 'function' ? Array.from(ui.sockets.values()) : [];
  for (const socket of sockets) {
    try {
      socket.Authed = ImplicitlyAuthed;
      socket.SessionToken = null;
      // Re-greet so the client re-runs its auth decision: show the passcode
      // keypad, the disabled notice, or silently re-hydrate as appropriate.
      socket.emit('hello', await GetPublicConfig(socket));
    } catch {
      /* one bad socket must not block re-evaluation of the rest */
    }
  }
}

// Wire the `/ui` namespace onto the provided Socket.IO server. `_ServerManager`
// is retained for signature compatibility; script dispatch now flows through the
// shared IPC handlers.
function SetupWebUiNamespace(io: WebIOServer, _ServerManager?: unknown) {
  const ui = io.of('/ui') as WebNamespace;

  // Periodically evict lapsed sessions and stale login-attempt records so neither
  // map grows unbounded over a long-running server. Unref'd so it never keeps the
  // process alive on its own.
  const SweepTimer = setInterval(() => {
    const Now = Date.now();
    SweepExpiredSessions(Now);
    SweepLoginAttempts(Now);
  }, SESSION_SWEEP_INTERVAL_MS);
  if (SweepTimer && typeof SweepTimer.unref === 'function') SweepTimer.unref();

  RegisterWebUiPushSinks(ui);

  BroadcastManager.on('WebUiSettingsChanged', () => {
    HandleWebUiSettingsChanged(ui).catch((e) =>
      Logger.error('Web UI settings change handling failed:', e)
    );
  });

  // Validate any token presented in the handshake so reconnects stay logged in.
  ui.use((socket, next) => {
    try {
      const Token =
        (socket.handshake.auth && socket.handshake.auth.token) ||
        (socket.handshake.query && socket.handshake.query.token) ||
        null;
      socket.Authed = IsValidToken(Token, Date.now());
      socket.SessionToken = socket.Authed ? Token : null;
    } catch {
      socket.Authed = false;
    }
    next();
  });

  // Every socket.on below MUST be registered before the first `await`. Socket.IO
  // dispatches an incoming event to whatever listeners exist at that moment and
  // drops it otherwise, and the browser answers `hello` straight away (rpc
  // Settings:Get, or auth:login with a stored passcode). When the listeners were
  // attached after the initial-state reads, a slow first read lost that race and
  // the ack never came, leaving the browser on "Connecting..." for good.
  ui.on('connection', (socket) => {
    try {
      Logger.log('Web UI connected', { id: socket.id, ip: socket.handshake.address });
    } catch {
      /* intentional: connection logging is best-effort */
    }

    RegisterAuthHandlers(socket, SendWebUiInitialState);
    RegisterRpcBridge(socket);
    RegisterStreamHandlers(socket);
    RegisterRainbowHandlers(socket);

    // Greet only now that every handler above is listening.
    return GreetWebUiSocket(socket, SendWebUiInitialState);
  });

  return ui;
}

export {
  SetupWebUiNamespace,
  WEB_READ_CHANNELS,
  WEB_IDENTIFY_CHANNELS,
  WEB_EDIT_CHANNELS,
  WEB_CLIENT_CHANNELS,
  WEB_GROUP_CHANNELS,
  WEB_MONITORING_CHANNELS,
  WEB_ALERT_CHANNELS,
  WEB_UNASSIGNED_CHANNELS,
  WEB_SCRIPT_CHANNELS,
  WEB_WOL_CHANNELS,
  WEB_PUSH_ALLOWLIST,
  WEB_SUPPRESSED_BULK_ACTIONS,
  AuthorizeWebChannel,
  IssueToken,
  IsValidToken,
  SweepExpiredSessions,
  LoginRetryAfterMs,
  RecordLoginFailure,
  ClearLoginFailures,
  SweepLoginAttempts,
  PasscodeMatches,
  SESSION_TTL_MS,
  LOGIN_MAX_FAILURES,
  LOGIN_LOCKOUT_MS,
};
