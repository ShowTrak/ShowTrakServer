const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

function dist(...parts) {
  return path.join(__dirname, '..', 'dist', ...parts);
}

// The loader every device test goes through. A test that loads its module and
// then probes an emulator relies on getting nothing an earlier test left behind.

test('a load empties every cache bucket, so a module loaded again cannot serve what the last test cached', () => {
  const { Manager } = require(dist('Modules', 'CacheManager'));

  // What a probe leaves behind: a snapshot under address, port and timeout. A
  // long life here, so the test does not lean on the clock.
  const snapshots = Manager.GetBucket('MonitoringMethods:HyperDeck');
  const unrelated = Manager.GetBucket('Test:LoadWithMocks');
  snapshots.Set('127.0.0.1|9993|2000', { Model: 'the deck of the test before' }, 60_000);
  unrelated.Set('anything', 1, 60_000);

  loadWithMocks(dist('Modules', 'MonitoringMethods', 'hyperdeck.js'), {});

  assert.equal(snapshots.Get('127.0.0.1|9993|2000'), null);
  assert.equal(unrelated.Get('anything'), null);
});
