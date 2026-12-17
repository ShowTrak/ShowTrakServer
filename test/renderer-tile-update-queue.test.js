const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// When the desktop and Web UI redraw client tiles after live patches
// (src/UI/js/app/lib/tile-update-queue.ts): state changes on the next frame,
// readings on a once-a-second tick, all together.

const Queue = require(
  path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app', 'lib', 'tile-update-queue.js')
);

function harness() {
  const frames = [];
  const timers = [];
  const flushed = [];
  const clock = { t: 10000 };
  const queue = Queue.CreateTileUpdateQueue({
    RequestFrame: (cb) => frames.push(cb),
    SetTimer: (cb, ms) => timers.push({ cb, ms, due: clock.t + ms }),
    Now: () => clock.t,
    Flush: (UUIDs) => flushed.push(UUIDs.slice().sort()),
  });
  const frame = () => frames.splice(0).forEach((cb) => cb());
  // Runs the timers, moving the clock on to when they were due.
  const tick = () =>
    timers.splice(0).forEach(({ cb, due }) => {
      clock.t = Math.max(clock.t, due);
      cb();
    });
  const advance = (ms) => (clock.t += ms);
  return { queue, frames, timers, flushed, frame, tick, advance, clock };
}

const SECOND = Queue.ROUTINE_TILE_INTERVAL_MS;

test('a patch of readings is routine; anything else, or a removal, is not', () => {
  const { IsRoutinePatch } = Queue;
  assert.equal(IsRoutinePatch({ UUID: 'a', Vitals: {}, LastSeen: 1 }), true);
  assert.equal(IsRoutinePatch({ UUID: 'a', LastSeen: 1 }), true);
  assert.equal(
    IsRoutinePatch({ UUID: 'a', Vitals: {}, Temperatures: [], NetworkSampledAt: 1 }),
    true
  );
  assert.equal(IsRoutinePatch({ UUID: 'a', Vitals: {}, RunningApplications: [] }), false);
  assert.equal(IsRoutinePatch({ UUID: 'a', Vitals: {}, Online: false }), false);
  assert.equal(IsRoutinePatch({ UUID: 'a', ResourceAlarms: [] }), false);
  assert.equal(IsRoutinePatch({ UUID: 'a', Vitals: {}, $Removed: ['Temperatures'] }), false);
});

test('a state change is drawn on the next frame', () => {
  const H = harness();
  H.queue.Mark('a', false);
  H.queue.Schedule();
  assert.equal(H.frames.length, 1);
  assert.equal(H.timers.length, 0, 'nothing routine, no tick');
  H.frame();
  assert.deepEqual(H.flushed, [['a']]);
});

test('readings wait for the tick, then every waiting tile goes in one frame', () => {
  const H = harness();
  H.queue.Mark('a', true);
  H.queue.Schedule();
  H.queue.Mark('b', true);
  H.queue.Schedule();
  assert.equal(H.frames.length, 0, 'no frame for readings alone');
  assert.equal(H.timers.length, 1, 'one tick for all of them');
  assert.equal(H.timers[0].ms, 0, 'the first after a quiet spell is due at once');
  H.tick();
  assert.equal(H.frames.length, 1);
  H.frame();
  assert.deepEqual(H.flushed, [['a', 'b']]);
});

test('the tick keeps a steady beat: a second after the last, however late the next reading', () => {
  const H = harness();
  H.queue.Mark('a', true);
  H.queue.Schedule();
  H.tick();
  H.frame();
  H.advance(400);
  H.queue.Mark('a', true);
  H.queue.Schedule();
  H.advance(300);
  H.queue.Mark('b', true);
  H.queue.Schedule();
  assert.equal(H.timers.length, 1);
  assert.equal(H.timers[0].ms, SECOND - 400, 'due a second after the last tick');
  H.tick();
  H.frame();
  assert.deepEqual(H.flushed, [['a'], ['a', 'b']]);
  H.advance(250);
  H.queue.Mark('b', true);
  H.queue.Schedule();
  assert.equal(H.timers[0].ms, SECOND - 250, 'and the beat holds');
});

test('a tick never waits longer than a second, even if the clock goes back', () => {
  const H = harness();
  H.queue.Mark('a', true);
  H.queue.Schedule();
  H.tick();
  H.frame();
  H.clock.t -= 60000;
  H.queue.Mark('a', true);
  H.queue.Schedule();
  assert.equal(H.timers[0].ms, SECOND);
});

test('after a quiet second the next reading goes at once', () => {
  const H = harness();
  H.queue.Mark('a', true);
  H.queue.Schedule();
  H.tick();
  H.frame();
  H.advance(SECOND + 200);
  H.queue.Mark('a', true);
  H.queue.Schedule();
  assert.equal(H.timers[0].ms, 0);
});

test('a state change takes the client’s waiting readings along, once', () => {
  const H = harness();
  H.queue.Mark('a', true);
  H.queue.Mark('b', true);
  H.queue.Schedule();
  H.queue.Mark('a', false);
  H.queue.Schedule();
  H.frame();
  assert.deepEqual(H.flushed, [['a']], 'drawn now, with its readings');
  H.tick();
  H.frame();
  assert.deepEqual(H.flushed, [['a'], ['b']], 'and not again on the tick');
});

test('readings for a client already due next frame go with that frame', () => {
  const H = harness();
  H.queue.Mark('a', false);
  H.queue.Mark('a', true);
  H.queue.Schedule();
  assert.equal(H.timers.length, 0);
  H.frame();
  assert.deepEqual(H.flushed, [['a']]);
});

test('one frame however many patches arrive before it', () => {
  const H = harness();
  for (const UUID of ['a', 'b', 'c']) {
    H.queue.Mark(UUID, false);
    H.queue.Schedule();
  }
  assert.equal(H.frames.length, 1);
  H.frame();
  assert.deepEqual(H.flushed, [['a', 'b', 'c']]);
  H.queue.Schedule();
  assert.equal(H.frames.length, 0, 'nothing marked, nothing asked for');
});

test('the tick re-arms for readings that arrive after it fired', () => {
  const H = harness();
  H.queue.Mark('a', true);
  H.queue.Schedule();
  H.tick();
  H.frame();
  assert.deepEqual(H.flushed, [['a']]);
  H.advance(100);
  H.queue.Mark('a', true);
  H.queue.Schedule();
  assert.equal(H.timers.length, 1, 'a new tick for the next reading');
  assert.equal(H.frames.length, 0, 'and no frame before it');
  H.tick();
  H.frame();
  assert.deepEqual(H.flushed, [['a'], ['a']]);
});

test('a reading that lands while its tile waits for the tick frame goes with that frame', () => {
  const H = harness();
  H.queue.Mark('a', true);
  H.queue.Schedule();
  H.tick();
  H.queue.Mark('a', true);
  H.queue.Schedule();
  assert.equal(H.timers.length, 0, 'no second tick: the frame already has it');
  H.frame();
  assert.deepEqual(H.flushed, [['a']]);
});
