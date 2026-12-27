// A display that is recognised by what it reports, when that changes.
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

test('a mode change of an attribute-identified display is not a disconnect', async () => {
  const { Manager, client, events } = await load();
  online(client);
  const d = (w, h) => ({
    SessionID: '1',
    ScreenNumber: 1,
    DisplayID: `attr:V1:P2:${w}x${h}@1:e0`,
    IdentitySource: 'attributes',
    Label: 'Proj',
    Width: w,
    Height: h,
    ScaleFactor: 1,
    RefreshRate: 60,
    Rotation: 0,
    Primary: true,
    Bounds: { x: 0, y: 0, width: w, height: h },
  });
  await Manager.SetDisplayList('c1', [d(1920, 1080)]);
  await Manager.MarkDisplayCritical('c1', { DisplayID: 'attr:V1:P2:1920x1080@1:e0' });
  events.length = 0;
  await Manager.SetDisplayList('c1', [d(1280, 720)]);
  assert.equal(client.MissingCriticalDisplays.length, 0, 'the tile knows it is the same display');
  assert.ok(!triggers(events).includes('CRITICAL_DISPLAY_DISCONNECTED'), triggers(events).join());
});
