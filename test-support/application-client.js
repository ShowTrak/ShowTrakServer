// One client of a real ClientManager, for tests of what it reports: its database
// is a new one in a temporary folder.
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { loadWithMocks } = require('./load-with-mocks');

const MODULES = path.join(__dirname, '..', 'dist', 'Modules');
const logger = { CreateLogger: () => new Proxy({}, { get: () => () => {} }) };

/** The client, and how often it was announced as changed. */
async function clientHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-app-'));
  const db = loadWithMocks(path.join(MODULES, 'DB', 'index.js'), {
    '../Logger': logger,
    '../AppData': { Manager: { GetStorageDirectory: () => dir } },
  });
  await db.Manager.Ready();
  let Updates = 0;
  const { Manager } = loadWithMocks(path.join(MODULES, 'ClientManager', 'index.js'), {
    '../Logger': logger,
    '../DB': db,
    '../Broadcast': { Manager: { emit: (Event) => (Updates += Event === 'ClientUpdated') } },
    '../SettingsManager': { Manager: { GetValue: async () => undefined } },
  });
  await Manager.Create('c1');
  const [, client] = await Manager.Get('c1');
  return { client, updates: () => Updates };
}

module.exports = { clientHarness };
