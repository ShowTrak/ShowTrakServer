// Terminal alarms when a show is opened.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const quiet = () => {
  const L = new Proxy({}, { get: (_t, k) => (k === 'child' ? () => L : () => {}) });
  return { CreateLogger: () => L };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rule = {
  RuleID: 1,
  Title: 'r',
  Scope: JSON.stringify({ Workspace: true, Groups: [], Clients: [] }),
  TriggerType: 'FREEKIOSK_METRIC_ALARM',
  TriggerConfig: '{}',
  Actions: JSON.stringify([{ Type: 'http-api', Settings: {} }]),
  Enabled: 1,
  Timestamp: 1,
  UpdatedAt: 1,
};
async function alerts(Execute) {
  const { Manager } = loadWithMocks(dist('AlertsManager', 'index.js'), {
    '../Logger': quiet(),
    '../DB': {
      Manager: {
        All: async () => [null, [rule]],
        Run: async () => [null, { changes: 1 }],
        RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
      },
    },
    '../AlertActions': { Manager: { GetAll: () => [], Execute } },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../Utils': require('../dist/Modules/Utils'),
  });
  await Manager.Init();
  return Manager;
}
const kiosk = (...Keys) => ({
  UUID: 'fk-1',
  Nickname: 'Kiosk',
  Online: true,
  Degraded: Keys.length > 0,
  Alarms: Keys.map((Key) => ({ Key, Label: Key, Value: 5, Reason: 'low' })),
});

test('a terminal alarm still standing after a show is opened is announced', async () => {
  const Sent = [];
  const M = await alerts(async (_a, c) => {
    Sent.push(c.MetricKey);
    return { Success: true };
  });
  await M.HandleFreeKioskTerminalUpdated(kiosk());
  await M.HandleFreeKioskTerminalUpdated(kiosk('battery'));
  assert.equal(Sent.length, 1);
  await M.Reload(); // another show, or the same one again
  await M.HandleFreeKioskTerminalUpdated(kiosk('battery'));
  await sleep(5);
  await M.FlushSettledBaselineFaults(1);
  assert.equal(Sent.length, 2, 'standing alarm never announced after the reload');
});
