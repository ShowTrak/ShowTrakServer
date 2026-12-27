// The alerts of a monitor and its checks while an action is slow.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const tick = () => new Promise((r) => setTimeout(r, 5));
async function alerts(rules, execute) {
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'AlertsManager', 'index.js'),
    {
      '../Logger': { CreateLogger: () => new Proxy({}, { get: () => () => {} }) },
      '../DB': {
        Manager: {
          All: async () => [null, rules],
          Run: async () => [null, { changes: 1 }],
          RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
        },
      },
      '../AlertActions': { Manager: { GetAll: () => [], Execute: execute } },
      '../Broadcast': { Manager: { emit: () => {} } },
      '../Utils': require('../dist/Modules/Utils'),
    }
  );
  await Manager.Init();
  return Manager;
}
const rule = (RuleID, TriggerType, Scope, name) => ({
  RuleID,
  Title: name,
  Scope: JSON.stringify(Scope),
  TriggerType,
  TriggerConfig: '{}',
  Actions: JSON.stringify([{ Type: 'http-api', Settings: { name } }]),
  Enabled: 1,
  Timestamp: 1,
  UpdatedAt: 1,
});
const target = (online, at) => ({
  TargetID: 1,
  Nickname: 'Proj',
  GroupID: null,
  Address: 'a',
  Online: online,
  Degraded: false,
  LastChecked: at,
  LastError: online ? null : 'x',
  Checks: [
    {
      CheckID: 5,
      Name: 'Ping',
      Address: 'a',
      Method: 'ping',
      Online: online,
      Degraded: false,
      LastChecked: at,
      LastError: null,
    },
  ],
});

test('a slow webhook does not reorder or lose a check scope outage', async () => {
  const log = [];
  let release;
  const all = { Workspace: true, Groups: [], Clients: [] };
  const chk = { Workspace: false, Groups: [], Clients: ['check:5'] };
  const M = await alerts(
    [
      rule(1, 'CLIENT_OFFLINE', all, 'slow-webhook'),
      rule(2, 'CLIENT_OFFLINE', chk, 'check-offline'),
      rule(3, 'CLIENT_ONLINE', chk, 'check-online'),
    ],
    async (a, ctx) => {
      if (a.Settings.name === 'slow-webhook' && ctx.EntityType === 'monitor' && !release)
        await new Promise((r) => {
          release = r;
        });
      log.push(`${a.Settings.name}:${ctx.EntityType}`);
      return { Success: true };
    }
  );
  await M.HandleMonitoringTargetUpdated(target(true, 1));
  const p = M.HandleMonitoringTargetUpdated(target(false, 2)); // outage; webhook hangs
  await tick();
  const during = log.slice();
  await M.HandleMonitoringTargetUpdated(target(true, 3)); // recovered meanwhile
  release();
  await p;
  await tick();
  await M.HandleMonitoringTargetUpdated(target(true, 4)); // next healthy tick
  assert.deepEqual(
    during.filter((x) => x.startsWith('check-offline')),
    ['check-offline:monitor-check'],
    'the check alert must not wait for the webhook'
  );
});
