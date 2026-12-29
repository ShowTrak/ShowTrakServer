// Shared setup for the broadcast bridge tests (dist/main/broadcast-bridge.js),
// split out of the original test/main-broadcast-bridge.test.js and used by
// main-broadcast-bridge.test.js, main-broadcast-bridge-clients.test.js and
// main-broadcast-bridge-monitoring.test.js. The header of the first explains
// what these tests pin.
//
// Loading this module installs the module mocks, loads the REAL bridge under
// them and registers it once, as the composition root does. Each test file
// registers `test.after(() => restore())` and `test.beforeEach(reset)`, as the
// original file did. The bridge keeps module-level state that reset() cannot
// clear (online transitions, desktop baselines, monitoring signatures, the
// script fingerprint), so tests that build on it share a file, in order.
//
// test/server-namespace-mock-coverage.test.js checks the manager stubs below
// against every manager the bridge requires.
const { EventEmitter } = require('node:events');

const {
  installModuleMocks,
  matchesModule,
  recordingManager,
} = require('../test/helpers/main-mocks');

const pushes = [];
const logs = { errors: [] };
const deployments = { trigger: [], scheduled: 0, reconciled: [] };
const history = [];

const state = {
  hasWindow: true,
  cooldownMs: 60_000,
  settings: [{ Key: 'A' }],
  settingGroups: [{ Group: 'G' }],
  clients: [null, [{ UUID: 'client-1' }]],
  groups: [null, [{ GroupID: 1 }]],
  targets: [null, [{ TargetID: 1 }]],
  dummies: [null, [{ UUID: 'dummy-1' }]],
  rules: [null, [{ AlertRuleID: 1 }]],
  tags: [{ TagID: 1 }],
  variables: [{ VariableID: 1 }],
  scripts: [{ ID: 'a' }],
  decorated: [{ ID: 'a', Whitelist: null }],
  fingerprint: 'fp-1',
  directoryMissing: false,
  directoryReturned: false,
  routes: [{ Path: '/a' }],
  isSerialCritical: [null, false],
  isNameCritical: [null, false],
  isApplicationCritical: [null, false],
  alertsReject: false,
  deployRejects: false,
  orphanResult: [null],
};

const bus = new EventEmitter();
const modeBus = new EventEmitter();

function alertHandler(name) {
  return () => {
    if (state.alertsReject) return Promise.reject(new Error(`${name} failed`));
    return Promise.resolve();
  };
}

const alertsMgr = recordingManager({
  HandleUSBDeviceConnected: alertHandler('HandleUSBDeviceConnected'),
  HandleUSBDeviceDisconnected: alertHandler('HandleUSBDeviceDisconnected'),
  HandleCriticalUSBDeviceConnected: alertHandler('HandleCriticalUSBDeviceConnected'),
  HandleCriticalUSBDeviceDisconnected: alertHandler('HandleCriticalUSBDeviceDisconnected'),
  HandleNonCriticalUSBDeviceConnected: alertHandler('HandleNonCriticalUSBDeviceConnected'),
  HandleNonCriticalUSBDeviceDisconnected: alertHandler('HandleNonCriticalUSBDeviceDisconnected'),
  HandleApplicationStarted: alertHandler('HandleApplicationStarted'),
  HandleApplicationStopped: alertHandler('HandleApplicationStopped'),
  HandleCriticalApplicationStarted: alertHandler('HandleCriticalApplicationStarted'),
  HandleCriticalApplicationStopped: alertHandler('HandleCriticalApplicationStopped'),
  HandleNonCriticalApplicationStarted: alertHandler('HandleNonCriticalApplicationStarted'),
  HandleNonCriticalApplicationStopped: alertHandler('HandleNonCriticalApplicationStopped'),
  HandleAudioDeviceChange: alertHandler('HandleAudioDeviceChange'),
  HandleClientUpdated: alertHandler('HandleClientUpdated'),
  HandleMonitoringTargetUpdated: alertHandler('HandleMonitoringTargetUpdated'),
  HandleScriptExecutionUpdated: alertHandler('HandleScriptExecutionUpdated'),
  GetAll: () => state.rules,
});

const clientMgr = recordingManager({
  GetAll: () => state.clients,
  ClearCache: async () => undefined,
  IsUSBDeviceCritical: () => state.isSerialCritical,
  IsUSBNameCritical: () => state.isNameCritical,
  IsApplicationCritical: () => state.isApplicationCritical,
});
const settingsMgr = recordingManager({
  GetAll: () => state.settings,
  GetGroups: () => state.settingGroups,
});
const groupMgr = recordingManager({
  GetAll: () => state.groups,
  ReconcileOrphanedGroups: () => state.orphanResult,
});
const targetMgr = recordingManager({ GetAll: () => state.targets });
const dummyMgr = recordingManager({ GetAll: () => state.dummies });
const tagMgr = recordingManager({ GetAllViews: () => state.tags });
const variableMgr = recordingManager({ GetAllViews: () => state.variables });
const fogMgr = recordingManager({
  GetTasks: () => [null, [{ FogTaskRecordID: 1 }]],
  GetStatus: () => ({ Healthy: true }),
  SettingsChanged: async () => undefined,
});
const audioMgr = recordingManager({ GetAll: () => [null, []] });
const scriptMgr = recordingManager({
  GetScripts: () => state.scripts,
  GetDeploymentFingerprint: () => state.fingerprint,
  IsCurrentDeployment: async (Reported) => Reported === state.fingerprint,
  IsDirectoryMissing: () => state.directoryMissing,
  // Once, as the real one answers it.
  TakeDirectoryReturn: () => {
    const Returned = state.directoryReturned && !state.directoryMissing;
    if (Returned) state.directoryReturned = false;
    return Returned;
  },
});
const whitelistMgr = recordingManager({ DecorateCatalog: () => state.decorated });
const adoptionMgr = recordingManager({
  GetClientsPendingAdoption: () => [{ UUID: 'pending-1' }],
  ClearAllDevicesPendingAdoption: async () => undefined,
});
const serverMgr = recordingManager({ SendMessageByGroup: async () => undefined });

const loggerStub = {
  CreateLogger: () => ({
    log: () => {},
    info: () => {},
    warn: () => {},
    error: (...args) => logs.errors.push(args),
    debug: () => {},
    success: () => {},
    database: () => {},
    databaseError: () => {},
  }),
};

const restore = installModuleMocks([
  { match: matchesModule('electron/main'), value: { ipcMain: { handle() {} } } },
  { match: matchesModule('/Modules/Logger'), value: loggerStub },
  {
    match: matchesModule('/Modules/Config/constants'),
    get value() {
      return { ONLINE_DEPLOY_COOLDOWN_MS: state.cooldownMs };
    },
  },
  {
    match: matchesModule('./renderer-bus'),
    value: { PushToRenderers: (...args) => pushes.push(args) },
  },
  { match: matchesModule('./app-window'), value: { hasMainWindow: () => state.hasWindow } },
  {
    match: matchesModule('./deployment'),
    value: {
      TriggerScriptDeployment: async (...args) => {
        deployments.trigger.push(args);
        if (state.deployRejects) throw new Error('deployment failed');
      },
      ScheduleScriptChangeDeployment: () => {
        deployments.scheduled += 1;
      },
      ReconcileDeploymentQueueAfterExecutions: (e) => deployments.reconciled.push(e),
    },
  },
  {
    match: matchesModule('./monitoring-history'),
    value: {
      recordMonitoringHistorySample: (v) => history.push(['monitoring', v]),
      syncMonitoringHistoryStore: (v) => history.push(['sync-monitoring', v]),
      recordDummyHistorySample: (v) => history.push(['dummy', v]),
      syncDummyHistoryStore: (v) => history.push(['sync-dummy', v]),
      recordClientHistorySample: (v) => history.push(['client', v]),
      syncClientHistoryStore: (v) => history.push(['sync-client', v]),
      // System-check timelines are recorded beside the client's own; not
      // asserted here (see system-checks.test.js).
      recordClientSystemCheckHistorySamples: () => {},
      syncClientSystemCheckHistoryStore: () => {},
      recordClientStorageHistorySamples: () => {},
      syncClientStorageHistoryStore: () => {},
      recordClientServiceHistorySamples: () => {},
      syncClientServiceHistoryStore: () => {},
    },
  },
  {
    match: matchesModule('/Modules/ScriptExecutionManager'),
    value: {
      // Marker projection: asserting on it proves the raw entries (which carry
      // unserializable handles) never reach the renderer.
      ToPublicScriptExecution: (e) => ({ Projected: true, Name: e && e.Script && e.Script.Name }),
    },
  },
  { match: matchesModule('/Modules/SettingsManager'), value: { Manager: settingsMgr } },
  { match: matchesModule('/Modules/ClientManager'), value: { Manager: clientMgr } },
  { match: matchesModule('/Modules/GroupManager'), value: { Manager: groupMgr } },
  { match: matchesModule('/Modules/MonitoringTargetManager'), value: { Manager: targetMgr } },
  { match: matchesModule('/Modules/DummyClientManager'), value: { Manager: dummyMgr } },
  // Unstubbed, the real manager requires ../DB and opens a live sqlite
  // connection at module load: green locally, fails on CI where there is no
  // database. broadcast-bridge calls GetAll and Reload.
  {
    match: matchesModule('/Modules/FreeKioskManager'),
    value: { Manager: { GetAll: async () => [null, []], Reload: async () => [null, []] } },
  },
  // Same trap as FreeKioskManager above: the real favourites manager pulls in
  // ../DB at module load. broadcast-bridge calls Reload (on re-hydrate) and
  // Init + GetAll (when pushing the list).
  {
    match: matchesModule('/Modules/MonitoringActionFavourites'),
    value: {
      Manager: {
        Init: async () => {},
        Reload: async () => {},
        GetAll: () => state.favourites || [],
      },
    },
  },
  { match: matchesModule('/Modules/AlertsManager'), value: { Manager: alertsMgr } },
  { match: matchesModule('/Modules/TagManager'), value: { Manager: tagMgr } },
  { match: matchesModule('/Modules/VariableManager'), value: { Manager: variableMgr } },
  { match: matchesModule('/Modules/FogManager'), value: { Manager: fogMgr } },
  { match: matchesModule('/Modules/AudioAssetManager'), value: { Manager: audioMgr } },
  { match: matchesModule('/Modules/ScriptManager'), value: { Manager: scriptMgr } },
  { match: matchesModule('/Modules/ScriptWhitelistManager'), value: { Manager: whitelistMgr } },
  { match: matchesModule('/Modules/AdoptionManager'), value: { Manager: adoptionMgr } },
  { match: matchesModule('/Modules/Server'), value: { Manager: serverMgr } },
  { match: matchesModule('/Modules/ModeManager'), value: { Manager: modeBus } },
  { match: matchesModule('/Modules/Broadcast'), value: { Manager: bus } },
  { match: matchesModule('/Modules/OSC'), value: { OSC: { GetRoutes: () => state.routes } } },
]);

// normalizeUSBNameKey is pure and lives beside ClientManager; keep the real one.
const { normalizeUSBNameKey } = require('../dist/Modules/ClientManager/normalizers');

const Bridge = require('../dist/main/broadcast-bridge');
// The real push pipeline the bridge queues client changes into.
const ClientPush = require('../dist/Modules/Server/client-push');

// Wiring is NOT a module-load side effect; the composition root calls this once
// after the managers are initialized. Do the same here, exactly once, so the
// emit-driven tests below reach the real handlers.
Bridge.RegisterBroadcastBridge();

/** Let a handler's floating promise chain settle. */
async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Emit a broadcast event and wait for its async handler to finish. */
async function emit(event, ...args) {
  bus.emit(event, ...args);
  await flush();
}

function reset() {
  ClientPush.ResetClientPushes();
  Bridge.ResetScriptExecutionPushes();
  state.hasWindow = true;
  state.cooldownMs = 60_000;
  state.clients = [null, [{ UUID: 'client-1' }]];
  state.groups = [null, [{ GroupID: 1 }]];
  state.targets = [null, [{ TargetID: 1 }]];
  state.dummies = [null, [{ UUID: 'dummy-1' }]];
  state.rules = [null, [{ AlertRuleID: 1 }]];
  state.scripts = [{ ID: 'a' }];
  state.decorated = [{ ID: 'a', Whitelist: null }];
  state.fingerprint = 'fp-1';
  state.directoryMissing = false;
  state.directoryReturned = false;
  state.isSerialCritical = [null, false];
  state.isNameCritical = [null, false];
  state.isApplicationCritical = [null, false];
  state.alertsReject = false;
  state.deployRejects = false;
  state.orphanResult = [null];
  state.favourites = [];
  pushes.length = 0;
  logs.errors.length = 0;
  deployments.trigger.length = 0;
  deployments.scheduled = 0;
  deployments.reconciled.length = 0;
  history.length = 0;
  for (const M of [
    alertsMgr,
    clientMgr,
    settingsMgr,
    groupMgr,
    targetMgr,
    dummyMgr,
    tagMgr,
    variableMgr,
    fogMgr,
    scriptMgr,
    whitelistMgr,
    adoptionMgr,
    serverMgr,
  ]) {
    M.__calls.length = 0;
  }
}

/** Channels pushed during the current test. */
const channels = () => pushes.map((P) => P[0]);

module.exports = {
  pushes,
  logs,
  deployments,
  history,
  state,
  bus,
  modeBus,
  alertsMgr,
  clientMgr,
  groupMgr,
  variableMgr,
  fogMgr,
  whitelistMgr,
  adoptionMgr,
  serverMgr,
  restore,
  normalizeUSBNameKey,
  Bridge,
  ClientPush,
  flush,
  emit,
  reset,
  channels,
};
