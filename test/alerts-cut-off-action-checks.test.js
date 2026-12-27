// The alert of a check while the webhook of its monitor is cut off.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const quiet = () => {
  const L = new Proxy({}, { get: (_t, k) => (k === 'child' ? () => L : () => {}) });
  return { CreateLogger: () => L };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function listen(t, onSocket) {
  const Open = new Set();
  const S = net.createServer((c) => {
    Open.add(c);
    c.setNoDelay(true);
    c.on('error', () => {});
    onSocket(c);
  });
  await new Promise((r) => S.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const c of Open) c.destroy();
    S.close();
  });
  return S.address().port;
}
const HEAD = 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n';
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
const good = (Seen) => (c) =>
  c.on('data', (d) => {
    Seen.push(String(d).split(' ')[1]);
    c.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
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

test('a cut-off monitor-level webhook must not lose the check-level alert', async (t) => {
  const Bad = await listen(t, (c) => c.once('data', () => c.end(HEAD + 'half')));
  const Seen = [];
  const Good = await listen(t, good(Seen));
  const M = await alerts([
    rule('CLIENT_OFFLINE', { Workspace: false, Groups: [], Clients: ['monitor:1'] }, Bad),
    rule('CLIENT_OFFLINE', { Workspace: false, Groups: [], Clients: ['check:7'] }, Good),
  ]);
  const target = (Online) => ({
    TargetID: 1,
    Nickname: 'm',
    Online,
    LastChecked: 1,
    Checks: [{ CheckID: 7, Method: 'ping', Address: 'a', Online, LastChecked: 1 }],
  });
  await M.HandleMonitoringTargetUpdated(target(true));
  void M.HandleMonitoringTargetUpdated(target(false));
  await sleep(3000);
  assert.equal(Seen.length, 1, 'check-level alert never sent');
});
// TASCAM: what the unit is asked for.
