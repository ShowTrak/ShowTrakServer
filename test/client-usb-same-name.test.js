// Monitored USB devices that share a name.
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

test('a serial-less monitored device unplugged is missing though a serialised one shares its name', async () => {
  const { Manager, client } = await load();
  online(client);
  const plain = {
    VendorID: 1,
    ProductID: 2,
    ManufacturerName: 'ENTTEC',
    ProductName: 'DMX USB PRO',
    SerialNumber: null,
    Location: '1-1',
  };
  const serial = { ...plain, SerialNumber: 'EN1234', Location: '1-2' };
  await Manager.SetUSBDeviceList('c1', [plain, serial]);
  const r = await Manager.MarkUSBNameCritical('c1', {
    ManufacturerName: 'ENTTEC',
    ProductName: 'DMX USB PRO',
  });
  assert.equal(r[0], null);
  assert.equal(client.CriticalUSBNames[0].Quantity, 1, 'one serial-less device was guarded');
  await Manager.SetUSBDeviceList('c1', [serial]);
  assert.equal(client.Degraded, true, 'the guarded device is gone');
});
