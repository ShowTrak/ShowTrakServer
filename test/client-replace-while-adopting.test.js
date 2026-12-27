// Replacing a client while another is adopted.
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const { boot } = require('../test-support/client-alerts-harness');
test.afterEach(() => mock.timers.reset());

test('a client adopted while another is being replaced stays in the list', async () => {
  const H = await boot({ rules: ['CLIENT_OFFLINE'] });
  await H.Clients.Create('old');

  // Another client is adopted as the replacement has just been written.
  const { db } = H;
  const WithTransaction = db.WithTransaction;
  db.WithTransaction = async (...Args) => {
    db.WithTransaction = WithTransaction;
    const Result = await WithTransaction.apply(db, Args);
    await H.Clients.Create('other');
    return Result;
  };
  const [Err] = await H.Clients.ReplaceClient('old', 'new');
  assert.equal(Err, null);

  assert.equal(await H.Clients.Exists('other'), true);
  const Known = (await H.Clients.GetAll())[1].map((C) => C.UUID).sort();
  assert.deepEqual(Known, ['new', 'other']);
});
