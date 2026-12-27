// A check that is pointed at another address.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const DIST = path.join(__dirname, '..', 'dist');
const noop = () => {};
const logger = { CreateLogger: () => new Proxy({}, { get: () => noop }) };
const tick = () => new Promise((r) => setImmediate(r));
async function realDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-mon-'));
  const db = loadWithMocks(path.join(DIST, 'Modules', 'DB', 'index.js'), {
    '../Logger': logger,
    '../AppData': { Manager: { GetStorageDirectory: () => dir } },
  });
  await db.Manager.Ready();
  return db;
}
// probe(method, target) -> Promise<result>
async function manager(probe) {
  const db = await realDb();
  const events = [];
  const mod = loadWithMocks(path.join(DIST, 'Modules', 'MonitoringTargetManager', 'index.js'), {
    '../Logger': logger,
    '../DB': db,
    '../Broadcast': { Manager: { emit: (e, p) => events.push([e, p]) } },
    '../MonitoringMethods': {
      Manager: {
        Has: () => true,
        NormalizeSettings: (_m, s) => s,
        GetTileWidget: () => null,
        Run: probe,
        BuildDebug: () => null,
        GetActionOptions: () => ({}),
        GetSettingOptions: () => ({}),
      },
    },
  });
  return { M: mod.Manager, db: db.Manager, events };
}
const OK = { Success: true, LatencyMs: 5 };
const FAIL = { Success: false, Error: 'Timed out' };
const check = (o = {}) => ({
  Name: '',
  Address: '10.0.0.1',
  Method: 'ping',
  Settings: {},
  DegradedThresholdMs: 0,
  FailureThreshold: null,
  ...o,
});

test('a probe of the old address does not decide the edited check', async () => {
  let release;
  const { M } = await manager((_m, c) =>
    c.Address === '10.0.0.1'
      ? new Promise((r) => {
          release = () => r(OK);
        })
      : Promise.resolve(FAIL)
  );
  await M.Init();
  const [, t] = await M.Create({ Nickname: 'X', Interval: 5000, Checks: [check()] });
  const id = t.Checks[0].CheckID;
  const run = M.RunCheckNow(id);
  await tick();
  await M.Update(t.TargetID, { Checks: [check({ CheckID: id, Address: '10.0.0.2' })] });
  release();
  await run;
  const [, v] = await M.Get(t.TargetID);
  await M.Shutdown();
  assert.equal(v.Checks[0].Address, '10.0.0.2');
  assert.equal(v.Checks[0].Online, false, 'nothing at the new address has answered yet');
});

test('misses at the old address do not count against the new one', async () => {
  const { M } = await manager(async (_m, c) => (c.up ? OK : FAIL));
  await M.Init();
  const [, t] = await M.Create({
    Nickname: 'X',
    Interval: 5000,
    Checks: [check({ FailureThreshold: 3 })],
  });
  const id = t.Checks[0].CheckID;
  await M.RunCheckNow(id);
  await M.RunCheckNow(id);
  await M.Update(t.TargetID, {
    Checks: [check({ CheckID: id, Address: '10.0.0.2', FailureThreshold: 3 })],
  });
  await M.RunCheckNow(id);
  const [, v] = await M.Get(t.TargetID);
  await M.Shutdown();
  assert.equal(v.Checks[0].LastChecked, null, 'one miss of three at the new address');
});

test('a check re-pointed at another address does not keep the old address verdict', async () => {
  const { M } = await manager(async (_m, c) => (c.Address === '10.0.0.1' ? OK : FAIL));
  await M.Init();
  const [, t] = await M.Create({
    Nickname: 'X',
    Interval: 5000,
    Checks: [check({ FailureThreshold: 3 })],
  });
  const id = t.Checks[0].CheckID;
  await M.RunCheckNow(id);
  await M.Update(t.TargetID, {
    Checks: [check({ CheckID: id, Address: '10.0.0.2', FailureThreshold: 3 })],
  });
  await M.RunCheckNow(id);
  const [, v] = await M.Get(t.TargetID);
  await M.Shutdown();
  assert.equal(v.Checks[0].Online, false, 'reads Online though the new address never answered');
});

test('an edit made while a probe is running is checked promptly, not a whole interval later', async (t) => {
  const { MonitoringTarget } = loadWithMocks(
    path.join(DIST, 'Modules', 'MonitoringTargetManager', 'target.js'),
    {
      '../Logger': logger,
      '../DB': {
        Manager: { RunWithoutDirtyTracking: async () => [null, {}], Run: async () => [null, {}] },
      },
      '../Broadcast': { Manager: { emit: noop } },
      '../MonitoringMethods': {
        Manager: {
          GetTileWidget: () => null,
          GetActionOptions: () => ({}),
          GetSettingOptions: () => ({}),
          Run: (_m, c) => {
            probed.push(c.Address);
            return c.Address === 'old'
              ? new Promise((r) => {
                  release = () => r(FAIL);
                })
              : Promise.resolve(OK);
          },
        },
      },
    }
  );
  const probed = [];
  let release;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const T = new MonitoringTarget({ TargetID: 1, Nickname: 'x', Interval: 300000, Timestamp: 1 }, [
    { CheckID: 1, TargetID: 1, Method: 'ping', Address: 'old', Timestamp: 1 },
  ]);
  T.StartLoop();
  t.mock.timers.tick(1500);
  await tick();
  T.Checks[0].Address = 'new'; // what UpdateTarget does
  T.StartLoop();
  t.mock.timers.tick(1500);
  await tick(); // new loop finds the old probe running
  release();
  await tick();
  await tick();
  t.mock.timers.tick(10000);
  await tick();
  T.StopLoop();
  assert.deepEqual(
    probed,
    ['old', 'new'],
    '11 s after the edit the new address has not been probed (interval 300 s)'
  );
});
