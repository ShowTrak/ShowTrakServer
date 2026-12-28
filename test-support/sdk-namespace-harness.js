// Shared setup for the `/sdk` namespace tests (dist/Modules/Server/sdk-namespace.js),
// split out of the original test/sdk-namespace.test.js and used by
// sdk-namespace.test.js, sdk-namespace-push.test.js and
// sdk-namespace-commands.test.js.
//
// Only the managers, ControlService and the renderer bus are stubbed. The REAL
// serializers run, and the real `PasscodeMatches` from webui-namespace performs
// the constant-time comparison.
//
// Every mock reads the calling test file's current `state` through `getState()`
// at call time, never a captured copy: the test files reset it per test and
// replace it wholesale (`state = freshState()`). Bind the helpers once per file
// with createSdkNamespaceHarness(() => state).
//
// test/server-namespace-mock-coverage.test.js checks the manager stubs below
// against every manager sdk-namespace and its handshake require.
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { loadWithMocks } = require('./load-with-mocks');

const SDK_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'sdk-namespace.js');

const loggerStub = {
  CreateLogger: () => ({
    log: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    success: () => {},
    database: () => {},
    databaseError: () => {},
  }),
};

// Mutable state every mock reads, reset per test.
function freshState(getState) {
  return {
    settings: { SDK_API_ENABLED: 1, SDK_API_KEY: 'a'.repeat(48) },
    settingsGetThrows: false,
    audited: [],
    settingsSetThrows: false,
    settingsSet: [],
    clients: [null, [{ UUID: 'client-1', Nickname: 'FOH', Slug: 'foh', Online: true }]],
    groups: [null, [{ GroupID: 1, Title: 'Front', Weight: 0, Slug: 'front' }]],
    monitors: [null, [{ TargetID: 7, Nickname: 'UPS', Slug: 'ups', Online: true }]],
    dummies: [null, [{ UUID: 'd-1', DummyID: 'proj', Nickname: 'Projector' }]],
    kiosks: [null, [{ UUID: 'k-1', Slug: 'lobby', Nickname: 'Lobby Tablet', Online: true }]],
    tags: [{ TagID: 1, Slug: 'foh' }],
    scripts: [{ ID: 'restart', Name: 'Restart' }],
    mode: 'SHOW',
    alertsEnabled: true,
    monitorsThrow: false,
    dummiesThrow: false,
    kiosksThrow: false,
    tagsThrow: false,
    scriptsThrow: false,
    controlCalls: [],
    controlResult: { ok: true, detail: 'done' },
    controlThrows: false,
    // Pairing: what RemoteDeviceManager was asked, and what it should answer.
    verifyCalls: [],
    redeemCalls: [],
    pairCalls: [],
    devicesByToken: {},
    validPairingCodes: new Set(),
    pairResult: [null, { DeviceID: 'device-1', DeviceToken: 'minted-token' }],
    // The shared IPC handlers the rpc bridge dispatches to: the SAME registry
    // the desktop uses, which is the whole point of the bridge.
    rpcCalls: [],
    // Live-level streams opened and closed through the /sdk socket events.
    liveOpened: [],
    liveClosed: [],
    handlers: {
      GetClient: (...args) => {
        getState().rpcCalls.push(['GetClient', ...args]);
        return [null, { UUID: 'client-1' }];
      },
      UpdateClient: (...args) => {
        getState().rpcCalls.push(['UpdateClient', ...args]);
        return [null, true];
      },
      CreateGroup: (...args) => {
        getState().rpcCalls.push(['CreateGroup', ...args]);
        return [null, { GroupID: 3 }];
      },
      ExecuteScript: (...args) => {
        getState().rpcCalls.push(['ExecuteScript', ...args]);
        return [null, true];
      },
    },
  };
}

function control(getState, name) {
  return (...args) => {
    getState().controlCalls.push([name, ...args]);
    if (getState().controlThrows) throw new Error('control blew up');
    return getState().controlResult;
  };
}

const CONTROL_METHODS = [
  'WakeAll',
  'WakeClient',
  'WakeGroup',
  'WakeTag',
  'RunScriptOnAll',
  'RunScriptOnClient',
  'RunScriptOnGroup',
  'RunScriptOnTag',
  'TriggerEventOnAll',
  'TriggerEventOnClient',
  'TriggerEventOnGroup',
  'TriggerEventOnTag',
  'SetAlertsEnabled',
  'ToggleAlerts',
  'SetMode',
  'ToggleMode',
  'Identify',
  'StopIdentify',
  'OpenClientModal',
  'CloseModals',
  'SetView',
  'ToggleCompactView',
  'RunMonitorAction',
  'FreeKioskCommandOnTerminal',
  'FreeKioskCommandOnGroup',
  'FreeKioskCommandOnTag',
  'FreeKioskCommandOnAll',
  'DummyHeartbeat',
  'RetryFailedExecutions',
  'ClearSettledExecutions',
  'SaveShow',
  'Shutdown',
  'ShutdownForce',
];

/** The main-process modules the namespace reaches: the renderer bus, live levels, IPC handlers. */
function mainProcessStubs(getState, sinks) {
  return {
    '../../main/renderer-bus': { RegisterRendererSink: (fn) => sinks.push(fn) },
    '../AuditLog/edits': { RecordAction: (Entry) => getState().audited.push(Entry) },
    // webui-namespace loads for real (we want its PasscodeMatches); these are
    // the extra siblings it pulls in.
    // The live levels hub reaches the real monitor manager (and its DB) from
    // main/, under a request string the stubs above do not cover.
    '../../main/monitoring-live': {
      OpenMonitorLiveLevels: (Key, TargetID, Send) => {
        getState().liveOpened.push({ Key, TargetID, Send });
        return { TargetID: Number(TargetID), Checks: [] };
      },
      CloseMonitorLiveLevels: (Key) => {
        getState().liveClosed.push(Key);
      },
    },
    '../../main/handler-registry': { GetHandler: (channel) => getState().handlers[channel] },
  };
}

function remoteDeviceManagerStub(getState) {
  return {
    // Pairing state. Stubbed for the usual reason (the real manager pulls in
    // ../DB), and kept in `state` so a test can assert what the handshake did:
    // whether it verified a token, minted one, or redeemed a pairing code.
    '../RemoteDeviceManager': {
      Manager: {
        Init: async () => {},
        Verify: async (Token) => {
          getState().verifyCalls.push(Token);
          return getState().devicesByToken[Token] || null;
        },
        RedeemPairingCode: (Code) => {
          getState().redeemCalls.push(Code);
          return getState().validPairingCodes.has(Code);
        },
        Pair: async (DeviceName, Platform) => {
          getState().pairCalls.push([DeviceName, Platform]);
          return getState().pairResult;
        },
      },
    },
  };
}

function settingsManagerStub(getState) {
  return {
    '../SettingsManager': {
      Manager: {
        GetValue: async (Key) => {
          if (getState().settingsGetThrows) throw new Error('settings unavailable');
          return getState().settings[Key];
        },
        GetAll: async () =>
          Object.entries(getState().settings).map(([Key, Value]) => ({ Key, Value })),
        Set: async (Key, Value) => {
          getState().settingsSet.push([Key, Value]);
          if (getState().settingsSetThrows) throw new Error('settings are read-only');
          getState().settings[Key] = Value;
        },
      },
    },
  };
}

/** The managers behind the entity lists a connecting socket is sent. */
function entityManagerStubs(getState) {
  return {
    '../ClientManager': { Manager: { GetAll: async () => getState().clients } },
    '../GroupManager': { Manager: { GetAll: async () => getState().groups } },
    '../MonitoringTargetManager': {
      Manager: {
        GetAll: async () => {
          if (getState().monitorsThrow) throw new Error('monitors unavailable');
          return getState().monitors;
        },
      },
    },
    // webui-namespace (loaded for real above) now hydrates the favourite list
    // on connect. Stub the manager so the real one (which requires ../DB and
    // opens sqlite at module load) is never pulled in here.
    '../MonitoringActionFavourites': {
      Manager: { Init: async () => undefined, GetAll: () => getState().actionFavourites || [] },
    },
    '../DummyClientManager': {
      Manager: {
        GetAll: async () => {
          if (getState().dummiesThrow) throw new Error('dummies unavailable');
          return getState().dummies;
        },
      },
    },
    '../FreeKioskManager': {
      Manager: {
        GetAll: async () => {
          if (getState().kiosksThrow) throw new Error('terminals unavailable');
          return getState().kiosks;
        },
      },
    },
    '../TagManager': {
      Manager: {
        GetAllViews: async () => {
          if (getState().tagsThrow) throw new Error('tags unavailable');
          return getState().tags;
        },
      },
    },
    '../ScriptManager': {
      Manager: {
        GetScripts: async () => {
          if (getState().scriptsThrow) throw new Error('scripts unavailable');
          return getState().scripts;
        },
      },
    },
    '../ScriptWhitelistManager': { Manager: { DecorateCatalog: async (C) => C } },
  };
}

/** The show-time state a connecting socket is sent: mode, alerts, adoption, executions. */
function showStateStubs(getState) {
  return {
    '../ModeManager': { Manager: { Get: () => getState().mode } },
    '../AlertsManager': {
      Manager: {
        GetActionsEnabled: () => getState().alertsEnabled,
        GetAll: async () => [null, getState().alertRules || []],
      },
    },
    '../AdoptionManager': {
      Manager: { GetClientsPendingAdoption: () => getState().pendingAdoption || [] },
    },
    '../ScriptExecutionManager': {
      Manager: {
        GetAllExecutions: async () => {
          if (getState().executionsThrow) throw new Error('executions unavailable');
          return getState().executions || [];
        },
      },
      // The real projection drops the live Client instance and timer handle;
      // a recognisable stand-in proves the snapshot went through it.
      ToPublicScriptExecution: (E) => ({
        RequestID: E.RequestID,
        Status: E.Status,
        Public: true,
      }),
    },
  };
}

/**
 * Load a fresh copy of the namespace module.
 *
 * Reloading per test matters: the per-IP throttle lives in a module-level Map,
 * so a shared instance would leak lockouts between tests.
 */
function loadSdk(getState) {
  const sinks = [];
  const ControlService = {};
  for (const Name of CONTROL_METHODS) ControlService[Name] = control(getState, Name);
  // A real emitter, so the revocation-ejection listener the namespace registers
  // can actually be fired by a test.
  const broadcast = new EventEmitter();

  const Mod = loadWithMocks(
    SDK_PATH,
    {
      '../Logger': loggerStub,
      ...mainProcessStubs(getState, sinks),
      '../Broadcast': { Manager: broadcast },
      ...remoteDeviceManagerStub(getState),
      '../Config': { Config: { Production: false } },
      '../ControlService': { ControlService },
      ...settingsManagerStub(getState),
      ...entityManagerStubs(getState),
      ...showStateStubs(getState),
    },
    // RemoteAccess owns the capability model the rpc bridge authorises against.
    // It reads the same mocked SettingsManager/ModeManager, so a cached copy
    // would serve the first load's mocks to every later one.
    {
      alsoEvict: [
        require('node:path').join(__dirname, '..', 'dist', 'Modules', 'RemoteAccess', 'index.js'),
      ],
    }
  );

  return { Mod, sinks, ControlService, broadcast };
}

/** A fake `/sdk` namespace, capturing what SetupSdkNamespace wires onto it. */
function fakeNamespace() {
  const NS = {
    middleware: null,
    connectionHandler: null,
    socketSet: new Set(),
    use(fn) {
      NS.middleware = fn;
    },
    on(event, fn) {
      if (event === 'connection') NS.connectionHandler = fn;
    },
    sockets: {
      values: () => NS.socketSet.values(),
    },
  };
  return NS;
}

function fakeSocket({
  id = 'sock-1',
  address = '10.0.0.5',
  apiKey,
  auth,
  emitThrows = false,
} = {}) {
  const Socket = {
    id,
    // `auth` wins when given, so pairing/device handshakes can be built directly;
    // `apiKey` remains the shorthand every pre-existing test uses.
    handshake: { address, auth: auth || (apiKey === undefined ? {} : { apiKey }) },
    emitted: [],
    handlers: {},
    disconnected: false,
    emit(event, ...args) {
      if (emitThrows) throw new Error('socket is dead');
      Socket.emitted.push([event, ...args]);
      return true;
    },
    on(event, fn) {
      Socket.handlers[event] = fn;
    },
    disconnect() {
      Socket.disconnected = true;
    },
    // The connection under the socket: closing it ends the session as well.
    conn: {
      close() {
        Socket.disconnected = true;
      },
    },
  };
  return Socket;
}

/** A socket presenting the device token the tests register as paired. */
function deviceSocket(overrides = {}) {
  return fakeSocket({ auth: { deviceToken: 'good-token' }, ...overrides });
}

/** Boot the namespace and hand back everything a test needs to drive it. */
function boot(getState) {
  const { Mod, sinks, ControlService, broadcast } = loadSdk(getState);
  const NS = fakeNamespace();
  Mod.SetupSdkNamespace({ of: () => NS });
  return {
    Mod,
    NS,
    ControlService,
    broadcast,
    push: (...args) => sinks.forEach((S) => S(...args)),
  };
}

/** Run the handshake middleware and resolve with the error it passed (or null). */
function handshake(NS, socket) {
  return new Promise((resolve) => {
    NS.middleware(socket, (err) => resolve(err || null));
  });
}

/**
 * The state-reading helpers, bound to one test file's `state`: `getState`
 * returns that file's current state object.
 */
function createSdkNamespaceHarness(getState) {
  return {
    freshState: () => freshState(getState),
    loadSdk: () => loadSdk(getState),
    boot: () => boot(getState),
  };
}

module.exports = {
  CONTROL_METHODS,
  createSdkNamespaceHarness,
  deviceSocket,
  fakeNamespace,
  fakeSocket,
  handshake,
};
