// Monitoring many clients at once: what the drafts ask for, and what it does to
// real clients (the ClientManager over a real database).
const test = require('node:test');
const assert = require('node:assert/strict');

const { rig, report, windowsMachine, guards } = require('../test-support/bulk-edit-harness');
const {
  ConditionError,
  CycleMonitor,
  ItemRequests,
  ItemsError,
  LostItems,
  ResetCondition,
  SetAbsent,
  SetCondition,
  SummariseCondition,
  SummariseItem,
} = require('../dist-test/UI/js/app/lib/bulk-edit-monitoring');
const { DropDoneEdits } = require('../dist-test/UI/js/app/lib/bulk-edit-plan');
const { SaveBulkJobs } = require('../dist-test/UI/js/app/lib/bulk-edit-save');

async function save(API, Items, Drafts) {
  const Requests = ItemRequests(Items, Drafts);
  const Steps = Requests.map((Request) => ({ Call: 'item', Request }));
  assert.deepEqual(await SaveBulkJobs([{ Name: 'Clients', Steps }], { API }), []);
  return Requests;
}

const pick = (Items, Key) => Items.find((Item) => Item.Key === Key);
const field = (Item, Key) => Item.Fields.find((Field) => Field.Key === Key);
const summary = (Item, Key, Drafts) =>
  SummariseCondition(Item, field(Item, Key), Drafts.get(Item.Key));

async function threeClients() {
  const Rig = await rig();
  for (const n of [1, 2, 3]) await Rig.connect(`c${n}`, windowsMachine(n));
  return Rig;
}

test('things of one name are one item, whatever number each machine gives them', async () => {
  const { items } = await threeClients();
  const Items = await items();
  const Kinds = Items.map((Item) => `${Item.Kind} ${Item.Instances.length}`);
  assert.deepEqual(Kinds.sort(), [
    'apps 3',
    'audio 3',
    'displays 3',
    'network 3',
    'services 3',
    'storage 3',
    'system 3',
    'system 3',
    'system 3',
    'system 3',
    'system 3',
    'usb 3',
  ]);
  const Refs = pick(Items, 'displays:dell u2720q').Instances.map((Instance) => Instance.Ref);
  assert.deepEqual(
    Refs.map((Ref) => Ref.DisplayID),
    ['win:DEL:1', 'win:DEL:2', 'win:DEL:3']
  );
});

test('displays of one model on one machine are monitored together', async () => {
  const { API, connect, items, views } = await rig();
  for (const n of [1, 2]) {
    await connect(`c${n}`, {
      Displays: [
        report.display(`${n}a`),
        report.display(`${n}b`, { ScreenNumber: 2, IsPrimary: false, X: 1920 }),
      ],
    });
  }
  const Items = await items();
  const Display = pick(Items, 'displays:dell u2720q');
  const Drafts = new Map();
  CycleMonitor(Display, Drafts);
  // Counted in clients, not in displays.
  assert.equal(SummariseItem(Display, Drafts.get(Display.Key)).MonitoredOn, 2);
  await save(API, Items, Drafts);
  assert.deepEqual(
    (await views()).map((View) => View.CriticalDisplayIDs.length),
    [2, 2]
  );
});

test('monitoring a display holds each client to its own resolution', async () => {
  const { API, connect, items, views } = await rig();
  await connect('c1', { Displays: [report.display(1)] });
  await connect('c2', { Displays: [report.display(2, { Width: 2560, Height: 1440 })] });
  const Items = await items();
  const Display = pick(Items, 'displays:dell u2720q');
  const Drafts = new Map();
  CycleMonitor(Display, Drafts);
  assert.equal(summary(Display, 'CheckResolution', Drafts).Reading, null, 'they differ');
  await save(API, Items, Drafts);
  const Marks = (await views()).map((View) => View.CriticalDisplays[0]);
  assert.deepEqual(
    Marks.map((Mark) => [Mark.Width, Mark.Height]),
    [
      [1920, 1080],
      [2560, 1440],
    ]
  );
});

test('a limit reaches only the clients monitored on it, and leaves their other limits', async () => {
  const { API, items, views } = await threeClients();
  await API.MarkClientSystemCheck('c1', { Key: 'cpu', MaxPercent: 50, SustainSeconds: 120 });
  await API.MarkClientSystemCheck('c3', { Key: 'cpu' });
  const Items = await items();
  const Cpu = pick(Items, 'system:cpu');
  assert.deepEqual(SummariseItem(Cpu, undefined), {
    State: 'some',
    OnClients: 3,
    MonitoredOn: 2,
    AbsentOn: 0,
  });
  const Drafts = new Map();
  assert.equal(summary(Cpu, 'MaxPercent', Drafts).LimitDiffers, true);
  SetCondition(Cpu, field(Cpu, 'MaxPercent'), Drafts, ['80']);
  assert.deepEqual(summary(Cpu, 'MaxPercent', Drafts).Limit, ['80']);

  const Requests = await save(API, Items, Drafts);
  assert.deepEqual(
    Requests.map(({ UUID, Payload }) => [UUID, Payload]),
    [
      ['c1', { Key: 'cpu', MaxPercent: 80 }],
      ['c3', { Key: 'cpu', MaxPercent: 80 }],
    ]
  );
  assert.deepEqual(
    (await views()).map((View) => View.SystemChecks.Cpu),
    [{ MaxPercent: 80, SustainSeconds: 120 }, null, { MaxPercent: 80, SustainSeconds: 60 }]
  );
  assert.deepEqual(ItemRequests(await items(), Drafts), [], 'saving again asks nothing');
});

test('monitoring what only some monitor adds the rest and leaves the first alone', async () => {
  const { API, items, views } = await threeClients();
  await API.MarkClientSystemCheck('c1', { Key: 'cpu', MaxPercent: 50, SustainSeconds: 120 });
  const Items = await items();
  const Drafts = new Map();
  CycleMonitor(pick(Items, 'system:cpu'), Drafts);
  const Requests = await save(API, Items, Drafts);
  assert.deepEqual(
    Requests.map((Request) => Request.UUID),
    ['c2', 'c3']
  );
  assert.deepEqual(
    (await views()).map((View) => View.SystemChecks.Cpu.MaxPercent),
    [50, 90, 90]
  );
});

test('the Monitor button goes round and ends where it began', async () => {
  const { API, items } = await threeClients();
  const State = (Item, Drafts) => SummariseItem(Item, Drafts.get(Item.Key)).State;
  const Round = (Item) => {
    const Drafts = new Map();
    const Seen = [State(Item, Drafts)];
    do {
      CycleMonitor(Item, Drafts);
      Seen.push(State(Item, Drafts));
    } while (Drafts.size);
    return Seen;
  };
  await API.MarkClientSystemCheck('c1', { Key: 'cpu' });
  for (const UUID of ['c1', 'c2', 'c3']) await API.MarkClientSystemCheck(UUID, { Key: 'ram' });
  const Items = await items();
  assert.deepEqual(Round(pick(Items, 'system:cpu')), ['some', 'on', 'off', 'some']);
  assert.deepEqual(Round(pick(Items, 'system:ram')), ['on', 'off', 'on']);
  assert.deepEqual(Round(pick(Items, 'system:uptime')), ['off', 'on', 'off']);
});

test('everything monitored can be let go again', async () => {
  const { API, items } = await threeClients();
  const All = (Items) => {
    const Drafts = new Map();
    for (const Item of Items) CycleMonitor(Item, Drafts);
    return Drafts;
  };
  const Before = await items();
  await save(API, Before, All(Before));
  const During = await items();
  assert.ok(During.every((Item) => SummariseItem(Item, undefined).State === 'on'));
  const Requests = await save(API, During, All(During));
  assert.ok(Requests.every((Request) => Request.Action === 'remove'));
  assert.ok((await items()).every((Item) => SummariseItem(Item, undefined).State === 'off'));
});

test('an application is added where it runs, and elsewhere only when asked for', async () => {
  const { API, connect, items } = await rig();
  await connect('c1', { Applications: report.apps(['QLab']) });
  await connect('c2', { Applications: report.apps(['OBS']) });
  const Items = await items();
  const QLab = pick(Items, 'apps:qlab');
  const Drafts = new Map();
  CycleMonitor(QLab, Drafts);
  assert.deepEqual(SummariseItem(QLab, Drafts.get(QLab.Key)), {
    State: 'on',
    OnClients: 1,
    MonitoredOn: 1,
    AbsentOn: 1,
  });
  assert.deepEqual(
    ItemRequests(Items, Drafts).map((Request) => Request.UUID),
    ['c1']
  );
  SetAbsent(QLab, Drafts, true);
  await save(API, Items, Drafts);
  const After = pick(await items(), 'apps:qlab');
  assert.ok(After.Instances.every((Instance) => Instance.Monitored));
});

test('unticking a condition frees every client from it, and emptying its limit does too', async () => {
  const { API, items, views } = await threeClients();
  for (const UUID of ['c1', 'c2']) {
    await API.MarkClientStorageVolumeCritical(UUID, { MountPoint: 'D:\\', MinFreeGB: 50 });
  }
  const Items = await items();
  const Drive = pick(Items, 'storage:D:\\');
  const Drafts = new Map();
  SetCondition(Drive, field(Drive, 'RequireWritable'), Drafts, false);
  SetCondition(Drive, field(Drive, 'MinFreeGB'), Drafts, ['']);
  assert.equal(summary(Drive, 'MinFreeGB', Drafts).Checked, false);
  await save(API, Items, Drafts);
  const Marks = (await views()).slice(0, 2).map((View) => View.CriticalStorageVolumes[0]);
  assert.deepEqual(
    Marks.map((Mark) => [Mark.RequireWritable, Mark.MinFreeGB, Mark.RequireHealthy]),
    [
      [false, null, true],
      [false, null, true],
    ]
  );
});

test('a network address is held per client, a range is shared', async () => {
  const { API, items, views } = await threeClients();
  const Items = await items();
  const Ethernet = pick(Items, 'network:ethernet');
  const Drafts = new Map();
  CycleMonitor(Ethernet, Drafts);
  SetCondition(Ethernet, field(Ethernet, 'Range'), Drafts, ['10.20.0.1', '10.20.0.99']);
  await save(API, Items, Drafts);
  const Marks = (await views()).map((View) => View.CriticalNetworkInterfaces[0]);
  assert.deepEqual(
    Marks.map((Mark) => [Mark.Address, Mark.RangeStart, Mark.RangeEnd]),
    [1, 2, 3].map((n) => [`10.20.0.${n}`, '10.20.0.1', '10.20.0.99'])
  );
});

test('what a client cannot be held to is left out for it alone', async () => {
  const { API, connect, items } = await rig();
  await connect('c1', { Audio: report.audio([report.endpoint()]) });
  await connect('c2', {
    Audio: report.audio([report.endpoint({ Muted: null })], { OutputMute: 'none' }),
  });
  const Items = await items();
  const Speakers = pick(Items, 'audio:output:speakers');
  const Drafts = new Map();
  CycleMonitor(Speakers, Drafts);
  const Muted = summary(Speakers, 'RequireUnmuted', Drafts);
  assert.deepEqual([Muted.Supported, Muted.Unsupported, Muted.Checked], [1, 1, true]);
  await save(API, Items, Drafts);
  const After = pick(await items(), Speakers.Key);
  assert.equal(guards(After, 'c1').RequireUnmuted, true);
  assert.equal(guards(After, 'c2').RequireUnmuted, 'unsupported');
});

test('an offline client is offered what it is monitored on, and nothing else', async () => {
  const { Manager, API, items } = await threeClients();
  await API.MarkClientDisplayCritical('c1', { DisplayID: 'win:DEL:1' });
  for (const UUID of ['c1', 'c2']) {
    const [, Client] = await Manager.Get(UUID);
    Client.SetOnline(false);
  }
  const Items = await items();
  const On = (Key) => pick(Items, Key).Instances.map((Instance) => Instance.UUID);
  assert.deepEqual(On('displays:dell u2720q'), ['c1', 'c3']);
  assert.deepEqual(On('services:system:spooler'), ['c3']);
  assert.deepEqual(On('usb:elgato stream deck xl'), ['c3']);
  assert.deepEqual(On('system:cpu'), ['c1', 'c2', 'c3']);
});

test('a limit that cannot be saved says why', async () => {
  const { items } = await threeClients();
  const Items = await items();
  const Drafts = new Map();
  const Try = (Key, Condition, Value) => {
    const Item = pick(Items, Key);
    if (!Drafts.has(Key)) CycleMonitor(Item, Drafts);
    SetCondition(Item, field(Item, Condition), Drafts, Value);
    const Problem = ConditionError(Item, field(Item, Condition), Drafts.get(Key));
    ResetCondition(Item, field(Item, Condition), Drafts);
    return Problem;
  };
  assert.equal(Try('system:cpu', 'MaxPercent', ['80']), null);
  assert.match(Try('system:cpu', 'MaxPercent', ['101']), /^Enter a whole number from 1 to 100$/);
  assert.match(Try('system:cpu', 'MaxPercent', ['7.5']), /whole number/);
  assert.equal(Try('network:ethernet', 'Range', ['10.0.0.1', '10.0.0.9']), null);
  assert.ok(Try('network:ethernet', 'Range', ['10.0.0.9', '10.0.0.1']));
  assert.ok(Try('network:ethernet', 'Range', ['10.0.0.1', '']));
  assert.ok(Try('network:ethernet', 'Gateway', ['router']));

  const Speakers = pick(Items, 'audio:output:speakers');
  CycleMonitor(Speakers, Drafts);
  SetCondition(Speakers, field(Speakers, 'MinVolume'), Drafts, ['60']);
  SetCondition(Speakers, field(Speakers, 'MaxVolume'), Drafts, ['40']);
  assert.match(ItemsError(Items, Drafts).Error, /minimum level cannot be above the maximum/);
});

test('what went away before the save is known by name, and only if it was to be added', async () => {
  const { Manager, API, items } = await threeClients();
  await API.MarkClientDisplayCritical('c2', { DisplayID: 'win:DEL:2' });
  const Before = await items();
  const Drafts = new Map();
  CycleMonitor(pick(Before, 'displays:dell u2720q'), Drafts);
  CycleMonitor(pick(Before, 'system:cpu'), Drafts);
  assert.deepEqual(LostItems(Before, await items(), Drafts), []);
  // c2 was monitored on it already, so nothing was asked of it.
  for (const UUID of ['c1', 'c2']) (await Manager.Get(UUID))[1].SetOnline(false);
  const Lost = LostItems(Before, await items(), Drafts);
  assert.deepEqual(
    Lost.map(({ UUID, Title }) => [UUID, Title]),
    [['c1', 'DELL U2720Q']]
  );
});

test('an item is no edit any more once it is saved everywhere, or gone', async () => {
  const { Manager, API, items } = await threeClients();
  const Before = await items();
  const Drafts = new Map();
  for (const Key of ['displays:dell u2720q', 'system:cpu', 'system:ram']) {
    CycleMonitor(pick(Before, Key), Drafts);
  }
  const drop = async () => {
    const Edits = { Settings: new Map(), Tags: new Map(), Items: Drafts };
    const Targets = { Clients: [], SdkClients: [], Monitors: [], Dummies: [], Kiosks: [] };
    DropDoneEdits({ Targets, Fields: [], Items: await items(), Tags: [], Edits });
    return [...Drafts.keys()];
  };
  for (const UUID of ['c1', 'c2', 'c3']) (await Manager.Get(UUID))[1].SetOnline(false);
  for (const UUID of ['c1', 'c2', 'c3']) await API.MarkClientSystemCheck(UUID, { Key: 'cpu' });
  await API.MarkClientSystemCheck('c1', { Key: 'ram' });
  assert.deepEqual(await drop(), ['system:ram']);
});
