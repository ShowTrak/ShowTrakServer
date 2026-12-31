// The broadcast bridge (src/main/broadcast-bridge.ts) for clients: the
// deliberate exceptions to the window guard, client patches, online-transition
// auto-deployment, the USB, audio and application alerts, and the coalesced
// full client list. Split out of main-broadcast-bridge.test.js, whose header
// explains what these tests pin; the shared setup is in
// test-support/broadcast-bridge-harness.js.
//
// The bridge remembers each client's last online state and what the desktop
// was last sent, across tests. Keep the order: the no-window ClientUpdated test
// must stay the first update for client-1, since it expects an auto-deploy.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  pushes,
  logs,
  deployments,
  history,
  state,
  bus,
  alertsMgr,
  clientMgr,
  restore,
  normalizeUSBNameKey,
  Bridge,
  ClientPush,
  flush,
  emit,
  reset,
  channels,
} = require('../test-support/broadcast-bridge-harness');

test.after(() => restore());
test.beforeEach(reset);

// --- The deliberate exceptions to the window guard --------------------------

test('ClientUpdated still records history and alerts with no window', async () => {
  // A headless server (window closed to the tray) must keep alerting and keep
  // its history series continuous. Only the renderer push is guarded.
  state.hasWindow = false;
  await emit('ClientUpdated', { UUID: 'client-1', Online: true });

  assert.deepEqual(pushes, [], 'nothing should be pushed without a window');
  assert.deepEqual(history, [['client', { UUID: 'client-1', Online: true }]]);
  assert.equal(alertsMgr.__callsTo('HandleClientUpdated').length, 1);
  assert.equal(deployments.trigger.length, 1, 'auto-deploy must still fire headless');
});

test('ClientUpdated sends the renderer the client without its internal raw reports', async () => {
  // The raw last reports (the running-app report alone can hold 4096 entries)
  // and change signatures are main-process bookkeeping; cloning them across IPC
  // on every heartbeat was the dominant cost. History and alerts still see them.
  const Client = {
    UUID: 'client-internal',
    Online: true,
    Vitals: { CPU: { UsagePercentage: 5 } },
    RunningApplications: { Items: [{ Name: 'show.exe' }] },
    ObservedRunningApplications: { Items: [{ Name: 'show.exe' }] },
    ObservedAudio: { Devices: [] },
    ObservedStorage: { Volumes: [] },
    ConnectedUSBDeviceList: [{ SerialNumber: 'x' }],
    ConnectedDisplayList: [{ ID: 'd' }],
    RunningApplicationsSignature: 'sig',
    ObservedRunningApplicationsSignature: 'sig2',
  };
  await emit('ClientUpdated', Client);
  assert.deepEqual(pushes, [], 'client changes are batched, not pushed one by one');
  ClientPush.FlushClientPushes();

  const Push = pushes.find((P) => P[0] === 'ClientPatches');
  assert.deepEqual(Push[1], [
    {
      UUID: 'client-internal',
      Online: true,
      Vitals: { CPU: { UsagePercentage: 5 } },
      RunningApplications: { Items: [{ Name: 'show.exe' }] },
    },
  ]);
  assert.equal(history[0][1], Client, 'history recording still gets the full client');
  assert.equal(alertsMgr.__callsTo('HandleClientUpdated')[0].args[0], Client);
});

test('DummyClientUpdated also records and alerts with no window', async () => {
  state.hasWindow = false;
  await emit('DummyClientUpdated', { UUID: 'dummy-1', Online: true });

  assert.deepEqual(pushes, []);
  assert.deepEqual(history, [['dummy', { UUID: 'dummy-1', Online: true }]]);
  // Dummies fire the same online/degraded triggers as real clients, via the
  // same handler.
  assert.equal(alertsMgr.__callsTo('HandleClientUpdated').length, 1);
});

test('the status history sampler records every client and dummy, even offline, with no window', async () => {
  // An offline client sends no updates, so this timer is the only thing that
  // keeps its timeline red for the length of an outage.
  state.hasWindow = false;
  state.clients = [
    null,
    [
      { UUID: 'client-1', Online: false },
      { UUID: 'client-2', Online: true },
    ],
  ];
  state.dummies = [null, [{ UUID: 'dummy-1', Online: false }]];
  await Bridge.SampleStatusHistory();

  assert.deepEqual(history, [
    ['client', { UUID: 'client-1', Online: false }],
    ['client', { UUID: 'client-2', Online: true }],
    ['dummy', { UUID: 'dummy-1', Online: false }],
  ]);
  assert.deepEqual(pushes, [], 'sampling pushes nothing');
});

test('the status history sampler logs a failed fetch and still samples the rest', async () => {
  state.clients = ['clients unavailable', null];
  await Bridge.SampleStatusHistory();

  assert.deepEqual(history, [['dummy', { UUID: 'dummy-1' }]]);
  assert.equal(logs.errors.length, 1);
});

test('ClientUpdated pushes and records when a window is present', async () => {
  await emit('ClientUpdated', { UUID: 'client-window', Online: false });
  ClientPush.FlushClientPushes();
  assert.deepEqual(pushes, [['ClientPatches', [{ UUID: 'client-window', Online: false }]]]);
  assert.equal(history.length, 1);
});

test('client patches carry only what changed, once per flush, in one message', async () => {
  const A = { UUID: 'patch-a', Online: true, Vitals: { CPU: { UsagePercentage: 1 } }, Big: [1] };
  const B = { UUID: 'patch-b', Online: true, Vitals: { CPU: { UsagePercentage: 2 } } };
  await emit('ClientUpdated', A);
  await emit('ClientUpdated', B);
  ClientPush.FlushClientPushes();
  assert.equal(pushes.length, 1, 'both clients ride one message');
  assert.deepEqual(
    pushes[0][1].map((P) => P.UUID),
    ['patch-a', 'patch-b']
  );
  pushes.length = 0;

  // A heartbeat: only the reading moved, and two of them inside one flush
  // interval collapse into the latest.
  A.Vitals = { CPU: { UsagePercentage: 3 } };
  await emit('ClientUpdated', A);
  A.Vitals = { CPU: { UsagePercentage: 4 } };
  await emit('ClientUpdated', A);
  ClientPush.FlushClientPushes();
  assert.deepEqual(pushes, [
    ['ClientPatches', [{ UUID: 'patch-a', Vitals: { CPU: { UsagePercentage: 4 } } }]],
  ]);
  pushes.length = 0;

  // Nothing changed at all: nothing is sent.
  await emit('ClientUpdated', A);
  ClientPush.FlushClientPushes();
  assert.deepEqual(pushes, []);

  // A field that went away is named, so the renderer drops it too.
  delete A.Big;
  await emit('ClientUpdated', A);
  ClientPush.FlushClientPushes();
  assert.deepEqual(pushes, [['ClientPatches', [{ UUID: 'patch-a', $Removed: ['Big'] }]]]);
});

test('a full client list flushes queued patches first and restarts the baselines', async () => {
  const Client = { UUID: 'client-1', Online: true, Vitals: { CPU: { UsagePercentage: 9 } } };
  state.clients = [null, [Client]];
  await emit('ClientUpdated', Client);
  await emit('ClientListChanged');
  assert.deepEqual(
    pushes.map((P) => P[0]),
    ['ClientPatches', 'SetFullClientList'],
    'the older patch must not land after the list'
  );
  pushes.length = 0;

  // The window now holds exactly the list, so the same client again is news to no one.
  await emit('ClientUpdated', Client);
  ClientPush.FlushClientPushes();
  assert.deepEqual(pushes, []);
});

// --- Online-transition auto-deployment --------------------------------------

test('auto-deployment fires once on an offline to online transition', async () => {
  await emit('ClientUpdated', { UUID: 'deploy-1', Online: true });
  assert.deepEqual(deployments.trigger, [[['deploy-1'], 'client-online']]);

  // Still online: no repeat.
  await emit('ClientUpdated', { UUID: 'deploy-1', Online: true });
  assert.equal(deployments.trigger.length, 1);
});

test('auto-deployment does not fire for a client that stays offline', async () => {
  await emit('ClientUpdated', { UUID: 'deploy-2', Online: false });
  await emit('ClientUpdated', { UUID: 'deploy-2', Online: false });
  assert.deepEqual(deployments.trigger, []);
});

test('an outdated client gets its scripts when it is updated, even if it never went offline', async () => {
  // Its restart may be over within the offline grace period.
  await emit('ClientUpdated', { UUID: 'old-1', Online: true, Outdated: true });
  assert.deepEqual(deployments.trigger, []);
  await emit('ClientUpdated', { UUID: 'old-1', Online: true, Outdated: false });
  assert.deepEqual(deployments.trigger, [[['old-1'], 'client-online']]);
});

test('auto-deployment is rate-limited across a flapping connection', async () => {
  // A client flapping on a bad switch port must not re-deploy on every bounce.
  await emit('ClientUpdated', { UUID: 'flap-1', Online: true });
  assert.equal(deployments.trigger.length, 1);

  await emit('ClientUpdated', { UUID: 'flap-1', Online: false });
  await emit('ClientUpdated', { UUID: 'flap-1', Online: true });
  assert.equal(deployments.trigger.length, 1, 'the cooldown should suppress the second deploy');
});

test('auto-deployment ignores a client with no UUID', async () => {
  await emit('ClientUpdated', { Online: true });
  assert.deepEqual(deployments.trigger, []);
});

test('a failing auto-deployment is caught and logged, not left unhandled', async () => {
  // The handler attaches a .catch to a floating promise; without it a failed
  // deployment becomes an unhandled rejection.
  state.deployRejects = true;
  await emit('ClientUpdated', { UUID: 'catch-1', Online: true });

  assert.equal(deployments.trigger.length, 1);
  assert.equal(logs.errors.length, 1);
  assert.match(String(logs.errors[0][0]), /Auto deployment on online transition failed/);
});

// --- USB criticality resolution ---------------------------------------------

test('a USB device with a guarded serial is treated as critical', async () => {
  state.isSerialCritical = [null, true];
  await emit('USBDeviceAdded', { UUID: 'client-1' }, { SerialNumber: 'SN123' });

  assert.equal(alertsMgr.__callsTo('HandleCriticalUSBDeviceConnected').length, 1);
  assert.equal(alertsMgr.__callsTo('HandleNonCriticalUSBDeviceConnected').length, 0);
  // A serial was present, so the name fallback must not be consulted.
  assert.equal(clientMgr.__callsTo('IsUSBNameCritical').length, 0);
});

test('a serial-less USB device falls back to the name+quantity guard', async () => {
  state.isSerialCritical = [null, false];
  state.isNameCritical = [null, true];
  await emit(
    'USBDeviceAdded',
    { UUID: 'client-1' },
    { ManufacturerName: 'Acme', ProductName: 'Dongle' }
  );

  assert.equal(clientMgr.__callsTo('IsUSBNameCritical').length, 1);
  assert.equal(
    clientMgr.__callsTo('IsUSBNameCritical')[0].args[1],
    normalizeUSBNameKey('Acme', 'Dongle')
  );
  assert.equal(alertsMgr.__callsTo('HandleCriticalUSBDeviceConnected').length, 1);
});

test('a device with a serial that is not guarded stays non-critical', async () => {
  state.isSerialCritical = [null, false];
  state.isNameCritical = [null, true]; // would match, but must not be consulted
  await emit('USBDeviceAdded', { UUID: 'client-1' }, { SerialNumber: 'SN123' });

  assert.equal(clientMgr.__callsTo('IsUSBNameCritical').length, 0);
  assert.equal(alertsMgr.__callsTo('HandleNonCriticalUSBDeviceConnected').length, 1);
});

test('a whitespace-only serial is treated as absent', async () => {
  state.isSerialCritical = [null, false];
  state.isNameCritical = [null, true];
  await emit('USBDeviceAdded', { UUID: 'client-1' }, { SerialNumber: '   ' });
  assert.equal(clientMgr.__callsTo('IsUSBNameCritical').length, 1);
});

test('a criticality lookup failure is logged and fires no criticality alert', async () => {
  state.isSerialCritical = ['db exploded', false];
  await emit('USBDeviceAdded', { UUID: 'client-1' }, { SerialNumber: 'SN123' });

  assert.equal(logs.errors.length, 1);
  assert.equal(alertsMgr.__callsTo('HandleCriticalUSBDeviceConnected').length, 0);
  assert.equal(alertsMgr.__callsTo('HandleNonCriticalUSBDeviceConnected').length, 0);
  // The plain connected alert still fires; only the criticality branch is lost.
  assert.equal(alertsMgr.__callsTo('HandleUSBDeviceConnected').length, 1);
});

test('USB removal mirrors the same criticality resolution', async () => {
  state.isSerialCritical = [null, true];
  await emit('USBDeviceRemoved', { UUID: 'client-1' }, { SerialNumber: 'SN123' });

  assert.equal(channels().includes('USBDeviceRemoved'), true);
  assert.equal(alertsMgr.__callsTo('HandleCriticalUSBDeviceDisconnected').length, 1);
});

test('USB events are skipped entirely without a window', async () => {
  state.hasWindow = false;
  await emit('USBDeviceAdded', { UUID: 'client-1' }, { SerialNumber: 'SN123' });
  await emit('USBDeviceRemoved', { UUID: 'client-1' }, { SerialNumber: 'SN123' });
  assert.deepEqual(pushes, []);
  assert.equal(alertsMgr.__calls.length, 0);
});

// --- Audio transitions --------------------------------------------------------

test('an audio transition reaches the alert pipeline with its client and change', async () => {
  const Change = { Kind: 'muted', Endpoint: { EndpointID: 'e1' }, IsCritical: true };
  await emit('AudioDeviceChanged', { UUID: 'client-1' }, Change);
  const [Call] = alertsMgr.__callsTo('HandleAudioDeviceChange');
  assert.deepEqual(Call.args, [{ UUID: 'client-1' }, Change]);
});

test('audio transitions are skipped without a window', async () => {
  state.hasWindow = false;
  await emit('AudioDeviceChanged', { UUID: 'client-1' }, { Kind: 'connected' });
  assert.equal(alertsMgr.__callsTo('HandleAudioDeviceChange').length, 0);
});

test('a failing audio alert is logged, never thrown into the emitter', async () => {
  state.alertsReject = true;
  await emit('AudioDeviceChanged', { UUID: 'client-1' }, { Kind: 'connected' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(
    logs.errors.some((Entry) => String(Entry[0]).includes('HandleAudioDeviceChange')),
    'the rejection was logged'
  );
});

// --- Application start/stop -------------------------------------------------

test('a critical application start routes to the critical alert handler', async () => {
  state.isApplicationCritical = [null, true];
  await emit('ApplicationStarted', { UUID: 'client-1' }, { Name: 'qlab' });

  assert.equal(alertsMgr.__callsTo('HandleApplicationStarted').length, 1);
  assert.equal(alertsMgr.__callsTo('HandleCriticalApplicationStarted').length, 1);
  assert.equal(alertsMgr.__callsTo('HandleNonCriticalApplicationStarted').length, 0);
});

test('a non-critical application stop routes to the non-critical handler', async () => {
  state.isApplicationCritical = [null, false];
  await emit('ApplicationStopped', { UUID: 'client-1' }, { Name: 'notepad' });

  assert.equal(alertsMgr.__callsTo('HandleApplicationStopped').length, 1);
  assert.equal(alertsMgr.__callsTo('HandleNonCriticalApplicationStopped').length, 1);
});

test('an application criticality failure is logged without a criticality alert', async () => {
  state.isApplicationCritical = ['db exploded', false];
  await emit('ApplicationStarted', { UUID: 'client-1' }, { Name: 'qlab' });

  assert.equal(logs.errors.length, 1);
  assert.equal(alertsMgr.__callsTo('HandleCriticalApplicationStarted').length, 0);
  assert.equal(alertsMgr.__callsTo('HandleNonCriticalApplicationStarted').length, 0);
});

test('a rejected alert handler is caught and logged rather than crashing', async () => {
  // Every AlertsManager call is fire-and-forget with a .catch; without it these
  // become unhandled rejections.
  state.alertsReject = true;
  await emit('ApplicationStarted', { UUID: 'client-1' }, { Name: 'qlab' });
  assert.ok(logs.errors.length >= 1);
});

test('a burst of list changes sends the full client list at most twice, ending current', async () => {
  // Each refresh is a DB read, four history syncs and the whole list to every
  // renderer; a burst only needs the state it ends on.
  reset();
  pushes.length = 0;
  for (let I = 0; I < 10; I++) bus.emit(I % 2 ? 'GroupListChanged' : 'ClientListChanged');
  state.clients = [null, [{ UUID: 'client-1' }, { UUID: 'client-2' }]];
  await flush(20);
  const Lists = pushes.filter((P) => P[0] === 'SetFullClientList');
  assert.ok(Lists.length >= 1 && Lists.length <= 2, `sent ${Lists.length} times`);
  assert.deepEqual(
    Lists.at(-1)[1].map((C) => C.UUID),
    ['client-1', 'client-2'],
    'the last list sent reflects the final state'
  );

  // Once settled, the next change is sent again (nothing stays latched).
  pushes.length = 0;
  await emit('ClientListChanged');
  assert.equal(pushes.filter((P) => P[0] === 'SetFullClientList').length, 1);
});

test('a burst of changes to monitors, dummies, terminals or tags sends each list at most twice', async () => {
  // A bulk edit changes dozens of them within a moment; every push is a whole list.
  const Lists = [
    ['MonitoringTargetListChanged', 'SetFullMonitoringTargetList'],
    ['DummyClientListChanged', 'SetFullDummyClientList'],
    ['FreeKioskTerminalListChanged', 'SetFullFreeKioskTerminalList'],
    ['TagListChanged', 'SetTagList'],
  ];
  for (const [Event, Channel] of Lists) {
    reset();
    pushes.length = 0;
    for (let I = 0; I < 10; I++) bus.emit(Event);
    await flush(20);
    const Sent = pushes.filter((P) => P[0] === Channel).length;
    assert.ok(Sent >= 1 && Sent <= 2, `${Channel} was sent ${Sent} times`);
    pushes.length = 0;
    await emit(Event);
    assert.equal(pushes.filter((P) => P[0] === Channel).length, 1, `${Channel} after the burst`);
  }
});
