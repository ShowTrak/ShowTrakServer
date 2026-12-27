// The SDK API key when a new, empty show is made.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const DIST = path.join(__dirname, '..', 'dist', 'Modules');

test('a new, empty show leaves the SDK API reachable with the key in use', async () => {
  const { loadWithMocks } = require('../test-support/load-with-mocks');
  const KEY = 'k'.repeat(48);
  const rows = new Map([['SDK_API_KEY', KEY]]);
  const quiet = new Proxy({}, { get: () => () => {} });
  const { Manager } = loadWithMocks(path.join(DIST, 'SettingsManager', 'index.js'), {
    '../Logger': { CreateLogger: () => quiet },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../DB': {
      Manager: {
        Ready: async () => {},
        All: async () => [null, [...rows].map(([Key, Value]) => ({ Key, Value }))],
        Run: async (_sql, params) => {
          rows.set(params[0], params[1]);
          return [null, { changes: 1 }];
        },
      },
    },
    './install-settings': {
      CreateInstallSettingsStore: () => ({
        GetAll: async () => [null, []],
        Upsert: async () => [null, true],
        UpsertMany: async () => [null, true],
        AddMissing: async () => [null, true],
      }),
    },
  });
  assert.equal(await Manager.GetValue('SDK_API_KEY'), KEY);
  rows.clear(); // File > New empties the working database, then reloads settings.
  await Manager.Reload();
  assert.equal(await Manager.GetValue('SDK_API_KEY'), KEY);
});
