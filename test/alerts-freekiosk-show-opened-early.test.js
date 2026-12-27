// The same, with the show opened while the server still settles.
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
const actions = () =>
  loadWithMocks(dist('AlertActions', 'index.js'), {
    '../Logger': quiet(),
    '../Broadcast': { Manager: { emit: () => {} } },
    '../AudioAssetManager': { Manager: {} },
  }).Manager;
const http = (Port, Timeout = 1000) => ({
  Type: 'http-api',
  Settings: { Protocol: 'http', TargetIP: '127.0.0.1', Port, Route: '/', Timeout },
});
async function alerts(Rules, Execute) {
  const { Manager } = loadWithMocks(dist('AlertsManager', 'index.js'), {
    '../Logger': quiet(),
    '../DB': {
      Manager: {
        All: async () => [
          null,
          Rules.map((R, i) => ({
            RuleID: i + 1,
            Title: 'r',
            TriggerConfig: '{}',
            Enabled: 1,
            Timestamp: 1,
            UpdatedAt: 1,
            ...R,
          })),
        ],
        Run: async () => [null, { changes: 1 }],
        RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
      },
    },
    '../AlertActions': { Manager: Execute ? { GetAll: () => [], Execute } : actions() },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../Utils': require('../dist/Modules/Utils'),
  });
  await Manager.Init();
  return Manager;
}
const rule = (TriggerType, Scope, Port) => ({
  Scope: JSON.stringify(Scope),
  TriggerType,
  Actions: JSON.stringify([http(Port)]),
});
const kiosk = (...Keys) => ({
  UUID: 'fk-1',
  Nickname: 'Kiosk',
  Online: true,
  Degraded: Keys.length > 0,
  Alarms: Keys.map((Key) => ({ Key, Label: Key, Value: 5, Reason: 'low' })),
});

test('kiosk alarm held at start-up, show opened inside the settle time: still announced', async () => {
  const Sent = [];
  const M = await alerts(
    [rule('FREEKIOSK_METRIC_ALARM', { Workspace: true }, 1)],
    async (_a, c) => {
      Sent.push(c.MetricKey);
      return { Success: true };
    }
  );
  await M.HandleFreeKioskTerminalUpdated(kiosk('battery'));
  await M.Reload();
  await M.HandleFreeKioskTerminalUpdated(kiosk('battery'));
  await sleep(5);
  await M.FlushSettledBaselineFaults(1);
  assert.deepEqual(Sent, ['battery']);
});
// TASCAM: what the unit is asked for.
