// A run that is answered twice, or late.
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
test.afterEach(() => mock.timers.reset());
function executions() {
  let n = 0;
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ScriptExecutionManager', 'index.js'),
    {
      '../Logger': { CreateLogger: () => ({ error() {}, warn() {}, log() {} }) },
      '../ScriptManager': {
        Manager: {
          Get: async (ID) => ({
            ID,
            Name: ID,
            Timeout: 1000,
            Platforms: { Windows: 'a.bat' },
            CompatiblePlatforms: ['Windows'],
          }),
        },
      },
      '../ClientManager': {
        Manager: {
          Get: async (UUID) => [null, { UUID, OperatingSystem: 'Windows', Online: true }],
        },
      },
      '../Broadcast': { Manager: { on() {}, emit() {} } },
      '../UUID': { Manager: { Generate: () => `r${++n}` } },
    }
  );
  return Manager;
}

test('a second answer does not turn a completed run into a failed one', async () => {
  const M = executions();
  const ID = await M.AddToQueue('c1', 's');
  await M.Complete(ID, null);
  await M.Complete(ID, 'Script file is missing'); // the cloned machine answers too
  assert.equal((await M.GetExecution(ID)).Status, 'Completed');
});

test('a late answer does not start a queued script while another still runs', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1e12 });
  const M = executions();
  const A = await M.AddToQueue('c1', 'a');
  await M.AddToQueue('c1', 'b');
  await M.AddToQueue('c1', 'c');
  mock.timers.tick(1000); // a times out, b is sent
  await M.Complete(A, null); // a answers late, b is still running
  const All = await M.GetAllExecutions();
  assert.deepEqual(
    All.map((E) => E.Dispatched),
    [true, true, false]
  );
});
