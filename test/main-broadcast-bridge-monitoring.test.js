// The broadcast bridge's monitoring push de-duplication (src/main/
// broadcast-bridge-monitoring.ts): a monitor's unchanged tick is recorded and
// alerted but not pushed again. Split out of main-broadcast-bridge.test.js; the
// shared setup is in test-support/broadcast-bridge-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  pushes,
  history,
  state,
  alertsMgr,
  restore,
  emit,
  reset,
} = require('../test-support/broadcast-bridge-harness');

test.after(() => restore());
test.beforeEach(reset);

// --- Monitoring push de-duplication -----------------------------------------
//
// Each target re-emits MonitoringTargetUpdated on every tick of its own
// interval, changed or not. The renderer push is the expensive consumer (an IPC
// send plus a socket emit per authed Web UI client, each followed by a tile
// re-render), so it is skipped when the payload would paint identically,
// while history sampling and alert evaluation still see EVERY tick.
//
// The two directions both matter, and they pull against each other: suppress
// too little and idle targets keep re-painting; suppress too much and the
// tile's live latency readout freezes.
//
// These tests use TargetIDs of their own because the signature map is
// module-level state that outlives the per-test reset().

/** A minimal target snapshot in the shape ToJSON() produces. */
function monitorSnapshot(TargetID, overrides = {}) {
  return {
    TargetID,
    Nickname: 'Projector',
    Interval: 5000,
    GroupID: null,
    Weight: 100,
    Slug: 'projector',
    Timestamp: 1,
    Address: '10.0.0.5',
    Method: 'ping',
    DegradedThresholdMs: 0,
    LastSuccessAt: 1000,
    Online: true,
    Degraded: false,
    LastChecked: 1000,
    LastLatencyMs: 12,
    LastError: null,
    CheckCount: 1,
    Checks: [
      {
        CheckID: 1,
        TargetID,
        Name: '',
        Address: '10.0.0.5',
        Method: 'ping',
        Settings: {},
        DegradedThresholdMs: 0,
        Weight: 100,
        LastSuccessAt: 1000,
        Online: true,
        Degraded: false,
        LastChecked: 1000,
        LastLatencyMs: 12,
        LastError: null,
      },
    ],
    Type: 'monitor',
    ...overrides,
  };
}

test('an unchanged monitoring tick is pushed once, but always recorded and alerted', async () => {
  const ID = 9001;
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID));
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID));
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID));

  const pushed = pushes.filter(([channel]) => channel === 'MonitoringTargetUpdated');
  assert.equal(pushed.length, 1, 'an identical payload must not be re-pushed to the renderers');

  // The timeline is a per-tick series; skipping samples would put gaps in the
  // uptime/latency graph, which is the thing this must never do.
  assert.equal(
    history.filter(([kind]) => kind === 'monitoring').length,
    3,
    'history must record every tick regardless of whether the push was skipped'
  );
  assert.equal(
    alertsMgr.__callsTo('HandleMonitoringTargetUpdated').length,
    3,
    'alert evaluation must see every tick'
  );
});

test('only the per-tick timestamps advancing does not re-push', async () => {
  const ID = 9002;
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID));
  // Exactly what a healthy presence check (sACN / NDI / MQTT, no latency)
  // produces on its next tick: new clock values, nothing renderable changed.
  await emit(
    'MonitoringTargetUpdated',
    monitorSnapshot(ID, { Timestamp: 2, LastChecked: 6000, LastSuccessAt: 6000 })
  );

  assert.equal(
    pushes.filter(([channel]) => channel === 'MonitoringTargetUpdated').length,
    1,
    'Timestamp / LastChecked / LastSuccessAt are not rendered, so they must not force a push'
  );
});

test('a changed latency re-pushes, so the live latency readout cannot freeze', async () => {
  const ID = 9003;
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID));
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID, { LastLatencyMs: 48 }));

  assert.equal(
    pushes.filter(([channel]) => channel === 'MonitoringTargetUpdated').length,
    2,
    'the tile shows live latency, so a changed reading must reach the renderer'
  );
});

// Latency jitter used to defeat the gate: every tick of every check with a
// latency differed in its raw reading, so nearly all of them were pushed.
const monitorPushes = () => pushes.filter(([channel]) => channel === 'MonitoringTargetUpdated');
function withLatency(ID, Ms) {
  const Snap = monitorSnapshot(ID, { LastLatencyMs: Ms });
  Snap.Checks[0].LastLatencyMs = Ms;
  return Snap;
}

test('a latency that draws the same is not re-pushed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const ID = 9010;
  await emit('MonitoringTargetUpdated', withLatency(ID, 0.31));
  // Both draw "<1ms"; 12.2 and 11.8 both draw "12ms".
  await emit('MonitoringTargetUpdated', withLatency(ID, 0.44));
  await emit('MonitoringTargetUpdated', withLatency(ID + 1, 12.2));
  await emit('MonitoringTargetUpdated', withLatency(ID + 1, 11.8));
  assert.equal(monitorPushes().length, 2, 'one push per target, none for the repeats');
});

test('latency jitter is refreshed at most every ten seconds', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const ID = 9012;
  await emit('MonitoringTargetUpdated', withLatency(ID, 12));
  t.mock.timers.setTime(1_003_000);
  await emit('MonitoringTargetUpdated', withLatency(ID, 14));
  t.mock.timers.setTime(1_006_000);
  await emit('MonitoringTargetUpdated', withLatency(ID, 13));
  assert.equal(monitorPushes().length, 1, 'a few ms of jitter does not re-push straight away');

  t.mock.timers.setTime(1_010_000);
  await emit('MonitoringTargetUpdated', withLatency(ID, 15));
  assert.equal(monitorPushes().length, 2, 'but the readout catches up within ten seconds');
  assert.equal(monitorPushes()[1][1].LastLatencyMs, 15, 'with the latest reading');

  t.mock.timers.setTime(1_011_000);
  await emit('MonitoringTargetUpdated', withLatency(ID, 15.2));
  assert.equal(monitorPushes().length, 2, 'and the clock restarts from that push');
});

test('a latency that really moves, appears or goes is pushed at once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const ID = 9013;
  await emit('MonitoringTargetUpdated', withLatency(ID, 12));
  t.mock.timers.setTime(1_001_000);
  // Beyond max(5 ms, 25%).
  await emit('MonitoringTargetUpdated', withLatency(ID, 18));
  t.mock.timers.setTime(1_002_000);
  // A slow creep is measured from what was last pushed, not from the last tick.
  await emit('MonitoringTargetUpdated', withLatency(ID, 21));
  await emit('MonitoringTargetUpdated', withLatency(ID, 24));
  t.mock.timers.setTime(1_003_000);
  await emit('MonitoringTargetUpdated', withLatency(ID, null));
  await emit('MonitoringTargetUpdated', withLatency(ID, 24));
  assert.deepEqual(
    monitorPushes().map(([, Target]) => Target.LastLatencyMs),
    [12, 18, 24, null, 24]
  );
});

test('a status change re-pushes', async () => {
  const ID = 9004;
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID));
  await emit(
    'MonitoringTargetUpdated',
    monitorSnapshot(ID, { Online: false, LastLatencyMs: null, LastError: 'timed out' })
  );

  assert.equal(pushes.filter(([channel]) => channel === 'MonitoringTargetUpdated').length, 2);
});

test('a change confined to a dependent check re-pushes', async () => {
  const ID = 9005;
  const first = monitorSnapshot(ID);
  const second = monitorSnapshot(ID);
  // The target aggregate is unchanged; only the check's own state moved.
  second.Checks[0].Degraded = true;

  await emit('MonitoringTargetUpdated', first);
  await emit('MonitoringTargetUpdated', second);

  assert.equal(
    pushes.filter(([channel]) => channel === 'MonitoringTargetUpdated').length,
    2,
    'per-check state is rendered in the editor and history, so it must not be swallowed'
  );
});

test('a target with no usable TargetID is always pushed rather than dropped', async () => {
  await emit('MonitoringTargetUpdated', { Nickname: 'no id', Checks: [] });
  await emit('MonitoringTargetUpdated', { Nickname: 'no id', Checks: [] });

  assert.equal(
    pushes.filter(([channel]) => channel === 'MonitoringTargetUpdated').length,
    2,
    'without a key to de-duplicate on, the safe direction is to push'
  );
});

test('a deleted target stops occupying the signature map', async () => {
  const ID = 9006;
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID));
  assert.equal(pushes.filter(([channel]) => channel === 'MonitoringTargetUpdated').length, 1);

  // The full-list refresh is where the live set is known, so that is where
  // signatures for departed targets are dropped.
  state.targets = [null, []];
  await emit('MonitoringTargetListChanged');

  pushes.length = 0;
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID));
  assert.equal(
    pushes.filter(([channel]) => channel === 'MonitoringTargetUpdated').length,
    1,
    're-created target must push again rather than match a stale signature'
  );
});

test('a healthy monitor is pushed after a list that shows it as not checked yet', async () => {
  // Another version of the same show was opened: the same monitor, not checked yet.
  const ID = 9007;
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID));
  state.targets = [
    null,
    [monitorSnapshot(ID, { Online: false, LastChecked: null, LastLatencyMs: null })],
  ];
  await emit('MonitoringTargetListChanged');

  pushes.length = 0;
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID));
  await emit('MonitoringTargetUpdated', monitorSnapshot(ID));
  assert.equal(
    pushes.filter(([channel]) => channel === 'MonitoringTargetUpdated').length,
    1,
    'its first good check turns the tile green, and the next one is a repeat'
  );
});
