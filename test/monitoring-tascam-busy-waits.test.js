// While another controller holds an MX-8A's only connection, ShowTrak's levels
// connection waits longer after each refusal. It used to knock every 1.5 s for as
// long as that lasted: 57,600 connections a day on a small network chip.
const test = require('node:test');
const assert = require('node:assert/strict');
const { load, withUnit, target } = require('../test-support/tascam-mx8a-harness');

const TILE = { ShowTileLevels: true, TileChannels: ['out:1'], ReadLevels: true };
const WAITS = [1500, 5000, 15000, 60000];

// The waits between connections, each cut to a few milliseconds.
function recordWaits(t) {
  const waits = [];
  const real = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => {
    if (WAITS.includes(ms)) waits.push(ms);
    return real(fn, ms > 500 ? 5 : ms, ...args);
  };
  t.after(() => (global.setTimeout = real));
  const reached = async (n) => {
    const end = Date.now() + 5000;
    while (waits.length < n && Date.now() < end) await new Promise((r) => real(r, 2));
    return waits.slice(0, n);
  };
  return { waits, reached };
}

test('the levels wait longer after each refusal, and start over for an operator', async (t) => {
  const { waits, reached } = recordWaits(t);
  const M = load();
  await withUnit({ busy: true }, async (unit) => {
    const Target = target(unit.port, TILE);
    M.StartLiveLevels(Target, () => {});
    assert.deepEqual(await reached(6), [1500, 5000, 15000, 60000, 60000, 60000]);

    // Running an action, and opening the view of a check whose tile is streaming.
    for (const Press of [
      () => M.RunAction(Target, 'identify', {}),
      () => M.RetryLiveLevels(Target),
    ]) {
      await reached(waits.length + 4);
      waits.length = 0;
      await Press();
      const seen = (await reached(8)).slice();
      const from = seen.indexOf(1500);
      assert.ok(from >= 0 && from <= 2, `soon again: ${seen}`);
      assert.equal(seen[seen.lastIndexOf(1500) + 1], 5000, `and then longer: ${seen}`);
    }
  });
});
