// A client that is back and has not reported its applications.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { CLIENT_STARTUP_GRACE_MS } = require('../dist/Modules/Config/constants');
const DIST = path.join(__dirname, '..', 'dist');
const logger = { CreateLogger: () => new Proxy({}, { get: () => () => {} }) };
async function load() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-mon-'));
  const db = loadWithMocks(path.join(DIST, 'Modules', 'DB', 'index.js'), {
    '../Logger': logger,
    '../AppData': { Manager: { GetStorageDirectory: () => dir } },
  });
  await db.Manager.Ready();
  const events = [];
  const audioChanges = [];
  const stopped = [];
  const { Manager } = loadWithMocks(path.join(DIST, 'Modules', 'ClientManager', 'index.js'), {
    '../Logger': logger,
    '../DB': db,
    '../Broadcast': {
      Manager: {
        emit: (e, c, p) => {
          if (e === 'AudioDeviceChanged') audioChanges.push(p);
          if (e === 'ApplicationStopped') stopped.push(p.Name);
          if (e !== 'ClientUpdated') events.push([e, p]);
        },
      },
    },
    '../SettingsManager': { Manager: { GetValue: async () => undefined } },
  });
  await Manager.Create('c1');
  const [, client] = await Manager.Get('c1');
  return { Manager, client, events, audioChanges, stopped };
}
function online(client) {
  client.SetOnline(true);
  client.OnlineSince = Date.now() - CLIENT_STARTUP_GRACE_MS - 1;
  client._refreshClientHealthState();
}

test('a reconnected machine is not judged on applications it has not reported', async () => {
  const { Manager, client } = await load();
  online(client);
  client.SetRunningApplications({
    SampledAt: 1,
    TotalCount: 1,
    Truncated: false,
    Items: [{ Name: 'Finder', Count: 1 }],
    Status: { State: 'ok', Platform: 'darwin' },
  });
  const r = await Manager.MarkApplicationCritical('c1', { Name: 'QLab' });
  assert.equal(r[0], null);
  assert.equal(client.Degraded, true);
  client.SetOnline(false);
  online(client); // new session, past the start-up window, nothing reported yet
  assert.deepEqual(client.DegradedWarnings, []);
});
