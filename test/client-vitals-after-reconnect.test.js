// Power and temperature from before a client went away.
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
const triggers = (events) =>
  events.filter(([e]) => e === 'ClientHealthEvent').flatMap(([, p]) => p.TriggerTypes);

test('a reconnected machine is not judged on battery from its previous session', async () => {
  const { Manager, client, events } = await load();
  online(client);
  const [err] = await Manager.MarkSystemCheck('c1', { Key: 'power', RequireMains: true });
  assert.equal(err, null);
  const power = (b) => ({
    SampledAt: Date.now(),
    Status: { State: 'ok', Message: null, Platform: 'win32', Backend: null },
    OnBattery: b,
    Battery: { Percent: 80, Charging: !b },
  });
  client.SetPowerStatus(power(true));
  assert.ok(triggers(events).includes('CRITICAL_POWER_ON_BATTERY'));
  client.SetOnline(false);
  events.length = 0;
  client.SetOnline(true);
  // First heartbeat of the new session lands before its power report.
  client.SetVitals({
    CPU: { UsagePercentage: 1 },
    Ram: { UsagePercentage: 1 },
    Uptime: { Seconds: 100000 },
  });
  const got = triggers(events);
  assert.ok(!got.includes('CRITICAL_POWER_ON_BATTERY'), got.join());
});
