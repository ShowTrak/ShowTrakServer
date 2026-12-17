// What the `/sdk` namespace (src/Modules/Server/sdk-namespace.ts) pushes: the
// published push allowlist, the full state a connecting socket is sent, and the
// Web UI parity pushes that reach paired devices but not integrations. Split out
// of sdk-namespace.test.js, whose header explains why this surface is tested
// hard; the shared stubs are in test-support/sdk-namespace-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createSdkNamespaceHarness,
  deviceSocket,
  fakeSocket,
  handshake,
} = require('../test-support/sdk-namespace-harness');

let state;
const { freshState, loadSdk, boot } = createSdkNamespaceHarness(() => state);

test.beforeEach(() => {
  state = freshState();
});

// --- The published push contract -------------------------------------------

test('the push allowlist is exactly the channels the SDK publishes', () => {
  // Pinned by name because the SDK package ships on its own release cycle:
  // removing a channel here breaks a deployed integration with nothing to catch
  // it at build time.
  const { Mod } = loadSdk();
  assert.deepEqual([...Mod.SDK_PUSH_ALLOWLIST].sort(), [
    'AlertActionsUpdated',
    'AudioAssetsUpdated',
    'AuditLogAppended',
    'ClientUpdated',
    'CreateShowTrakAlert',
    'DummyClientUpdated',
    'FreeKioskTerminalUpdated',
    'ModeUpdated',
    'MonitoringTargetUpdated',
    'Notify',
    'PlayCustomAudio',
    'PlaySound',
    'SetDevicesPendingAdoption',
    'SetFullAlertRuleList',
    'SetFullClientList',
    'SetFullDummyClientList',
    'SetFullFreeKioskTerminalList',
    'SetFullMonitoringActionFavouriteList',
    'SetFullMonitoringTargetList',
    'SetOSCList',
    'SetScriptList',
    'SetTagList',
    'USBDeviceAdded',
    'USBDeviceRemoved',
    'UpdateScriptExecutions',
    'UpdateSettings',
  ]);
});

test('a channel outside the allowlist is never forwarded', () => {
  // The bus carries the FULL main-process push stream, including channels that
  // expose internal state (settings, script file contents, update progress).
  // Deny-by-default is the only thing keeping those off the external wire.
  const { NS, push } = boot();
  const Socket = fakeSocket();
  NS.socketSet.add(Socket);

  for (const Channel of [
    'SetSettings',
    'ScriptFileContents',
    'UpdateDownloadProgress',
    'Anything',
  ]) {
    push(Channel, { secret: true });
  }
  assert.deepEqual(Socket.emitted, []);
});

test('SetFullClientList is projected through the public serializers', () => {
  const { NS, push } = boot();
  const Socket = fakeSocket();
  NS.socketSet.add(Socket);

  push('SetFullClientList', state.clients[1], state.groups[1]);

  const [Event, Clients, Groups] = Socket.emitted[0];
  assert.equal(Event, 'SetFullClientList');
  assert.equal(Clients[0].Type, 'client');
  assert.equal(Clients[0].UUID, 'client-1');
  assert.equal(Groups[0].GroupID, 1);
});

test('client changes reach the SDK as the same ClientUpdated, once per flush with the latest state', () => {
  const { NS } = boot();
  // The instance the namespace just loaded (loadWithMocks reloads its siblings).
  const ClientPush = require('../dist/Modules/Server/client-push');
  const Socket = fakeSocket();
  NS.socketSet.add(Socket);

  const Client = { UUID: 'client-1', Nickname: 'PC', Online: true, Vitals: null };
  ClientPush.QueueClientPush(Client);
  Client.Online = false;
  ClientPush.QueueClientPush(Client);
  assert.equal(Socket.emitted.length, 0, 'batched until the flush');
  ClientPush.FlushClientPushes();

  assert.equal(Socket.emitted.length, 1, 'a burst collapses into one event');
  const [Event, View, Extra] = Socket.emitted[0];
  assert.equal(Event, 'ClientUpdated');
  assert.equal(Extra, undefined);
  // The full public client, exactly as the SDK has always received it.
  assert.equal(View.Type, 'client');
  assert.equal(View.UUID, 'client-1');
  assert.equal(View.Online, false, 'the latest state is the one delivered');
  assert.ok(Array.isArray(View.USBDeviceList));
  assert.ok(View.AudioDevices && Array.isArray(View.AudioDevices.Endpoints));
});

test('a missing client or group argument becomes an empty array, not undefined', () => {
  // An integration iterating the payload would throw on undefined; the SDK's
  // own client code assumes both slots are always arrays.
  const { NS, push } = boot();
  const Socket = fakeSocket();
  NS.socketSet.add(Socket);

  push('SetFullClientList');
  assert.deepEqual(Socket.emitted[0], ['SetFullClientList', [], []]);
});

test('monitors and dummies reach the SDK as client-shaped views', () => {
  // The whole point of the projection: an integration addresses a UPS monitor
  // or a dummy exactly like a real client, distinguished only by Type.
  const { NS, push } = boot();
  const Socket = fakeSocket();
  NS.socketSet.add(Socket);

  push('SetFullMonitoringTargetList', state.monitors[1]);
  push('MonitoringTargetUpdated', state.monitors[1][0]);
  push('SetFullDummyClientList', state.dummies[1]);
  push('DummyClientUpdated', state.dummies[1][0]);

  const [, MonitorList] = Socket.emitted[0];
  assert.equal(MonitorList[0].Type, 'monitor');
  assert.equal(
    MonitorList[0].UUID,
    'monitor:7',
    'scoped id must match the slug-namespace convention'
  );

  assert.equal(Socket.emitted[1][1].Type, 'monitor');

  const [, DummyList] = Socket.emitted[2];
  assert.equal(DummyList[0].Type, 'dummy');
  assert.equal(DummyList[0].UUID, 'dummy:d-1');
  assert.equal(DummyList[0].Slug, 'proj', 'DummyID is the dummy’s slug');

  assert.equal(Socket.emitted[3][1].Type, 'dummy');
});

test('allowlisted channels with no projection pass through untouched', () => {
  const { NS, push } = boot();
  const Socket = fakeSocket();
  NS.socketSet.add(Socket);

  push('Notify', 'success', 'Saved');
  push('ModeUpdated', 'SHOW');
  push('UpdateScriptExecutions', [{ ID: 1 }]);

  assert.deepEqual(Socket.emitted, [
    ['Notify', 'success', 'Saved'],
    ['ModeUpdated', 'SHOW'],
    ['UpdateScriptExecutions', [{ ID: 1 }]],
  ]);
});

test('a payload the serializer cannot handle is dropped, not thrown', () => {
  // ToPublicClient reads properties off the argument; a null entry in the list
  // would throw inside the bus fan-out and (without this guard) take out
  // delivery to every OTHER renderer sink, including the desktop window.
  const { NS, push } = boot();
  const Socket = fakeSocket();
  NS.socketSet.add(Socket);

  assert.doesNotThrow(() => push('ClientUpdated', null));
  assert.deepEqual(Socket.emitted, []);
});

test('one dead socket does not block delivery to the others', () => {
  const { NS, push } = boot();
  const Dead = fakeSocket({ id: 'dead', emitThrows: true });
  const Alive = fakeSocket({ id: 'alive' });
  NS.socketSet.add(Dead);
  NS.socketSet.add(Alive);

  push('Notify', 'info', 'still here');
  assert.equal(Alive.emitted.length, 1);
});

test('a push with no connected sockets is a no-op', () => {
  const { push } = boot();
  assert.doesNotThrow(() => push('Notify', 'info', 'nobody listening'));
});

// --- Initial state ----------------------------------------------------------

test('a connecting socket is sent the full current state', async () => {
  const { NS } = boot();
  const Socket = fakeSocket();
  await NS.connectionHandler(Socket);

  const Channels = Socket.emitted.map((E) => E[0]);
  assert.deepEqual(Channels, [
    'SetFullClientList',
    'SetFullMonitoringTargetList',
    'SetFullDummyClientList',
    'SetFullFreeKioskTerminalList',
    'SetTagList',
    'SetScriptList',
    'ModeUpdated',
    'AlertActionsUpdated',
    'UpdateScriptExecutions',
    'SetDevicesPendingAdoption',
  ]);
  assert.equal(Socket.emitted[6][1], 'SHOW');
  assert.equal(Socket.emitted[7][1], true);
});

test('a connecting socket is sent the executions already in flight, projected', async () => {
  // Without the snapshot a session joining mid-run would not see a running
  // script until its next progress update, and a Companion "script running"
  // button would sit dark while the script ran.
  state.executions = [{ RequestID: 'r-1', Status: 'Pending', Client: { secret: 'instance' } }];
  const { NS } = boot();
  const Socket = fakeSocket({ apiKey: 'a'.repeat(48) });
  await handshake(NS, Socket);
  await NS.connectionHandler(Socket);
  const Sent = Socket.emitted.find((E) => E[0] === 'UpdateScriptExecutions');
  assert.deepEqual(Sent[1], [{ RequestID: 'r-1', Status: 'Pending', Public: true }]);
});

test('an execution read failure still sends an empty execution list', async () => {
  state.executionsThrow = true;
  const { NS } = boot();
  const Socket = fakeSocket();
  await NS.connectionHandler(Socket);
  const Sent = Socket.emitted.find((E) => E[0] === 'UpdateScriptExecutions');
  assert.deepEqual(Sent[1], []);
});

test('a manager error yields an empty list rather than a missing channel', async () => {
  // An integration waits for each channel before it considers itself in sync;
  // silently skipping one leaves it waiting forever.
  state = freshState();
  state.monitorsThrow = true;
  state.dummiesThrow = true;
  state.tagsThrow = true;
  state.scriptsThrow = true;

  const { NS } = boot();
  const Socket = fakeSocket();
  await NS.connectionHandler(Socket);

  const By = Object.fromEntries(Socket.emitted.map(([C, ...A]) => [C, A]));
  assert.deepEqual(By.SetFullMonitoringTargetList, [[]]);
  assert.deepEqual(By.SetFullDummyClientList, [[]]);
  assert.deepEqual(By.SetTagList, [[]]);
  assert.deepEqual(By.SetScriptList, [[]]);
});

test('a client-manager error still sends an empty client list', async () => {
  state = freshState();
  state.clients = ['db is down', null];
  state.groups = ['db is down', null];

  const { NS } = boot();
  const Socket = fakeSocket();
  await NS.connectionHandler(Socket);
  assert.deepEqual(Socket.emitted[0], ['SetFullClientList', [], []]);
});

test('a socket that dies mid-handshake does not throw out of the connection handler', async () => {
  const { NS } = boot();
  const Socket = fakeSocket({ emitThrows: true });
  await assert.doesNotReject(() => NS.connectionHandler(Socket));
});

// --- Web UI parity pushes ---------------------------------------------------

test('settings reach the SDK only as the public display keys', () => {
  // The broadcast carries every setting, the SDK API key and the workspace PIN
  // among them; only the display keys may leave for a remote surface. Settings
  // are device-only, so the socket here is a paired device's.
  const { NS, push } = boot();
  const Socket = fakeSocket();
  Socket.AuthMode = 'device';
  NS.socketSet.add(Socket);

  push('UpdateSettings', [
    { Key: 'UI_GROUP_COLUMN_COUNT', Value: 3 },
    { Key: 'SDK_API_KEY', Value: 'secret' },
    { Key: 'WEBUI_PASSWORD', Value: '1234' },
  ]);

  const [Event, Settings] = Socket.emitted[0];
  assert.equal(Event, 'UpdateSettings');
  assert.deepEqual(
    Settings.map((S) => S.Key),
    ['UI_GROUP_COLUMN_COUNT']
  );
});

test('a paired device is sent pending adoptions, favourites, rules and public settings on connect', async () => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  state.pendingAdoption = [{ UUID: 'pending-1', Hostname: 'NEW-PC' }];
  state.actionFavourites = [{ FavouriteID: 1 }];
  state.alertRules = [{ RuleID: 4 }];
  state.settings.UI_DEFAULT_VIEW = 'list';
  const { NS } = boot();
  const Socket = deviceSocket({ id: 'phone-initial' });
  await handshake(NS, Socket);
  await NS.connectionHandler(Socket);

  const Sent = (Event) => Socket.emitted.find((E) => E[0] === Event);
  assert.deepEqual(Sent('SetDevicesPendingAdoption')[1], state.pendingAdoption);
  assert.deepEqual(Sent('SetFullMonitoringActionFavouriteList')[1], state.actionFavourites);
  assert.deepEqual(Sent('SetFullAlertRuleList')[1], state.alertRules);
  const Keys = Sent('UpdateSettings')[1].map((S) => S.Key);
  assert.ok(Keys.includes('UI_DEFAULT_VIEW'));
  assert.ok(!Keys.includes('SDK_API_KEY'), 'the API key was sent on connect');
});

test('an integration is not sent the device-only initial state', async () => {
  state = freshState();
  state.pendingAdoption = [{ UUID: 'pending-1' }];
  const { NS } = boot();
  const Socket = fakeSocket({ apiKey: 'a'.repeat(48) });
  await handshake(NS, Socket);
  await NS.connectionHandler(Socket);

  for (const Event of [
    'UpdateSettings',
    'SetFullAlertRuleList',
    'SetFullMonitoringActionFavouriteList',
  ]) {
    assert.equal(
      Socket.emitted.some((E) => E[0] === Event),
      false,
      `${Event} was sent to an integration`
    );
  }
  // Pending adoption is show-time state an integration can count, and its
  // changes were always pushed to every session: the snapshot completes it.
  const Pending = Socket.emitted.find((E) => E[0] === 'SetDevicesPendingAdoption');
  assert.deepEqual(Pending[1], state.pendingAdoption);
});

test('device-only channels reach paired devices but not integrations', async () => {
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  const { NS, Mod, push } = boot();
  const Integration = fakeSocket({ id: 'companion', apiKey: 'a'.repeat(48) });
  const Device = deviceSocket({ id: 'phone' });
  await handshake(NS, Integration);
  await handshake(NS, Device);
  NS.socketSet.add(Integration);
  NS.socketSet.add(Device);

  // Every device-only channel is on the allowlist (a device still gets it).
  for (const Channel of Mod.SDK_DEVICE_ONLY_PUSH) {
    assert.ok(Mod.SDK_PUSH_ALLOWLIST.has(Channel), Channel);
  }
  for (const Channel of Mod.SDK_DEVICE_ONLY_PUSH) push(Channel, []);
  push('ModeUpdated', 'EDIT');
  push('CreateShowTrakAlert', { Title: 'Offline', Message: 'FOH', Severity: 'error' });
  push('UpdateScriptExecutions', []);

  const Seen = (Socket) => Socket.emitted.map((E) => E[0]);
  assert.deepEqual(Seen(Integration), [
    'ModeUpdated',
    'CreateShowTrakAlert',
    'UpdateScriptExecutions',
  ]);
  assert.deepEqual(Seen(Device), [
    ...Mod.SDK_DEVICE_ONLY_PUSH,
    'ModeUpdated',
    'CreateShowTrakAlert',
    'UpdateScriptExecutions',
  ]);
});

test('the device-only channels are pinned', () => {
  // Moving a channel onto this list takes it away from every API-key
  // integration, so it is pinned like the allowlist itself.
  const { Mod } = loadSdk();
  assert.deepEqual([...Mod.SDK_DEVICE_ONLY_PUSH].sort(), [
    'AudioAssetsUpdated',
    'AuditLogAppended',
    'PlayCustomAudio',
    'PlaySound',
    'SetFullAlertRuleList',
    'SetFullMonitoringActionFavouriteList',
    'SetOSCList',
    'USBDeviceAdded',
    'USBDeviceRemoved',
    'UpdateSettings',
  ]);
});
