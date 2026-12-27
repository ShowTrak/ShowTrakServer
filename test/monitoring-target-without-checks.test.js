// A monitor left without checks.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const DIST = path.join(__dirname, '..', 'dist');
const noop = () => {};
const logger = { CreateLogger: () => new Proxy({}, { get: () => noop }) };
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

test('a monitor whose checks were all removed stays empty after a restart', async () => {
  const { M } = await manager(async () => FAIL);
  await M.Init();
  const [, t] = await M.Create({ Nickname: 'X', Interval: 5000, Checks: [check()] });
  const [err, after] = await M.Update(t.TargetID, { Checks: [] });
  assert.equal(err, null);
  assert.equal(after.CheckCount, 0);
  await M.Reload(); // same path as a restart / show reload
  const [, list] = await M.GetAll();
  await M.Shutdown();
  assert.deepEqual(
    list[0].Checks.map((c) => [c.Method, c.Address]),
    []
  );
});
