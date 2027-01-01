// A REAL ClientManager (real SQLite) and a REAL AlertsManager on
// one real event bus, wired the way broadcast-bridge(-clients) wires them.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { loadWithMocks } = require('./load-with-mocks');

const noop = () => {};
const quiet = new Proxy({}, { get: () => noop });
const loggerStub = { CreateLogger: () => quiet };
const D = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const settle = async (n = 12) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

async function boot({ rules, settings = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-'));
  const db = loadWithMocks(D('DB', 'index.js'), {
    '../Logger': loggerStub,
    '../AppData': { Manager: { GetStorageDirectory: () => dir } },
  });
  await db.Manager.Ready();
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const { Manager: Clients } = loadWithMocks(D('ClientManager', 'index.js'), {
    '../Logger': loggerStub,
    '../DB': db,
    '../Broadcast': { Manager: bus },
    '../SettingsManager': { Manager: { GetValue: async (k) => settings[k] } },
  });
  const fired = [];
  const said = [];
  const Rules = rules.map((T, i) => ({
    RuleID: i + 1,
    Title: T,
    Scope: JSON.stringify({ Workspace: true, Groups: [], Clients: [] }),
    TriggerType: JSON.stringify([T]),
    TriggerConfig: '{}',
    Actions: JSON.stringify([{ Type: 'http-api', Settings: {} }]),
    Enabled: 1,
    Timestamp: 1,
    UpdatedAt: 1,
  }));
  const { Manager: Alerts } = loadWithMocks(D('AlertsManager', 'index.js'), {
    '../Logger': loggerStub,
    '../DB': {
      Manager: {
        All: async () => [null, Rules],
        Run: async () => [null, { changes: 1 }],
        RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
      },
    },
    '../AlertActions': {
      Manager: {
        GetAll: () => [],
        Execute: async (_a, c) => {
          fired.push(`${c.TriggerType}:${c.UUID}`);
          said.push(c.Description);
          return { Success: true };
        },
      },
    },
    '../Broadcast': { Manager: { emit: noop } },
    '../Utils': require('../dist/Modules/Utils'),
  });
  await Alerts.Init();
  bus.on('ClientUpdated', (C) => Alerts.HandleClientUpdated(C));
  bus.on('ClientHealthEvent', (C, E) => Alerts.HandleClientHealthEvent(C, E));
  bus.on('ClientListLoaded', (List) => {
    if (Alerts.ForgetClient) for (const U of List || []) Alerts.ForgetClient(U);
  });
  bus.on('ClientDeleted', (UUID) => Alerts.ForgetClient && Alerts.ForgetClient(UUID));
  await Clients.GetAll(); // the server loads its list before it lets a client in
  const beat = (UUID, extra = {}) =>
    Clients.Heartbeat(
      UUID,
      { Version: '1', ScriptsFingerprint: 'fp', Vitals: {}, ...extra },
      '10.0.0.5'
    );
  return { Clients, Alerts, bus, fired, said, beat, settle, db: db.Manager };
}
module.exports = { boot, settle };
