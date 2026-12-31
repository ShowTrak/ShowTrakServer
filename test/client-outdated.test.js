const test = require('node:test');
const assert = require('node:assert/strict');

// A ShowTrak Client older than this server supports, through the real
// ClientManager and AlertsManager: what is remembered of it, what it shows as,
// and that it is an ordinary client again once it is updated.
const { boot } = require('../test-support/client-alerts-harness');
const { ToPublicClient } = require('../dist/Modules/Server/serializers');

const OLD = '3.28.2';
const NEW = '3.32.0';
const Vitals = {
  CPU: { UsagePercentage: 42 },
  Ram: { UsagePercentage: '40.00' },
  Uptime: { Formatted: '01:00:00', Seconds: 3600 },
};
const usb = [
  { ManufacturerName: 'Vendor', ProductName: 'Dongle', SerialNumber: 'SN-1', Location: '1-1' },
];

async function adopted(h, UUID, Version) {
  await h.Clients.Create(UUID);
  await h.beat(UUID, { Version, Vitals });
  const [, Client] = await h.Clients.Get(UUID);
  return Client;
}

test('an online outdated client is amber, says so, and raises no alert', async () => {
  const h = await boot({ rules: ['CLIENT_DEGRADED', 'CLIENT_ONLINE', 'CLIENT_OFFLINE'] });
  const Client = await adopted(h, 'old-1', OLD);
  assert.equal(Client.Outdated, true);
  assert.equal(h.Clients.IsOutdated('old-1'), true);
  assert.equal(Client.Online, true);
  assert.equal(Client.Initialising, false, 'it is not starting up: nothing will come');
  assert.equal(Client.Degraded, true);
  assert.deepEqual(Client.DegradedWarnings, ['Outdated Client']);
  assert.deepEqual(Client.Vitals, { CPU: {}, Ram: {}, Uptime: {} });
  // The Web UI and the SDK are told as well.
  assert.equal(ToPublicClient(Client).Outdated, true);

  await h.settle();
  assert.ok(!h.fired.includes('CLIENT_DEGRADED:old-1'), h.fired.join());

  Client.SetOnline(false);
  assert.equal(Client.Outdated, true, 'known of an offline client too');
  assert.equal(Client.Degraded, false, 'which is offline like any other');
  assert.deepEqual(Client.DegradedWarnings, []);
});

test('updated, it is an ordinary client again at its first heartbeat', async () => {
  const h = await boot({ rules: [] });
  const Client = await adopted(h, 'old-1', OLD);
  const Seen = [];
  h.bus.on('ClientUpdated', (C) => Seen.push([C.Outdated, C.Degraded]));
  await h.beat('old-1', { Version: NEW, Vitals });
  assert.equal(Client.Outdated, false);
  assert.equal(h.Clients.IsOutdated('old-1'), false);
  assert.equal(Client.Degraded, false);
  assert.deepEqual(Client.DegradedWarnings, []);
  assert.equal(Client.Vitals.CPU.UsagePercentage, 42);
  assert.deepEqual(Seen[0], [false, false], 'and that is announced');
});

test('what was reported before the version was known does not count', async () => {
  const h = await boot({ rules: [] });
  const Client = await adopted(h, 'pc-1', NEW);
  await h.Clients.SetUSBDeviceList('pc-1', usb);
  await h.Clients.MarkUSBDeviceCritical('pc-1', {
    SerialNumber: 'SN-1',
    ManufacturerName: 'Vendor',
    ProductName: 'Dongle',
  });
  assert.equal(Client.HasUSBTelemetry, true);
  // An older version was installed over it.
  await h.beat('pc-1', { Version: OLD, Vitals });
  assert.equal(Client.Outdated, true);
  assert.equal(Client.HasUSBTelemetry, false);
  assert.deepEqual(Client.DegradedWarnings, ['Outdated Client'], 'not that the dongle is missing');
});

test('an SDK app is not outdated, whatever version it reports', async () => {
  const h = await boot({ rules: [] });
  const Client = await adopted(h, 'sdk-1', '3.1.0');
  assert.equal(Client.Outdated, true, 'until it says what it is');
  await h.Clients.SetIntegratedActions('sdk-1', [{ ID: 'go', Label: 'Go' }]);
  assert.equal(Client.Integrated, true);
  assert.equal(Client.Outdated, false);
  assert.deepEqual(Client.DegradedWarnings, []);
});

test('a client is known to be outdated from the start, before it connects', async () => {
  const h = await boot({ rules: [] });
  await adopted(h, 'old-1', OLD);
  await h.Clients.ClearCache();
  const [, Clients] = await h.Clients.GetAll();
  assert.equal(Clients[0].Outdated, true);
  assert.equal(Clients[0].Online, false);
  assert.deepEqual(
    h.Clients.Loaded().map((C) => C.UUID),
    ['old-1']
  );
});
