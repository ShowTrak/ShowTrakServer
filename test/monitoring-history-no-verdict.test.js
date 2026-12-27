// The history of a check that has not been answered yet.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const DIST = path.join(__dirname, '..', 'dist');

test('a check with no verdict gets no history sample from a list sync', () => {
  const H = require(path.join(DIST, 'main', 'monitoring-history.js'));
  const T = { TargetID: 1, Checks: [{ CheckID: 777, LastChecked: null, Online: false }] };
  H.recordMonitoringHistorySample(T);
  assert.equal(H.getMonitoringCheckHistory(777).length, 0, 'the per-tick path skips it');
  H.syncMonitoringHistoryStore([T]);
  assert.deepEqual(H.getMonitoringCheckHistory(777), []);
});
