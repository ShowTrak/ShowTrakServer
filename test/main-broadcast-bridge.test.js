const test = require('node:test');
const assert = require('node:assert/strict');

const {
  pushes,
  logs,
  deployments,
  history,
  state,
  bus,
  modeBus,
  alertsMgr,
  clientMgr,
  variableMgr,
  fogMgr,
  whitelistMgr,
  adoptionMgr,
  serverMgr,
  restore,
  Bridge,
  flush,
  emit,
  reset,
  channels,
} = require('../test-support/broadcast-bridge-harness');

// Exercises src/main/broadcast-bridge.ts: the fan-out from the back-end
// managers' domain events to every renderer surface (desktop window + authed
// Web UI sockets).
//
// Four properties carry the weight here:
//
//   1. THE hasMainWindow() GUARD. Pushing to a torn-down window throws, so
//      almost every handler bails early without one.
//   2. THE DELIBERATE EXCEPTIONS TO IT. ClientUpdated and DummyClientUpdated
//      still record history and fire alerts with no window; a headless server
//      must keep alerting. Only the *push* is guarded. Losing that distinction
//      silently stops alerts whenever the window is closed.
//   3. THE PASSTHROUGH ALLOWLIST. A hand-maintained [event, channel] table; the
//      classic thing to rot when a new event is added and never wired.
//   4. THE SERIALIZATION PROJECTION on script executions. Raw entries carry a
//      Client class instance and a Node timer handle that Electron IPC cannot
//      structured-clone; pushing them raw is the "Failed to serialize
//      arguments" crash.
//
// BroadcastManager is a REAL EventEmitter so RegisterBroadcastBridge's wiring is
// tested by emitting events, not by inspecting a stub.
//
// This file covers the list refreshes, script executions and fingerprinting,
// ReinitializeSystem and the event wiring. Clients, auto-deployment and the USB,
// audio and application alerts are in main-broadcast-bridge-clients.test.js,
// and the monitoring push de-duplication in
// main-broadcast-bridge-monitoring.test.js. The shared setup is in
// test-support/broadcast-bridge-harness.js.

test.after(() => restore());
test.beforeEach(reset);

// --- The list-refresh exports ----------------------------------------------

test('every exported list refresh pushes its authoritative channel', async () => {
  await Bridge.UpdateSettings();
  await Bridge.UpdateFullClientList();
  await Bridge.UpdateScriptList();
  await Bridge.UpdateOSCList();
  await Bridge.UpdateMonitoringTargetList();
  await Bridge.UpdateDummyClientList();
  await Bridge.UpdateAdoptionList();
  await Bridge.UpdateAlertRuleList();

  assert.deepEqual(channels(), [
    'UpdateSettings',
    'SetFullClientList',
    'SetScriptList',
    'SetOSCList',
    'SetFullMonitoringTargetList',
    'SetFullDummyClientList',
    'SetDevicesPendingAdoption',
    'SetFullAlertRuleList',
  ]);
});

test('every list refresh is a no-op without a main window', async () => {
  // This is the guard that stops a push into a destroyed WebContents.
  state.hasWindow = false;
  await Bridge.UpdateSettings();
  await Bridge.UpdateFullClientList();
  await Bridge.UpdateScriptList();
  await Bridge.UpdateOSCList();
  await Bridge.UpdateMonitoringTargetList();
  await Bridge.UpdateDummyClientList();
  await Bridge.UpdateAdoptionList();
  await Bridge.UpdateAlertRuleList();
  await Bridge.UpdateFogTaskList();
  await Bridge.UpdateFogStatus();

  assert.deepEqual(pushes, []);
  // And no manager was queried either; the guard is the first statement.
  assert.equal(clientMgr.__callsTo('GetAll').length, 0);
});

test('starring a check action pushes the favourite list to the renderers', async () => {
  // The manager emits this on every star/unstar. Before it was subscribed, the
  // list only arrived in the start-up state: the star and the right-click menu
  // stayed stale until a restart.
  state.favourites = [{ FavouriteID: 7, Method: 'pjlink', ActionID: 'power.on' }];
  await emit('SetFullMonitoringActionFavouriteList', state.favourites);
  assert.deepEqual(pushes, [['SetFullMonitoringActionFavouriteList', state.favourites]]);
});

test('a favourite change with no main window pushes nothing', async () => {
  state.hasWindow = false;
  await emit('SetFullMonitoringActionFavouriteList', []);
  assert.deepEqual(pushes, []);
});

test('UpdateFullClientList pushes clients and groups together and syncs history', async () => {
  await Bridge.UpdateFullClientList();
  assert.deepEqual(pushes[0], ['SetFullClientList', [{ UUID: 'client-1' }], [{ GroupID: 1 }]]);
  assert.deepEqual(history, [['sync-client', [{ UUID: 'client-1' }]]]);
});

test('UpdateFullClientList logs and pushes nothing when a fetch fails', async () => {
  // A half-populated topology is worse than none: the UI would drop every group.
  state.clients = ['db exploded', null];
  await Bridge.UpdateFullClientList();
  assert.deepEqual(pushes, []);
  assert.equal(logs.errors.length, 1);

  reset();
  state.groups = ['db exploded', null];
  await Bridge.UpdateFullClientList();
  assert.deepEqual(pushes, []);
  assert.equal(logs.errors.length, 1);
});

test('UpdateScriptList decorates the catalog with per-show whitelist scopes', async () => {
  await Bridge.UpdateScriptList();
  assert.deepEqual(whitelistMgr.__callsTo('DecorateCatalog')[0].args, [[{ ID: 'a' }]]);
  assert.deepEqual(pushes[0], ['SetScriptList', [{ ID: 'a', Whitelist: null }]]);
});

test('UpdateOSCList deep-clones the routes so downstream cannot mutate them', async () => {
  await Bridge.UpdateOSCList();
  const Pushed = pushes[0][1];
  assert.deepEqual(Pushed, [{ Path: '/a' }]);
  assert.notEqual(Pushed, state.routes, 'the live route array was pushed by reference');
  assert.notEqual(Pushed[0], state.routes[0]);
});

test('the monitoring and dummy list refreshes normalize a null list to []', async () => {
  state.targets = [null, null];
  state.dummies = [null, null];
  await Bridge.UpdateMonitoringTargetList();
  await Bridge.UpdateDummyClientList();

  assert.deepEqual(pushes[0], ['SetFullMonitoringTargetList', []]);
  assert.deepEqual(pushes[1], ['SetFullDummyClientList', []]);
  assert.deepEqual(history, [
    ['sync-monitoring', []],
    ['sync-dummy', []],
  ]);
});

test('UpdateAlertRuleList logs and pushes nothing on a fetch failure', async () => {
  state.rules = ['db exploded', null];
  await Bridge.UpdateAlertRuleList();
  assert.deepEqual(pushes, []);
  assert.equal(logs.errors.length, 1);
});

// --- Script executions: the serialization projection ------------------------

test('script executions are projected before being pushed to the renderer', async () => {
  // Raw entries carry a Client instance and a timer handle that Electron's IPC
  // cannot structured-clone; pushing them raw crashes the renderer bridge.
  const Raw = [{ Script: { Name: 'reboot' }, Timer: setTimeout(() => {}, 1000) }];
  clearTimeout(Raw[0].Timer);
  await emit('ScriptExecutionUpdated', Raw);

  assert.deepEqual(pushes[0], ['UpdateScriptExecutions', [{ Projected: true, Name: 'reboot' }]]);
});

test('script execution updates are throttled: the first at once, a burst as its latest', async () => {
  const First = [{ Script: { Name: 'a' }, Status: 'Pending' }];
  await emit('ScriptExecutionUpdated', First);
  assert.equal(channels().filter((C) => C === 'UpdateScriptExecutions').length, 1);

  // Progress lines inside the interval collapse into one trailing push of the
  // latest list.
  const Second = [{ Script: { Name: 'b' }, Status: 'Pending' }];
  const Third = [{ Script: { Name: 'c' }, Status: 'Completed' }];
  await emit('ScriptExecutionUpdated', Second);
  await emit('ScriptExecutionUpdated', Third);
  assert.equal(channels().filter((C) => C === 'UpdateScriptExecutions').length, 1);
  await new Promise((resolve) => setTimeout(resolve, 220));
  await flush();
  const Pushed = pushes.filter((P) => P[0] === 'UpdateScriptExecutions');
  assert.equal(Pushed.length, 2);
  assert.deepEqual(Pushed[1][1], [{ Projected: true, Name: 'c' }]);
  assert.equal(deployments.reconciled.at(-1), Third, 'the reconciler sees the latest list');
});

test('script executions still reconcile the deployment queue with the RAW entries', async () => {
  // The in-process consumer needs fields the projection drops, so it must get
  // the originals, not the serialization-safe copy.
  const Raw = [{ Script: { Name: 'reboot' }, Status: 'Completed' }];
  await emit('ScriptExecutionUpdated', Raw);

  assert.equal(deployments.reconciled.length, 1);
  assert.equal(deployments.reconciled[0], Raw);
  assert.equal(alertsMgr.__callsTo('HandleScriptExecutionUpdated').length, 1);
});

// --- Script catalog fingerprinting ------------------------------------------

test('a script change schedules a deployment only when the fingerprint moves', async () => {
  state.fingerprint = 'fp-A';
  await emit('ScriptsUpdated');
  const First = deployments.scheduled;
  assert.equal(First, 1, 'the first fingerprint seen should schedule a deployment');

  // Same fingerprint: the catalog was re-pushed (e.g. a whitelist edit) but the
  // script CONTENT is unchanged, so redeploying to every client is wasted work.
  await emit('ScriptsUpdated');
  assert.equal(deployments.scheduled, First);
  assert.equal(channels().filter((C) => C === 'SetScriptList').length, 2);

  state.fingerprint = 'fp-B';
  await emit('ScriptsUpdated');
  assert.equal(deployments.scheduled, First + 1);
});

// No scripts directory is not a catalog without scripts: what the clients hold is
// not taken from them because a folder was moved, a drive pulled or a share lost.
test('nothing is deployed while there is no scripts directory, and everything once it is back', async () => {
  state.fingerprint = 'fp-C';
  await emit('ScriptsUpdated');
  const Before = deployments.scheduled;

  // Whatever the fingerprint says meanwhile.
  state.directoryMissing = true;
  state.directoryReturned = true;
  await emit('ScriptsUpdated');
  state.fingerprint = 'fp-D';
  await emit('ScriptsUpdated');
  assert.equal(deployments.scheduled, Before);
  assert.equal(channels().filter((C) => C === 'SetScriptList').length, 3, 'the window is told');

  // Back with what was deployed last: a client that came online meanwhile got
  // nothing, so they all get it. Once.
  state.fingerprint = 'fp-C';
  state.directoryMissing = false;
  await emit('ScriptsUpdated');
  assert.equal(deployments.scheduled, Before + 1);
  await emit('ScriptsUpdated');
  assert.equal(deployments.scheduled, Before + 1);

  // Back with something else: one deployment, not one for each reason.
  state.directoryReturned = true;
  state.fingerprint = 'fp-E';
  await emit('ScriptsUpdated');
  assert.equal(deployments.scheduled, Before + 2);
  await emit('ScriptsUpdated');
  assert.equal(deployments.scheduled, Before + 2);
});

// --- ReinitializeSystem -----------------------------------------------------

test('ReinitializeSystem reloads caches then pushes the full topology', async () => {
  await emit('ReinitializeSystem');

  assert.equal(clientMgr.__callsTo('ClearCache').length, 1);
  assert.equal(adoptionMgr.__callsTo('ClearAllDevicesPendingAdoption').length, 1);
  // The sub-refreshes run before the topology push.
  // Told first that another show was opened: nothing kept from the last one may be
  // used on it.
  assert.deepEqual(channels(), [
    'ShowOpened',
    'UpdateSettings',
    'SetFullMonitoringTargetList',
    'SetFullDummyClientList',
    'SetFullFreeKioskTerminalList',
    'SetFullAlertRuleList',
    'SetTagList',
    'SetVariableList',
    'SetFullClientList',
  ]);
});

test('every show opened has a number of its own', async () => {
  await emit('ReinitializeSystem');
  await emit('ReinitializeSystem');
  const IDs = pushes.filter(([channel]) => channel === 'ShowOpened').map(([, ID]) => ID);
  assert.equal(IDs.length, 2);
  assert.notEqual(IDs[0], IDs[1]);
});

test('ReinitializeSystem drops the variable cache and re-sends every client its variables', async () => {
  // A show swap keeps the rig's client UUIDs, so a cache keyed by UUID would go
  // on serving the previous show's values to every script dispatch.
  const fanOuts = [];
  const onChange = (UUID) => fanOuts.push(UUID);
  bus.on('ClientVariablesChanged', onChange);
  try {
    await emit('ReinitializeSystem');
  } finally {
    bus.off('ClientVariablesChanged', onChange);
  }
  assert.equal(variableMgr.__callsTo('Reset').length, 1);
  assert.deepEqual(fanOuts, [null]);
});

test('a failed orphaned-group reconcile is logged but does not abort the rehydrate', async () => {
  // Reconciling orphaned group assignments is best-effort housekeeping; losing
  // it must not cost the operator the whole re-hydration.
  state.orphanResult = ['constraint violation'];
  await emit('ReinitializeSystem');

  assert.equal(logs.errors.length, 1);
  assert.equal(channels().includes('SetFullClientList'), true);
});

test('ReinitializeSystem aborts the topology push when a fetch fails', async () => {
  state.clients = ['db exploded', null];
  await emit('ReinitializeSystem');
  assert.equal(channels().includes('SetFullClientList'), false);
  assert.equal(logs.errors.length, 1);
});

test('ReinitializeSystem without a window pushes nothing but still drops the client cache', async () => {
  state.hasWindow = false;
  await emit('ReinitializeSystem');
  assert.deepEqual(pushes, []);
  // The loaded cache answers unknown UUIDs without the database, so a stale one
  // from the previous show must not survive a switch, window or no window.
  assert.equal(clientMgr.__callsTo('ClearCache').length, 1);
  assert.equal(clientMgr.__callsTo('GetAll').length, 0);
});

// --- RegisterBroadcastBridge: the wiring ------------------------------------

test('RegisterBroadcastBridge subscribes every domain event', () => {
  // Registration ran once at setup; assert each event has a listener so a
  // dropped BroadcastManager.on line is caught.
  for (const Event of [
    'SettingsUpdated',
    'USBDeviceAdded',
    'USBDeviceRemoved',
    'ApplicationStarted',
    'ApplicationStopped',
    'ReadoptDevice',
    'ReinitializeSystem',
    'ClientUpdated',
    'ScriptsUpdated',
    'GroupListChanged',
    'ClientListChanged',
    'MonitoringTargetListChanged',
    'MonitoringTargetUpdated',
    'DummyClientListChanged',
    'DummyClientUpdated',
    'AdoptionListUpdated',
    'ScriptExecutionUpdated',
    'AlertRuleListChanged',
    'TagListChanged',
    'FogTasksUpdated',
    'FogStatusChanged',
    'FogSettingsChanged',
    'Notify',
    'PlaySound',
    'OSCBulkAction',
  ]) {
    assert.ok(bus.listenerCount(Event) > 0, `no listener registered for ${Event}`);
  }
});

test('every PASSTHROUGH event forwards its payload verbatim on its own channel', async () => {
  // This table is hand-maintained and is exactly the kind of list that rots
  // when a new event is added upstream.
  for (const [Event, Channel] of [
    ['AlertTriggered', 'AlertTriggered'],
    ['CreateShowTrakAlert', 'CreateShowTrakAlert'],
    ['PlayCustomAudio', 'PlayCustomAudio'],
    ['DebugTrafficEntry', 'DebugTrafficEntry'],
    ['AlertActionsUpdated', 'AlertActionsUpdated'],
    ['AuditLogAppended', 'AuditLogAppended'],
  ]) {
    pushes.length = 0;
    await emit(Event, { a: 1 }, 'second');
    assert.deepEqual(pushes, [[Channel, { a: 1 }, 'second']], `${Event} did not pass through`);
  }
});

test('PASSTHROUGH events are dropped without a window', async () => {
  state.hasWindow = false;
  await emit('AlertTriggered', { a: 1 });
  assert.deepEqual(pushes, []);
});

test('a FOG status change pushes both the status and the task list', async () => {
  // The panel renders both, so status alone would leave stale tasks on screen.
  await emit('FogStatusChanged');
  assert.deepEqual(channels().sort(), ['FogStatusUpdated', 'SetFogTaskList'].sort());
});

test('a FOG settings change re-probes immediately instead of waiting for the poll', async () => {
  await emit('FogSettingsChanged');
  assert.equal(fogMgr.__callsTo('SettingsChanged').length, 1);
});

test('ReadoptDevice asks the server to re-adopt, with or without a window', async () => {
  state.hasWindow = false;
  await emit('ReadoptDevice', 'client-1');
  assert.deepEqual(serverMgr.__callsTo('SendMessageByGroup')[0].args, ['client-1', 'Adopt']);
});

test('a mode change is relayed to the renderers', async () => {
  modeBus.emit('ModeUpdated', 'SHOW');
  await flush();
  assert.deepEqual(pushes, [['ModeUpdated', 'SHOW']]);

  pushes.length = 0;
  state.hasWindow = false;
  modeBus.emit('ModeUpdated', 'EDIT');
  await flush();
  assert.deepEqual(pushes, []);
});

test('Notify and PlaySound forward to the renderers with their defaults', async () => {
  await emit('Notify', 'Saved');
  assert.deepEqual(pushes[0], ['Notify', 'Saved', 'info', 5000]);

  pushes.length = 0;
  await emit('Notify', 'Broke', 'danger', 10000);
  assert.deepEqual(pushes[0], ['Notify', 'Broke', 'danger', 10000]);

  pushes.length = 0;
  await emit('PlaySound', 'alert');
  assert.deepEqual(pushes[0], ['PlaySound', 'alert']);
});
