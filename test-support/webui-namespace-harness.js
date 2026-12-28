// Drives the Web UI namespace (dist/Modules/Server/webui-namespace.js) for the
// Web UI tests split out of the original test/server.test.js: server.test.js,
// server-webui-permissions.test.js and server-webui-push.test.js.
//
// test/server-namespace-mock-coverage.test.js checks the manager stubs below
// against every manager webui-namespace requires.
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks, serverPath, loggerStub, makeSocket } = require('./server-module-harness');

// Helpers to drive the Web UI namespace.
// options: { mode: 'SHOW'|'EDIT', handlers: { [channel]: fn }, sinks: [] }
function loadWebUi(settings, options = {}) {
  const mode = options.mode || 'SHOW';
  const handlers = options.handlers || {};
  const sinks = options.sinks || [];
  // A fresh event bus per load so the namespace's `WebUiSettingsChanged`
  // listener is isolated from other tests (and controllable via `__broadcast`).
  const broadcast = options.broadcast || new EventEmitter();
  const managers = {
    '../Logger': loggerStub,
    '../Config': { Config: { Application: { Version: '9.9.9' } } },
    '../Broadcast': { Manager: broadcast },
    '../ClientManager': {
      Manager: {
        GetAll: async () => [null, [{ UUID: 'u1', Nickname: 'PC' }]],
        Get: async (uuid) =>
          uuid === 'u1' ? [null, { UUID: 'u1', MacAddress: 'aa:bb' }] : ['not_found', null],
      },
    },
    '../GroupManager': {
      Manager: { GetAll: async () => [null, [{ GroupID: 1, Title: 'G', Weight: 1 }]] },
    },
    '../MonitoringTargetManager': { Manager: { GetAll: async () => [null, []] } },
    // Same DB-at-module-load reason as the whitelist/tag stubs below: the real
    // favourites manager opens sqlite. Init is a no-op and GetAll returns the
    // list the initial-state push emits.
    '../MonitoringActionFavourites': {
      Manager: { Init: async () => undefined, GetAll: () => [] },
    },
    '../FreeKioskManager': { Manager: { GetAll: async () => [null, []] } },
    '../DummyClientManager': { Manager: { GetAll: async () => [null, []] } },
    '../AlertsManager': { Manager: { GetAll: async () => [null, []] } },
    '../SettingsManager': {
      Manager: {
        GetValue: async (key) => settings[key],
        // The full settings rows, as SettingsManager.GetAll returns them.
        GetAll: async () => options.settingRows || [],
      },
    },
    // What the audit log is told: the real one writes to a database of its own.
    '../AuditLog/edits': {
      RecordAction: (Entry) => (options.audited || []).push(Entry),
    },
    '../WOLManager': { Manager: { Wake: async () => [null, 'magic packet sent'] } },
    '../ScriptManager': {
      Manager: { GetScripts: async () => [{ ID: 's1', Name: 'Deploy', Weight: 1 }] },
    },
    // Mock the whitelist manager so the real one (which requires ../DB and opens
    // a live sqlite connection at module load) is never pulled in. Without this
    // the initial-state push touches the real DB, whose load-time async behavior
    // is environment-dependent and cancels these tests on CI (the event loop
    // drains mid-test). DecorateCatalog is identity here; scope decoration is
    // covered by the ScriptWhitelistManager suite.
    '../ScriptWhitelistManager': { Manager: { DecorateCatalog: async (scripts) => scripts } },
    // Same reason: TagManager also requires ../DB at module load. Leaving it
    // unmocked opened the real sqlite connection here and hung the whole run on
    // Linux CI (the file's process never exited; the job burned until it was
    // killed). Any manager added to webui-namespace.ts needs a stub here.
    '../TagManager': { Manager: { GetAllViews: async () => [] } },
    '../ModeManager': { Manager: { Get: () => mode } },
    '../../main/renderer-bus': {
      RegisterRendererSink: (fn) => {
        sinks.push(fn);
        return () => {};
      },
      PushToRenderers: () => {},
    },
    // The live levels hub reaches the real monitor manager (and its DB) from
    // main/, under a request string the stubs above do not cover.
    '../../main/monitoring-live': {
      OpenMonitorLiveLevels: () => ({ TargetID: 0, Checks: [] }),
      CloseMonitorLiveLevels: () => undefined,
    },
    '../../main/handler-registry': {
      GetHandler: (channel) => handlers[channel],
      HasHandler: (channel) => typeof handlers[channel] === 'function',
      RegisterHandler: () => {},
    },
  };
  // RemoteAccess owns the capability model both remote surfaces share, and it
  // reads the same mocked SettingsManager/ModeManager. Cached, it would serve
  // the FIRST test's settings to every later load.
  const mod = loadWithMocks(serverPath('webui-namespace.js'), managers, {
    alsoEvict: [path.join(__dirname, '..', 'dist', 'Modules', 'RemoteAccess', 'index.js')],
  });
  mod.__broadcast = broadcast;
  return mod;
}

function makeUiIo() {
  const ns = new EventEmitter();
  ns.middlewares = [];
  ns.use = (fn) => ns.middlewares.push(fn);
  ns._connection = null;
  ns.sockets = new Map();
  const realOn = ns.on.bind(ns);
  ns.on = (event, handler) => {
    if (event === 'connection') ns._connection = handler;
    return realOn(event, handler);
  };
  return { of: () => ns, _ns: ns };
}

// Connect a fake socket through the middleware + connection handler.
async function connectUiSocket(io) {
  const socket = makeSocket({ auth: {}, query: {}, address: '127.0.0.1' });
  io._ns.sockets.set(socket.id, socket);
  await new Promise((resolve) => io._ns.middlewares[0](socket, resolve));
  await io._ns._connection(socket);
  return socket;
}

module.exports = { loadWebUi, makeUiIo, connectUiSocket };
