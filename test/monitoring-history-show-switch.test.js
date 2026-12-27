// The history of checks when another show is opened.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../dist/main/monitoring-history.js');
const Harness = require('../test-support/broadcast-bridge-harness');
test.after(() => Harness.restore());
test.beforeEach(Harness.reset);

test("a check of the show just opened does not show the previous show's history", async () => {
  const show1 = {
    TargetID: 1,
    Checks: [{ CheckID: 1, LastChecked: 1, Online: true, LastLatencyMs: 5 }],
  };
  H.recordMonitoringHistorySample(show1);
  assert.equal(H.getMonitoringCheckHistory(1).length, 1);
  // What ReinitializeSystem tells the history store, replayed into the real store with the
  // new show's list, whose first check also has id 1 and has not run yet.
  await Harness.emit('ReinitializeSystem');
  const calls = Harness.history.filter(([k]) => k === 'sync-monitoring');
  calls.forEach(([, list], i) =>
    H.syncMonitoringHistoryStore(
      i === calls.length - 1
        ? [{ TargetID: 1, Checks: [{ CheckID: 1, LastChecked: null, Online: false }] }]
        : list
    )
  );
  assert.deepEqual(H.getMonitoringCheckHistory(1), []);
});
