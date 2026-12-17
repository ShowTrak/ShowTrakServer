// ClientManager against a real SQLite database: incremental telemetry, the
// network interface, display and application deltas a client sends between
// full lists.
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadClientManager } = require('../test-support/client-manager-harness');

// --- Incremental telemetry -------------------------------------------------
// A delta amends state that the corresponding full list replaces outright. The
// full list stays the authority, so the property that matters most here is that
// applying a delta leaves the client in exactly the state the equivalent full
// list would have produced; otherwise the next resync would report a spurious
// change and the two paths would fight each other forever.

test('a network interface delta adds, changes and removes interfaces', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('dev-1');

  const wifi = {
    name: 'en0',
    addresses: [{ family: 'IPv4', address: '10.0.0.5', mac: 'aa:bb', internal: false }],
  };
  const vpn = { name: 'utun0', addresses: [] };
  await Manager.SetNetworkInterfaces('dev-1', [wifi]);

  await Manager.ApplyNetworkInterfaceDelta('dev-1', { Added: [vpn], Removed: [], Changed: [] });
  let [, client] = await Manager.Get('dev-1');
  assert.deepEqual(client.NetworkInterfaces.map((i) => i.name).sort(), ['en0', 'utun0']);

  const moved = {
    name: 'en0',
    addresses: [{ family: 'IPv4', address: '10.0.0.99', mac: 'aa:bb', internal: false }],
  };
  await Manager.ApplyNetworkInterfaceDelta('dev-1', { Added: [], Removed: [], Changed: [moved] });
  [, client] = await Manager.Get('dev-1');
  assert.equal(
    client.NetworkInterfaces.find((i) => i.name === 'en0').addresses[0].address,
    '10.0.0.99'
  );

  await Manager.ApplyNetworkInterfaceDelta('dev-1', { Added: [], Removed: ['utun0'], Changed: [] });
  [, client] = await Manager.Get('dev-1');
  assert.deepEqual(
    client.NetworkInterfaces.map((i) => i.name),
    ['en0']
  );
});

test('a network delta and the equivalent full list leave identical state', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('dev-1');
  await Manager.Create('dev-2');

  const wifi = {
    name: 'en0',
    addresses: [{ family: 'IPv4', address: '10.0.0.5', mac: 'aa:bb', internal: false }],
  };
  const vpn = { name: 'utun0', addresses: [] };

  await Manager.SetNetworkInterfaces('dev-1', [wifi]);
  await Manager.ApplyNetworkInterfaceDelta('dev-1', { Added: [vpn], Removed: [], Changed: [] });
  await Manager.SetNetworkInterfaces('dev-2', [wifi, vpn]);

  const [, viaDelta] = await Manager.Get('dev-1');
  const [, viaFullList] = await Manager.Get('dev-2');
  // Both paths normalise through the same helper precisely so this holds; if it
  // ever stopped holding, every resync would look like a change.
  assert.deepEqual(viaDelta.NetworkInterfaces, viaFullList.NetworkInterfaces);
});

test('a display delta merges by DisplayID', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('dev-1');

  await Manager.SetDisplayList('dev-1', [{ DisplayID: 'edid:A', Width: 1920 }]);
  await Manager.ApplyDisplayDelta('dev-1', {
    Added: [{ DisplayID: 'edid:B', Width: 2560 }],
    Removed: [],
    Changed: [],
  });
  let [, client] = await Manager.Get('dev-1');
  assert.deepEqual(client.ConnectedDisplayList.map((d) => d.DisplayID).sort(), [
    'edid:A',
    'edid:B',
  ]);

  await Manager.ApplyDisplayDelta('dev-1', { Added: [], Removed: ['edid:A'], Changed: [] });
  [, client] = await Manager.Get('dev-1');
  assert.deepEqual(
    client.ConnectedDisplayList.map((d) => d.DisplayID),
    ['edid:B']
  );
});

test('an application delta raises the same start and stop events as a full snapshot', async () => {
  const { Manager, events } = await loadClientManager();
  await Manager.Create('dev-1');

  await Manager.SetRunningApplications('dev-1', {
    SampledAt: 1,
    TotalCount: 2,
    Truncated: false,
    Items: [
      { Name: 'Safari', Count: 1 },
      { Name: 'Code', Count: 1 },
    ],
    Status: { State: 'ok', Message: null, Platform: 'darwin' },
  });
  const before = events.filter((e) => e === 'ApplicationStarted').length;

  await Manager.ApplyApplicationDelta('dev-1', {
    Started: [{ Name: 'QLab', Count: 1 }],
    Stopped: ['code'],
    Changed: [],
    SampledAt: 2,
    TotalCount: 2,
    Truncated: false,
    Status: { State: 'ok', Message: null, Platform: 'darwin' },
  });

  // These are the events the alert rules hang off, so a delta has to raise them
  // just as the snapshot diff does.
  assert.equal(events.filter((e) => e === 'ApplicationStarted').length, before + 1);
  assert.ok(events.includes('ApplicationStopped'));

  const [, client] = await Manager.Get('dev-1');
  assert.deepEqual(client.ObservedRunningApplications.Items.map((i) => i.Name).sort(), [
    'QLab',
    'Safari',
  ]);
  // Stopped is matched case-insensitively: the client sends the lower-cased key.
  assert.equal(
    client.ObservedRunningApplications.Items.some((i) => i.Name === 'Code'),
    false
  );
});

test('a full snapshot after an applied delta reports no further changes', async () => {
  const { Manager, events } = await loadClientManager();
  await Manager.Create('dev-1');

  const status = { State: 'ok', Message: null, Platform: 'darwin' };
  await Manager.SetRunningApplications('dev-1', {
    SampledAt: 1,
    TotalCount: 1,
    Truncated: false,
    Items: [{ Name: 'Safari', Count: 1 }],
    Status: status,
  });
  await Manager.ApplyApplicationDelta('dev-1', {
    Started: [{ Name: 'QLab', Count: 1 }],
    Stopped: [],
    Changed: [],
    SampledAt: 2,
    TotalCount: 2,
    Truncated: false,
    Status: status,
  });
  const afterDelta = events.filter((e) => e === 'ApplicationStarted').length;

  // The 60s resync carries the same state the delta already produced. If the
  // delta path stored a different signature or ordering, this would re-fire
  // every alert once a minute forever.
  await Manager.SetRunningApplications('dev-1', {
    SampledAt: 3,
    TotalCount: 2,
    Truncated: false,
    Items: [
      { Name: 'QLab', Count: 1 },
      { Name: 'Safari', Count: 1 },
    ],
    Status: status,
  });
  assert.equal(events.filter((e) => e === 'ApplicationStarted').length, afterDelta);
});

test('an application count change is applied without raising a start', async () => {
  const { Manager, events } = await loadClientManager();
  await Manager.Create('dev-1');

  const status = { State: 'ok', Message: null, Platform: 'darwin' };
  await Manager.SetRunningApplications('dev-1', {
    SampledAt: 1,
    TotalCount: 1,
    Truncated: false,
    Items: [{ Name: 'Safari', Count: 1 }],
    Status: status,
  });
  const before = events.filter((e) => e === 'ApplicationStarted').length;

  await Manager.ApplyApplicationDelta('dev-1', {
    Started: [],
    Stopped: [],
    Changed: [{ Name: 'Safari', Count: 3 }],
    SampledAt: 2,
    TotalCount: 1,
    Truncated: false,
    Status: status,
  });

  const [, client] = await Manager.Get('dev-1');
  assert.equal(client.ObservedRunningApplications.Items[0].Count, 3);
  assert.equal(
    events.filter((e) => e === 'ApplicationStarted').length,
    before,
    'a second window of an already-running app is not a start'
  );
});
