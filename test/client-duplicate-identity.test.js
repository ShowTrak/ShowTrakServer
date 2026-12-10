const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CreateDuplicateTracker,
  DUPLICATE_OVERLAP_MS,
  DUPLICATE_SILENCE_MS,
} = require('../dist/Modules/ClientManager/duplicate-identity');

// Telling two machines connected as one client (a cloned disk, a cloned
// virtual machine) from one machine reconnecting. Both look like a second
// connection with the same UUID; only with two machines do BOTH keep reporting.
//
// Getting it wrong either way costs something:
//   - missing it: every command sent to the client runs on two machines, and
//     nothing says so;
//   - seeing it where it is not: every reconnect, or change of network, would
//     put a warning on a healthy client.

const T0 = 1_800_000_000_000;
const SECOND = 1000;

/** `Seconds` of heartbeats, one a second, from each of `Sources` in turn. */
function report(Tracker, UUID, Sources, From, Seconds) {
  let Last = null;
  for (let Tick = 0; Tick <= Seconds; Tick += 1) {
    for (const [ID, Address] of Sources) {
      Last = Tracker.Note(UUID, ID, Address, From + Tick * SECOND);
    }
  }
  return Last;
}

test('one connection is one machine, however long it reports', () => {
  const Tracker = CreateDuplicateTracker();
  assert.equal(report(Tracker, 'c1', [['a', '10.0.0.5']], T0, 120), null);
});

test('two connections that both keep reporting are two machines', () => {
  const Tracker = CreateDuplicateTracker();
  const Both = [
    ['a', '10.0.0.5'],
    ['b', '10.0.0.6'],
  ];
  // Not at once: a moment of both is what a reconnect looks like too.
  assert.equal(report(Tracker, 'c1', Both, T0, 4), null);
  assert.deepEqual(report(Tracker, 'c1', Both, T0 + 5 * SECOND, 0), ['10.0.0.5', '10.0.0.6']);
  assert.equal(DUPLICATE_OVERLAP_MS, 5000);
});

test('a copy that joins a machine already connected is found the same way', () => {
  const Tracker = CreateDuplicateTracker();
  report(Tracker, 'c1', [['a', '10.0.0.5']], T0, 600);
  const Joined = T0 + 601 * SECOND;
  const Both = [
    ['a', '10.0.0.5'],
    ['b', '10.0.0.6'],
  ];
  assert.equal(report(Tracker, 'c1', Both, Joined, 4), null);
  assert.deepEqual(report(Tracker, 'c1', Both, Joined + 5 * SECOND, 0), ['10.0.0.5', '10.0.0.6']);
});

test('a reconnect is not two machines: the old connection falls silent', () => {
  const Tracker = CreateDuplicateTracker();
  report(Tracker, 'c1', [['old', '10.0.0.5']], T0, 60);
  // The server has not noticed the old one is gone (a half-open connection is
  // only found at the next ping timeout), and the new one is already here.
  assert.equal(report(Tracker, 'c1', [['new', '10.0.0.5']], T0 + 61 * SECOND, 120), null);
});

test('nor is a change of network, with a report or two still on its way', () => {
  const Tracker = CreateDuplicateTracker();
  report(Tracker, 'c1', [['wifi', '10.0.0.5']], T0, 60);
  const Switched = T0 + 61 * SECOND;
  Tracker.Note('c1', 'wired', '10.0.10.5', Switched);
  // What the old connection had already sent arrives after the new one began.
  assert.equal(Tracker.Note('c1', 'wifi', '10.0.0.5', Switched + 200), null);
  assert.equal(Tracker.Note('c1', 'wifi', '10.0.0.5', Switched + 1500), null);
  assert.equal(report(Tracker, 'c1', [['wired', '10.0.10.5']], Switched + SECOND, 120), null);
});

test('a client that reconnects again and again is still one machine', () => {
  const Tracker = CreateDuplicateTracker();
  let At = T0;
  for (let Round = 0; Round < 30; Round += 1) {
    assert.equal(report(Tracker, 'c1', [[`s${Round}`, '10.0.0.5']], At, 3), null);
    At += 4 * SECOND;
  }
});

test('two machines behind one address are still two machines', () => {
  const Tracker = CreateDuplicateTracker();
  const Both = [
    ['a', '192.168.1.1'],
    ['b', '192.168.1.1'],
  ];
  assert.deepEqual(report(Tracker, 'c1', Both, T0, 6), ['192.168.1.1']);
});

test('clients are told apart', () => {
  const Tracker = CreateDuplicateTracker();
  const Mixed = [
    ['a', '10.0.0.5'],
    ['b', '10.0.0.6'],
  ];
  for (let Tick = 0; Tick <= 30; Tick += 1) {
    assert.equal(Tracker.Note('c1', 'a', '10.0.0.5', T0 + Tick * SECOND), null);
    assert.equal(Tracker.Note('c2', 'b', '10.0.0.6', T0 + Tick * SECOND), null);
  }
  assert.ok(report(Tracker, 'c3', Mixed, T0, 6));
});

test('it is over when one of them leaves', () => {
  const Tracker = CreateDuplicateTracker();
  const Both = [
    ['a', '10.0.0.5'],
    ['b', '10.0.0.6'],
  ];
  assert.ok(report(Tracker, 'c1', Both, T0, 10));
  // Its connection closed.
  Tracker.Forget('c1', 'b');
  assert.equal(report(Tracker, 'c1', [['a', '10.0.0.5']], T0 + 11 * SECOND, 5), null);
});

test('or simply stops reporting, with its connection never seen to close', () => {
  const Tracker = CreateDuplicateTracker();
  const Both = [
    ['a', '10.0.0.5'],
    ['b', '10.0.0.6'],
  ];
  assert.ok(report(Tracker, 'c1', Both, T0, 10));
  const Alone = [['a', '10.0.0.5']];
  // Still counted for a while: one missed report is not it leaving.
  assert.ok(report(Tracker, 'c1', Alone, T0 + 11 * SECOND, 5));
  const Later = T0 + 10 * SECOND + DUPLICATE_SILENCE_MS + SECOND;
  assert.equal(report(Tracker, 'c1', Alone, Later, 5), null);
  // And a new second connection starts from nothing.
  assert.equal(report(Tracker, 'c1', [...Alone, ['c', '10.0.0.7']], Later + 6 * SECOND, 3), null);
});

test('three machines are all named', () => {
  const Tracker = CreateDuplicateTracker();
  const All = [
    ['a', '10.0.0.7'],
    ['b', '10.0.0.5'],
    ['c', '10.0.0.6'],
  ];
  assert.deepEqual(report(Tracker, 'c1', All, T0, 6), ['10.0.0.5', '10.0.0.6', '10.0.0.7']);
});

test('forgetting what was never noted is nothing', () => {
  const Tracker = CreateDuplicateTracker();
  Tracker.Forget('nobody', 'x');
  Tracker.Note('c1', 'a', '10.0.0.5', T0);
  Tracker.Forget('c1', 'other');
  Tracker.Forget('c1', 'a');
  assert.equal(Tracker.Note('c1', 'a', '10.0.0.5', T0 + SECOND), null);
});
