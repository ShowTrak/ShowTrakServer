// Whether a client is shown online, around its first heartbeat.
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const { boot, settle } = require('../test-support/client-alerts-harness');
test.afterEach(() => mock.timers.reset());

test('a disconnect while the first heartbeat is still saving leaves the client offline', async () => {
  const H = await boot({ rules: ['CLIENT_OFFLINE'] });
  await H.Clients.Create('c1');
  const Beat = H.beat('c1', { Version: '3.32.1' }); // the version changed: it is written first
  await H.Clients.Disconnected('c1'); // grace 0: offline at once
  await Beat;
  await settle();
  const [, C] = await H.Clients.Get('c1');
  assert.equal(C.Online, false, 'no connection, yet shown Online for good');
});

test('the online alert carries the address and version the client came back with', async () => {
  const H = await boot({ rules: ['CLIENT_ONLINE'] });
  await H.Clients.Create('c1');
  await H.beat('c1', { Version: '1' });
  await H.Clients.Disconnected('c1');
  await settle();
  const Seen = [];
  H.bus.on('ClientUpdated', (C) => Seen.push([C.Online, C.IP, C.Version]));
  await H.Clients.Heartbeat(
    'c1',
    { Version: '2', ScriptsFingerprint: 'fp', Vitals: {} },
    '10.0.0.77'
  );
  assert.deepEqual(Seen[0], [true, '10.0.0.77', '2']);
});
