// What the Web UI namespace pushes to a browser: the allowlisted live updates,
// the public settings and the initial state on connect. Split out of
// server.test.js; the helpers are in test-support/webui-namespace-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { makeSocket } = require('../test-support/server-module-harness');
const { loadWebUi, makeUiIo, connectUiSocket } = require('../test-support/webui-namespace-harness');

test('Web UI namespace forwards allowlisted pushes with serialization, dropping the rest', async () => {
  const sinks = [];
  const { SetupWebUiNamespace } = loadWebUi(
    { WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false },
    { sinks }
  );
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);
  assert.equal(typeof sinks[0], 'function');

  // A client-bearing push is serialized via ToPublicClient before delivery.
  socket.emitted.length = 0;
  sinks[0]('ClientUpdated', { UUID: 'u1', Nickname: 'PC' });
  const pushed = socket.emitted.find((e) => e.event === 'ClientUpdated');
  assert.ok(pushed);
  assert.equal(pushed.args[0].UUID, 'u1');

  // A non-allowlisted (desktop-only) push is dropped.
  socket.emitted.length = 0;
  sinks[0]('ShutdownRequested');
  assert.equal(socket.emitted.length, 0);
});

test('Web UI browsers get batched client patches holding only what changed', async () => {
  const sinks = [];
  const { SetupWebUiNamespace } = loadWebUi(
    { WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false },
    { sinks }
  );
  // The instance the namespace just loaded (loadWithMocks reloads its siblings).
  const ClientPush = require('../dist/Modules/Server/client-push');
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);
  const List = socket.emitted.find((e) => e.event === 'SetFullClientList');
  assert.equal(List.args[0][0].UUID, 'u1');

  // The browser holds { UUID: 'u1', Nickname: 'PC' } from its initial list.
  socket.emitted.length = 0;
  const Client = { UUID: 'u1', Nickname: 'PC', Online: true };
  ClientPush.QueueClientPush(Client);
  ClientPush.FlushClientPushes();
  const Patches = socket.emitted.filter((e) => e.event === 'ClientPatches');
  assert.equal(Patches.length, 1);
  assert.deepEqual(Patches[0].args[0], [{ UUID: 'u1', Online: true }]);
  assert.equal(
    socket.emitted.some((e) => e.event === 'ClientUpdated'),
    false,
    'the browser no longer gets whole clients per change'
  );

  // Nothing new: nothing sent.
  socket.emitted.length = 0;
  ClientPush.QueueClientPush(Client);
  ClientPush.FlushClientPushes();
  assert.equal(socket.emitted.length, 0);

  // A full list (a structural change) resets what every browser holds.
  sinks[0]('SetFullClientList', [{ UUID: 'u1', Nickname: 'Renamed', Online: true }], []);
  socket.emitted.length = 0;
  ClientPush.QueueClientPush({ UUID: 'u1', Nickname: 'Renamed', Online: true });
  ClientPush.FlushClientPushes();
  assert.equal(socket.emitted.length, 0, 'the list already said all of it');
});

test('a browser joining later is brought up from a full list, after the others are flushed', async () => {
  const sinks = [];
  const { SetupWebUiNamespace } = loadWebUi(
    { WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false },
    { sinks }
  );
  const ClientPush = require('../dist/Modules/Server/client-push');
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const First = await connectUiSocket(io);
  First.emitted.length = 0;
  ClientPush.QueueClientPush({ UUID: 'u1', Nickname: 'PC', Online: true });

  const Second = makeSocket({ auth: {}, query: {}, address: '127.0.0.2' });
  Second.id = 'sock-2';
  io._ns.sockets.set(Second.id, Second);
  await new Promise((resolve) => io._ns.middlewares[0](Second, resolve));
  await io._ns._connection(Second);

  // The pending change reached the first browser before the second got its list.
  const FirstPatches = First.emitted.filter((e) => e.event === 'ClientPatches');
  assert.equal(FirstPatches.length, 1);
  assert.deepEqual(FirstPatches[0].args[0], [{ UUID: 'u1', Online: true }]);
  assert.ok(Second.emitted.some((e) => e.event === 'SetFullClientList'));
});

// The settings push carries the Web UI passcode, the SDK key and the FOG tokens,
// so it reaches the browser only through the public-settings filter, and must
// still reach it, or the browser lays groups out on its default column count
// instead of the one the desktop is set to.
const SETTING_ROWS = [
  { Key: 'UI_GROUP_COLUMN_COUNT', Value: 4 },
  { Key: 'WEBUI_PASSWORD', Value: '1234' },
  { Key: 'SDK_API_KEY', Value: 'sdk-secret' },
  { Key: 'FOG_API_TOKEN', Value: 'fog-secret' },
];

test('Web UI settings push carries only the public settings', async () => {
  const sinks = [];
  const { SetupWebUiNamespace } = loadWebUi(
    { WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false },
    { sinks }
  );
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  socket.emitted.length = 0;
  sinks[0]('UpdateSettings', SETTING_ROWS, [{ Name: 'Layout', Title: 'Layout' }]);
  const pushed = socket.emitted.filter((e) => e.event === 'UpdateSettings');
  assert.equal(pushed.length, 1);
  assert.deepEqual(pushed[0].args, [[{ Key: 'UI_GROUP_COLUMN_COUNT', Value: 4 }], []]);
  assert.doesNotMatch(JSON.stringify(pushed[0].args), /secret|1234/);
});

test('Web UI initial state sends the public settings before the client list', async () => {
  const { SetupWebUiNamespace } = loadWebUi(
    { WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false },
    { settingRows: SETTING_ROWS }
  );
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  const Events = socket.emitted.map((e) => e.event);
  const SettingsAt = Events.indexOf('UpdateSettings');
  assert.ok(SettingsAt >= 0, 'initial state carried no settings');
  assert.ok(SettingsAt < Events.indexOf('SetFullClientList'));
  assert.deepEqual(socket.emitted[SettingsAt].args, [
    [{ Key: 'UI_GROUP_COLUMN_COUNT', Value: 4 }],
    [],
  ]);
});

test('Web UI initial state sends the monitoring action favourites', async () => {
  // The right-click menu's starred actions are built from this list. It was
  // never part of the initial hydration, so a freshly-loaded browser showed no
  // favourites until a later star/unstar push happened to arrive.
  const { SetupWebUiNamespace } = loadWebUi(
    { WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false },
    { settingRows: SETTING_ROWS }
  );
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  const Events = socket.emitted.map((e) => e.event);
  assert.ok(
    Events.includes('SetFullMonitoringActionFavouriteList'),
    'initial state never emitted the favourite list'
  );
});

test('a browser is told first which show is open, so one that was away can start afresh', async () => {
  const { SetupWebUiNamespace } = loadWebUi({
    WEBUI_ENABLED: true,
    WEBUI_PASSWORD_PROTECTION_ENABLED: false,
  });
  const { GetOpenShowID } = require('../dist/main/open-show-id');
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const State = (await connectUiSocket(io)).emitted.filter((e) => /^(Set|Show)/.test(e.event));
  assert.deepEqual([State[0].event, State[0].args[0]], ['ShowOpened', GetOpenShowID()]);
});
