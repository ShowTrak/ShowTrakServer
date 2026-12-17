// The client registrar's WakeOnLan handler (src/main/registrars/clients.ts):
// which machines get a magic packet, which get a task in the queue, and the
// "Wake on LAN" preference. Split out of main-registrar-clients.test.js, whose
// header explains why this matters; the shared setup is in
// test-support/client-registrar-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  state,
  client,
  wolMgr,
  execMgr,
  restore,
  UUID_A,
  UUID_B,
  call,
  reset,
} = require('../test-support/client-registrar-harness');

test.after(() => restore());
test.beforeEach(reset);

// --- WakeOnLan --------------------------------------------------------------

test('a wake sends a packet to every known MAC of an offline client', async () => {
  // A machine with several NICs can only be reached through whichever one the
  // server shares a network with, and the server cannot know which, so all of
  // them get a packet.
  state.clients.set(UUID_A, client({ UUID: UUID_A, Macs: ['AA:AA', 'BB:BB', 'CC:CC'] }));

  const [Err, Result] = await call('WakeOnLan', [UUID_A]);

  assert.equal(Err, null);
  assert.equal(Result, true);
  assert.deepEqual(
    wolMgr.__callsTo('Wake').map((C) => C.args[0]),
    ['AA:AA', 'BB:BB', 'CC:CC']
  );
  assert.equal(execMgr.__callsTo('ClearSettled').length, 1);
  assert.deepEqual(execMgr.__callsTo('Complete')[0].args, ['req-1', null]);
});

test('an already-online client is skipped silently, with no task queued', async () => {
  // The point of the pre-check: a queued task the operator can see, for a
  // machine that was never going to be woken, is noise mid-show.
  state.clients.set(UUID_A, client({ UUID: UUID_A, Online: true }));

  await call('WakeOnLan', [UUID_A]);

  assert.equal(wolMgr.__callsTo('Wake').length, 0);
  assert.equal(execMgr.__callsTo('AddInternalTaskToQueue').length, 0);
});

test('a client with no MAC on record is skipped silently', async () => {
  state.clients.set(UUID_A, client({ UUID: UUID_A, Macs: [] }));

  await call('WakeOnLan', [UUID_A]);

  assert.equal(wolMgr.__callsTo('Wake').length, 0);
  assert.equal(execMgr.__callsTo('AddInternalTaskToQueue').length, 0);
});

test('a client that vanished between validation and the wake is skipped', async () => {
  await call('WakeOnLan', [UUID_A]); // never added to the map
  assert.equal(execMgr.__callsTo('AddInternalTaskToQueue').length, 0);

  state.clientGetErr = 'db is down';
  state.clients.set(UUID_A, client({ UUID: UUID_A }));
  await call('WakeOnLan', [UUID_A]);
  assert.equal(execMgr.__callsTo('AddInternalTaskToQueue').length, 0);
});

test('a task that could not be queued is not completed', async () => {
  // Completing a RequestID that was never created would either throw or mark an
  // unrelated task done.
  state.clients.set(UUID_A, client({ UUID: UUID_A }));
  state.requestIDs = [null];

  await call('WakeOnLan', [UUID_A]);

  assert.equal(wolMgr.__callsTo('Wake').length, 0, 'packets were sent for an unqueued task');
  assert.equal(execMgr.__callsTo('Complete').length, 0);
});

test('a partial failure across NICs is treated as a success', async () => {
  // A retired NIC's MAC failing is expected. If any address got a packet out the
  // machine has been woken as well as we can manage, and reporting an error
  // would train the operator to ignore the notification.
  state.clients.set(UUID_A, client({ UUID: UUID_A, Macs: ['AA:AA', 'BB:BB'] }));
  state.wakeFailures = new Set(['AA:AA']);

  await call('WakeOnLan', [UUID_A]);

  assert.deepEqual(execMgr.__callsTo('Complete')[0].args, ['req-1', null]);
});

test('a total failure IS reported, naming every address that failed', async () => {
  state.clients.set(UUID_A, client({ UUID: UUID_A, Macs: ['AA:AA', 'BB:BB'] }));
  state.wakeFailures = new Set(['AA:AA', 'BB:BB']);

  await call('WakeOnLan', [UUID_A]);

  const [, Reported] = execMgr.__callsTo('Complete')[0].args;
  assert.match(Reported, /AA:AA: no route/);
  assert.match(Reported, /BB:BB: no route/);
});

test('a mixed target list wakes only the eligible clients', async () => {
  state.clients.set(UUID_A, client({ UUID: UUID_A, Macs: ['AA:AA'] }));
  state.clients.set(UUID_B, client({ UUID: UUID_B, Online: true }));

  await call('WakeOnLan', [UUID_A, UUID_B]);

  assert.deepEqual(
    wolMgr.__callsTo('Wake').map((C) => C.args[0]),
    ['AA:AA']
  );
  assert.equal(execMgr.__callsTo('AddInternalTaskToQueue').length, 1);
});

test('settled rows are cleared before waking, so stale tasks do not mask the new ones', async () => {
  state.clients.set(UUID_A, client({ UUID: UUID_A }));
  await call('WakeOnLan', [UUID_A]);

  const First = execMgr.__calls.findIndex((C) => C.method === 'ClearSettled');
  const Queued = execMgr.__calls.findIndex((C) => C.method === 'AddInternalTaskToQueue');
  assert.ok(First >= 0 && First < Queued);
});

test('an invalid target list is refused before the queue is touched', async () => {
  for (const List of ['not a list', [123], [{}], [''], [UUID_A, '']]) {
    execMgr.__calls.length = 0;
    const [Err, Result] = await call('WakeOnLan', List);
    assert.ok(Err, `${JSON.stringify(List)} was accepted`);
    assert.equal(Result, null);
    assert.equal(execMgr.__calls.length, 0, 'the queue was cleared for an invalid request');
  }
});

test('an empty target list is rejected rather than clearing the queue for nothing', async () => {
  // `List || []` normalizes null/undefined to an empty array, which UUIDList
  // then refuses. Worth pinning: the alternative (treating empty as a silent
  // success) would still have run ClearSettled, wiping finished task rows in
  // response to a request that was going to wake nothing.
  for (const List of [[], null, undefined]) {
    execMgr.__calls.length = 0;
    const [Err, Result] = await call('WakeOnLan', List);
    assert.match(String(Err), /cannot be empty/, `${JSON.stringify(List)} was accepted`);
    assert.equal(Result, null);
    assert.equal(execMgr.__calls.length, 0, 'the queue was cleared for an empty request');
  }
});

test('one client failing to wake does not abandon the rest', async () => {
  // The wakes run concurrently under Promise.allSettled; a throw from one must
  // not leave the others unprocessed.
  const Exploding = client({ UUID: UUID_B });
  Exploding.GetWakeableMacAddresses = () => {
    throw new Error('client state is corrupt');
  };
  state.clients.set(UUID_A, client({ UUID: UUID_A, Macs: ['AA:AA'] }));
  state.clients.set(UUID_B, Exploding);

  const [Err, Result] = await call('WakeOnLan', [UUID_B, UUID_A]);

  assert.equal(Err, null);
  assert.equal(Result, true);
  assert.deepEqual(
    wolMgr.__callsTo('Wake').map((C) => C.args[0]),
    ['AA:AA']
  );
});

test('with Wake on LAN turned off in Preferences, no packet is sent and nothing is queued', async () => {
  // This handler is the only caller of WOLManager.Wake: the desktop window, the
  // Web UI, ShowTrak Remote, the SDK's wol.* commands and the OSC and HTTP
  // routes all send through it. Hiding the menu item was not enough: anything
  // that asked anyway still got its packets sent.
  state.wakeOnLan = false;
  state.clients.set(UUID_A, client({ UUID: UUID_A, Macs: ['AA:AA', 'BB:BB'] }));
  state.clients.set(UUID_B, client({ UUID: UUID_B }));

  const [Err, Result] = await call('WakeOnLan', [UUID_A, UUID_B]);

  assert.equal(Err, 'Wake on LAN is turned off in ShowTrak Preferences');
  assert.equal(Result, null);
  assert.equal(wolMgr.__callsTo('Wake').length, 0);
  // No task in the queue either, and the finished rows are left alone.
  assert.equal(execMgr.__callsTo('AddInternalTaskToQueue').length, 0);
  assert.equal(execMgr.__callsTo('ClearSettled').length, 0);
});

test('a Wake on LAN preference that was never stored reads as off', async () => {
  // The same reading the context menu and the Web UI and Remote hints use.
  for (const Value of [null, undefined, 0, '']) {
    state.wakeOnLan = Value;
    state.clients.set(UUID_A, client({ UUID: UUID_A }));
    const [Err] = await call('WakeOnLan', [UUID_A]);
    assert.match(String(Err), /turned off/, `value ${JSON.stringify(Value)}`);
  }
  assert.equal(wolMgr.__callsTo('Wake').length, 0);
});

test('an invalid target list is still reported as such when Wake on LAN is off', async () => {
  state.wakeOnLan = false;
  const [Err] = await call('WakeOnLan', [123]);
  assert.doesNotMatch(String(Err), /turned off/);
  assert.equal(wolMgr.__callsTo('Wake').length, 0);
});

test('the Wake on LAN refusal is one plain sentence, with no em or en dash', () => {
  const {
    WOL_DISABLED_MESSAGE,
    WOL_SETTING_KEY,
    IsWakeOnLanAllowed,
  } = require('../dist/Modules/WOLManager/policy');
  assert.equal(WOL_DISABLED_MESSAGE, 'Wake on LAN is turned off in ShowTrak Preferences');
  assert.doesNotMatch(WOL_DISABLED_MESSAGE, /[\u2013\u2014]/);
  assert.equal(WOL_SETTING_KEY, 'SYSTEM_ALLOW_WOL');
  assert.equal(IsWakeOnLanAllowed(true), true);
  assert.equal(IsWakeOnLanAllowed(1), true);
  for (const Value of [false, null, undefined, 0, '']) {
    assert.equal(IsWakeOnLanAllowed(Value), false, `value ${JSON.stringify(Value)}`);
  }
});
