// What a client's alert says is wrong with it: the reason in the degraded alert, and
// the alert for a monitored volume that runs low on space. Real ClientManager, real
// AlertsManager, past the time in which the server settles.
const test = require('node:test');
const assert = require('node:assert/strict');

const { boot, settle } = require('../test-support/client-alerts-harness');
const { startClient, service } = require('../test-support/service-fixtures');
const { ALERT_BASELINE_SETTLE_MS } = require('../dist/Modules/Config/constants');
const { DegradedReasons } = require('../dist/Modules/AlertsManager/degraded-reasons');
const { describeContext } = require('../dist/Modules/AlertsManager/evaluation');

const GB = 1024 ** 3;
const MEDIA = '/Volumes/Media';

const volume = (Percent, Overrides = {}) => ({
  MountPoint: MEDIA,
  Name: 'Media',
  FileSystem: 'apfs',
  Kind: 'external',
  TotalBytes: 1000 * GB,
  FreeBytes: Percent * 10 * GB,
  ReadOnly: false,
  Health: 'ok',
  ...Overrides,
});

/** A client whose monitored Media volume must keep 10% free, and what is said of it. */
async function rig(t, rules, { settled = true } = {}) {
  const Boot = Date.now();
  let Now = Boot;
  t.mock.method(Date, 'now', () => Now);
  const H = await boot({ rules });
  H.later = (Ms) => (Now += Ms);
  if (settled) H.later(ALERT_BASELINE_SETTLE_MS + 1000);
  await startClient(H);
  H.disk = async (...Volumes) => {
    await H.Clients.SetStorageVolumes('c1', {
      SampledAt: 1000,
      Status: { State: 'ok', Message: null, Platform: 'darwin', Backend: 'df' },
      Volumes,
    });
    await settle();
    return H.said.splice(0);
  };
  H.monitor = (Options = {}) =>
    H.Clients.MarkStorageVolumeCritical('c1', { MountPoint: MEDIA, ...Options });
  await H.disk(volume(40));
  await H.monitor();
  await settle();
  assert.deepEqual(H.said.splice(0), []);
  return H;
}

test('a degraded client is announced with what is wrong and with what', async (t) => {
  const H = await rig(t, ['CLIENT_DEGRADED']);
  assert.deepEqual(await H.disk(volume(5)), ['c1 degraded (Low Disk Space: Media)']);
  assert.deepEqual(await H.disk(volume(40)), []);
  assert.deepEqual(await H.disk(), ['c1 degraded (Missing Storage Volume: Media)']);
  await H.disk(volume(40));

  // A service says by itself which one it is.
  await H.link.report([service()]);
  await H.mark('Spooler');
  await H.link.change([service({ State: 'failed', ExitCode: 1 })]);
  await settle();
  assert.deepEqual(H.said, ['c1 degraded (Print Spooler has failed (exit code 1))']);
});

test('the reasons name the items of every kind, and stay short', () => {
  const Missing = (Name) => ({ Name, Issues: [{ Kind: 'missing', Message: 'x' }] });
  const Reasons = DegradedReasons({
    DegradedWarnings: [
      'Monitored Application Issue',
      'Application Not Responding',
      'High CPU Usage',
      'Missing USB Device',
      'Display Configuration Changed',
      'Missing Audio Device',
      'Network Address Changed',
    ],
    RunningApplications: {
      Items: [
        { Name: 'QLab', IsCritical: true, IsRunning: false },
        { Name: 'Notes', IsCritical: false, IsRunning: false },
        {
          Name: 'Resolume',
          IsCritical: true,
          IsRunning: true,
          RequireResponding: true,
          Responding: false,
        },
      ],
    },
    USBDeviceList: ['Dongle', 'Dongle', 'Interface', 'Keypad', 'Pedal', 'Webcam'].map(
      (ProductName) => ({ ProductName, Issues: [{ Kind: 'missing', Message: 'x' }] })
    ),
    DisplayList: [
      { Label: null, ScreenNumber: 2, Issues: [{ Kind: 'scale', Message: 'x' }] },
      { Label: 'LED Wall', ScreenNumber: 1, Issues: [] },
    ],
    AudioDevices: { Endpoints: [Missing('Scarlett 18i20')] },
    NetworkStatus: { Interfaces: [{ Name: 'en0', Issues: [{ Kind: 'range', Message: 'x' }] }] },
  });
  assert.deepEqual(Reasons, [
    'Monitored Application Issue: QLab',
    'Application Not Responding: Resolume',
    'High CPU Usage',
    'Missing USB Device: Dongle, Interface, Keypad and 2 more',
    'Display Configuration Changed: Display 2',
    'Missing Audio Device: Scarlett 18i20',
    'Network Address Changed: en0',
  ]);
  const say = (Extra) =>
    describeContext({
      TriggerType: 'CLIENT_DEGRADED',
      EntityType: 'client',
      EntityName: 'FOH',
      ...Extra,
    });
  assert.equal(
    say({ Reasons }),
    'FOH degraded (Monitored Application Issue: QLab; Application Not Responding: Resolume; ' +
      'High CPU Usage; Missing USB Device: Dongle, Interface, Keypad and 2 more; and 3 more)'
  );
  assert.equal(say({ Reasons: [] }), 'FOH is degraded');
  assert.equal(say({}), 'FOH is degraded');
});

test('dummy clients and FreeKiosk terminals give the reason they have', async () => {
  const H = await boot({ rules: ['CLIENT_DEGRADED'] });
  for (const [UUID, Warning] of [
    ['dummy:1', 'Missed Heartbeat'],
    ['fk:1', 'Battery Level 12% is below 20%'],
  ]) {
    const Snapshot = { UUID, Nickname: UUID, Online: true, Degraded: false, DegradedWarnings: [] };
    await H.Alerts.HandleClientUpdated(Snapshot);
    await H.Alerts.HandleClientUpdated({
      ...Snapshot,
      Degraded: true,
      DegradedWarnings: [Warning],
    });
  }
  assert.deepEqual(H.said, [
    'dummy:1 degraded (Missed Heartbeat)',
    'fk:1 degraded (Battery Level 12% is below 20%)',
  ]);
});

test('a monitored volume that runs low raises one alert, with what is left', async (t) => {
  const H = await rig(t, ['DISK_SPACE_LOW']);
  assert.deepEqual(await H.disk(volume(9.4)), [
    'c1 is low on disk space on Media: 9.4% free (minimum 10%)',
  ]);
  assert.deepEqual(await H.disk(volume(8)), [], 'fuller still');
  // Passing the limit by a little, either way, is the same story.
  assert.deepEqual(await H.disk(volume(10.1)), []);
  assert.deepEqual(await H.disk(volume(9.9)), []);
  // A bad sample and an unplugged drive say nothing about the space on it.
  await H.Clients.SetStorageVolumes('c1', {
    SampledAt: 1,
    Status: { State: 'error' },
    Volumes: [],
  });
  assert.deepEqual(await H.disk(), []);
  assert.deepEqual(await H.disk(volume(9)), []);

  assert.deepEqual(await H.disk(volume(40)), []);
  assert.equal((await H.disk(volume(3))).length, 1, 'cleared up, and low again');
});

test('setting a limit is not an alert; a limit in GB is judged too', async (t) => {
  const H = await rig(t, ['DISK_SPACE_LOW']);
  await H.monitor({ MinFreePercent: null, MinFreeGB: 500 });
  await settle();
  assert.equal(H.client.Degraded, true);
  assert.deepEqual(await H.disk(volume(39)), []);
  assert.deepEqual(await H.disk(volume(60)), []);
  assert.deepEqual(await H.disk(volume(49)), [
    'c1 is low on disk space on Media: 490 GB free (minimum 500 GB)',
  ]);
  // Volumes nobody monitors are never judged.
  await H.Clients.RemoveStorageVolumeCritical('c1', MEDIA);
  assert.deepEqual(await H.disk(volume(1)), []);
});

test('a volume that is low when the client connects is raised once it has started up', async (t) => {
  const H = await rig(t, ['DISK_SPACE_LOW']);
  H.client.SetOnline(false);
  H.client.SetOnline(true);
  assert.deepEqual(await H.disk(volume(5)), [], 'still starting up');
  H.warm();
  await settle();
  assert.equal(H.said.splice(0).length, 1);

  // Every connection is judged afresh, as with every other fault.
  H.client.SetOnline(false);
  H.client.SetOnline(true);
  H.warm();
  assert.equal((await H.disk(volume(5))).length, 1);
});

test('low space found while the server settles is announced once, if it lasts', async (t) => {
  const H = await rig(t, ['DISK_SPACE_LOW'], { settled: false });
  const flush = async () => {
    await H.Alerts.FlushSettledBaselineFaults(ALERT_BASELINE_SETTLE_MS, []);
    return H.said.splice(0);
  };
  assert.deepEqual(await H.disk(volume(5)), []);
  assert.deepEqual(await H.disk(volume(40)), []);
  H.later(ALERT_BASELINE_SETTLE_MS + 1);
  assert.deepEqual(await flush(), [], 'over before it was announced');

  const Again = await rig(t, ['DISK_SPACE_LOW'], { settled: false });
  await Again.disk(volume(5));
  Again.later(ALERT_BASELINE_SETTLE_MS + 1);
  await Again.Alerts.FlushSettledBaselineFaults(ALERT_BASELINE_SETTLE_MS, []);
  assert.equal(Again.said.length, 1);
});
