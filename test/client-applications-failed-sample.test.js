// A reading of the running applications that failed.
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

test('an older client carrying on with deltas after a failed sample keeps its applications', async () => {
  const { Manager, client, events } = await load();
  online(client);
  const st = (State) => ({ State, Message: null, Platform: 'win32' });
  await Manager.SetRunningApplications('c1', {
    SampledAt: 1,
    TotalCount: 2,
    Truncated: false,
    Items: [
      { Name: 'QLab', Count: 1 },
      { Name: 'Safari', Count: 1 },
    ],
    Status: st('ok'),
  });
  await Manager.MarkApplicationCritical('c1', { Name: 'QLab' });
  for (const at of [2, 3])
    await Manager.SetRunningApplications('c1', {
      SampledAt: at,
      TotalCount: 0,
      Truncated: false,
      Items: [],
      Status: st('error'),
    });
  events.length = 0;
  await Manager.ApplyApplicationDelta('c1', {
    Started: [],
    Stopped: ['Safari'],
    Changed: [],
    SampledAt: 4,
    TotalCount: 1,
    Truncated: false,
    Status: st('ok'),
  });
  assert.deepEqual(
    client.ObservedRunningApplications.Items.map((i) => i.Name),
    ['QLab']
  );
  assert.equal(client.Degraded, false);
  // QLab really quitting after that is still caught.
  await Manager.ApplyApplicationDelta('c1', {
    Started: [],
    Stopped: ['QLab'],
    Changed: [],
    SampledAt: 5,
    TotalCount: 0,
    Truncated: false,
    Status: st('ok'),
  });
  assert.equal(client.Degraded, true);
});

for (const [how, next] of [
  [
    'full list',
    (M, st) =>
      M.SetRunningApplications('c1', {
        SampledAt: 4,
        TotalCount: 1,
        Truncated: false,
        Items: [{ Name: 'Safari', Count: 1 }],
        Status: st('ok'),
      }),
  ],
  [
    'delta',
    (M, st) =>
      M.ApplyApplicationDelta('c1', {
        Started: [],
        Stopped: ['QLab'],
        Changed: [],
        SampledAt: 4,
        TotalCount: 1,
        Truncated: false,
        Status: st('ok'),
      }),
  ],
]) {
  test(`an application that stops while one sample fails is still announced as stopped (${how})`, async () => {
    const { Manager, client, stopped } = await load();
    online(client);
    const st = (State) => ({ State, Message: null, Platform: 'win32' });
    await Manager.SetRunningApplications('c1', {
      SampledAt: 1,
      TotalCount: 2,
      Truncated: false,
      Items: [
        { Name: 'QLab', Count: 1 },
        { Name: 'Safari', Count: 1 },
      ],
      Status: st('ok'),
    });
    await Manager.MarkApplicationCritical('c1', { Name: 'QLab' });
    await Manager.SetRunningApplications('c1', {
      SampledAt: 2,
      TotalCount: 0,
      Truncated: false,
      Items: [],
      Status: st('error'),
    });
    await next(Manager, st);
    assert.equal(client.Degraded, true);
    assert.deepEqual(stopped, ['QLab']);
  });
}
