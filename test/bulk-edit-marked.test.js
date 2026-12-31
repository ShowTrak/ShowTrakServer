// What a bulk edit shows for a thing about to be monitored has to be what the
// server then really guards. Each machine here is marked twice: by the preview,
// and for real through the ClientManager.
const test = require('node:test');
const assert = require('node:assert/strict');

const { rig, report, windowsMachine, guards } = require('../test-support/bulk-edit-harness');
const { ItemRequests } = require('../dist-test/UI/js/app/lib/bulk-edit-monitoring');
const { SaveBulkJobs } = require('../dist-test/UI/js/app/lib/bulk-edit-save');

const MACHINES = {
  'an ordinary Windows machine': windowsMachine(1),
  'a laptop with a scaled screen, muted speakers and a battery': {
    ...windowsMachine(2),
    Displays: [report.display(2, { ScaleFactor: 2, Width: 1512, Height: 982, RefreshRate: 120 })],
    Audio: report.audio([report.endpoint({ Muted: true, IsDefault: false })]),
    Power: report.power({ Percent: 80, State: 'discharging', MinutesRemaining: 120 }),
    Temperatures: report.temperatures(null, 'nominal'),
  },
  'a machine that can tell very little': {
    USB: [report.usb(3, { SerialNumber: null, FirmwareVersion: null, Location: null })],
    Displays: [report.display(3, { RefreshRate: null, Label: '' })],
    Audio: report.audio([report.endpoint({ Muted: null, Channels: null, SampleRate: null })], {
      DefaultDevice: false,
      Channels: false,
      SampleRate: false,
      OutputMute: 'none',
      OutputVolume: 'none',
    }),
    Network: [report.network(3, { gateway: undefined })],
    Storage: report.storage([report.volume({ ReadOnly: true, Health: 'unknown' })]),
    Temperatures: report.temperatures(60, 'fair'),
    Applications: report.apps(['QLab', 'OBS']),
    Services: report.services([report.service('Spooler', { State: 'stopped', Pid: null })]),
  },
};

for (const [Name, Machine] of Object.entries(MACHINES)) {
  test(`pressing Monitor on everything guards what the preview showed: ${Name}`, async () => {
    const { API, connect, items } = await rig();
    await connect('c1', Machine);
    const Before = await items();
    const Shown = Object.fromEntries(Before.map((Item) => [Item.Key, guards(Item, 'c1')]));
    assert.deepEqual(
      [...new Set(Before.map((Item) => Item.Kind))].sort(),
      ['apps', 'audio', 'displays', 'network', 'services', 'storage', 'system', 'usb'],
      'every kind is covered'
    );
    assert.equal(Before.filter((Item) => Item.Kind === 'system').length, 5);
    assert.ok(Before.every((Item) => !Item.Instances[0].Monitored));

    const Drafts = new Map(
      Before.map((Item) => [Item.Key, { Monitor: true, Conditions: new Map() }])
    );
    const Requests = ItemRequests(Before, Drafts);
    assert.equal(Requests.length, Before.length);
    const Failures = await SaveBulkJobs(
      [{ Name: 'c1', Steps: Requests.map((Request) => ({ Call: 'item', Request })) }],
      { API }
    );
    assert.deepEqual(Failures, []);

    const After = await items();
    const Guarded = Object.fromEntries(After.map((Item) => [Item.Key, guards(Item, 'c1')]));
    assert.ok(After.every((Item) => Item.Instances[0].Monitored));
    assert.deepEqual(Guarded, Shown);
  });
}
