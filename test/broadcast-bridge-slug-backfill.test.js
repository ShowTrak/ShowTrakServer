// Opening an old show file at run time must back-fill slugs, as a start does, and
// only once the clients of the previous show are out of the cache.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../test-support/broadcast-bridge-harness');
test.after(() => H.restore());
test.beforeEach(H.reset);

test('ReinitializeSystem back-fills the slugs of the show it has just opened', async () => {
  const Calls = [];
  const { BackfillSlugs, ClearCache } = H.clientMgr;
  H.clientMgr.BackfillSlugs = async () => Calls.push('backfill');
  H.clientMgr.ClearCache = async () => Calls.push('clear');
  await H.emit('ReinitializeSystem');
  Object.assign(H.clientMgr, { BackfillSlugs, ClearCache });
  assert.deepEqual(Calls, ['clear', 'backfill']);
});
