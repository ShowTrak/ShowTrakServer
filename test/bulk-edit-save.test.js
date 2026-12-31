// Carrying out a bulk edit: several things at once, one step after another
// within a thing, and a failure that keeps nothing else from being saved.
const test = require('node:test');
const assert = require('node:assert/strict');

const { SaveBulkJobs } = require('../dist-test/UI/js/app/lib/bulk-edit-save');
const { PatchChecks } = require('../dist-test/UI/js/app/lib/bulk-edit-plan');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function api(Overrides = {}) {
  const Calls = [];
  const Record =
    (Name, Answer = [null, true]) =>
    async (...Args) => {
      Calls.push([Name, ...Args]);
      await tick();
      return Answer;
    };
  return {
    Calls,
    UpdateClient: Record('UpdateClient'),
    UpdateDummyClient: Record('UpdateDummyClient'),
    UpdateMonitoringTarget: Record('UpdateMonitoringTarget'),
    UpdateFreeKioskTerminal: Record('UpdateFreeKioskTerminal'),
    SetTagScope: Record('SetTagScope'),
    MarkClientSystemCheck: Record('MarkClientSystemCheck'),
    ...Overrides,
  };
}

const context = (API, Extra = {}) => ({
  API,
  Tags: () => [],
  Entities: () => [],
  KioskSettings: () => ({}),
  ...Extra,
});
const dummies = (n) =>
  Array.from({ length: n }, (_, i) => ({
    Name: `Dummy ${i + 1}`,
    Steps: [{ Call: 'dummy', UUID: `d${i + 1}`, Payload: { Interval: 5000 } }],
  }));

test('a few things are saved at a time, and all of them are', async () => {
  let Now = 0;
  let Most = 0;
  const Saved = [];
  const API = api({
    UpdateDummyClient: async (UUID) => {
      Most = Math.max(Most, ++Now);
      await tick();
      Now--;
      Saved.push(UUID);
      return [null, true];
    },
  });
  const Progress = [];
  const Failures = await SaveBulkJobs(
    dummies(20),
    context(API, { OnProgress: (Done, Total) => Progress.push(`${Done}/${Total}`) })
  );
  assert.deepEqual(Failures, []);
  assert.equal(new Set(Saved).size, 20);
  assert.equal(Most, 4);
  assert.deepEqual([Progress[0], Progress.at(-1)], ['0/20', '20/20']);
});

test('what fails is named, and the rest is saved', async () => {
  const Saved = [];
  const API = api({
    UpdateDummyClient: async (UUID) => {
      if (UUID === 'd2') return ['Dummy client not found', null];
      if (UUID === 'd3') throw new Error('The connection was lost');
      Saved.push(UUID);
      return [null, true];
    },
  });
  assert.deepEqual(await SaveBulkJobs(dummies(5), context(API)), [
    { Name: 'Dummy 2', Error: 'Dummy client not found' },
    { Name: 'Dummy 3', Error: 'The connection was lost' },
  ]);
  assert.deepEqual(Saved, ['d1', 'd4', 'd5']);
});

test("a step that fails does not stop the thing's other steps, and says what it was about", async () => {
  const API = api({ MarkClientSystemCheck: async () => ['Nothing to check', null] });
  const Item = { UUID: 'a', Kind: 'system', Title: 'CPU', Action: 'mark', Payload: { Key: 'cpu' } };
  const Failures = await SaveBulkJobs(
    [
      {
        Name: 'PC 1',
        Steps: [
          { Call: 'item', Request: Item },
          { Call: 'client', UUID: 'a', Payload: { GroupID: 1 } },
        ],
      },
    ],
    context(API)
  );
  assert.deepEqual(Failures, [{ Name: 'PC 1', Error: 'CPU: Nothing to check' }]);
  assert.deepEqual(API.Calls, [['UpdateClient', 'a', { GroupID: 1 }]]);
});

test("a check's change is put into the checks as they are at that moment", async () => {
  const Check = (CheckID, Extra) => ({
    CheckID,
    Name: `Check ${CheckID}`,
    Method: 'http',
    Address: 'a.local',
    FailureThreshold: null,
    DegradedThresholdMs: null,
    Settings: { Port: 80, Path: '/' },
    ...Extra,
  });
  // Check 3 was added, and check 1's path changed, after the window was opened.
  const Live = [Check(1, { Settings: { Port: 80, Path: '/new' } }), Check(2), Check(3)];
  const API = api({ GetMonitoringTarget: async () => ({ TargetID: 5, Checks: Live }) });
  const Step = {
    Call: 'monitor',
    TargetID: 5,
    Payload: { Interval: 15000 },
    Checks: new Map([
      [1, { Method: 'http', Values: { FailureThreshold: 4 }, Settings: { Port: 443 } }],
    ]),
  };
  assert.deepEqual(await SaveBulkJobs([{ Name: 'Desk', Steps: [Step] }], context(API)), []);
  const [[, TargetID, Payload]] = API.Calls;
  assert.equal(TargetID, 5);
  assert.equal(Payload.Interval, 15000);
  assert.deepEqual(
    Payload.Checks.map((Saved) => [Saved.CheckID, Saved.FailureThreshold, Saved.Settings]),
    [
      [1, 4, { Port: 443, Path: '/new' }],
      [2, null, { Port: 80, Path: '/' }],
      [3, null, { Port: 80, Path: '/' }],
    ]
  );
});

test('a check that changed its type keeps its settings, and one that is gone stays gone', () => {
  const Live = [
    { CheckID: 1, Name: '', Method: 'ping', Address: 'a.local', Settings: { Timeout: 2000 } },
  ];
  const Patch = { Method: 'http', Values: {}, Settings: { Port: 443 } };
  assert.equal(PatchChecks(Live, new Map([[1, Patch]])), null, 'nothing is left to change');
  assert.equal(PatchChecks(Live, new Map([[2, Patch]])), null);
});

test('a monitor that was deleted meanwhile is reported, not recreated', async () => {
  const API = api({ GetMonitoringTarget: async () => null });
  const Checks = new Map([[1, { Method: 'ping', Values: { Address: 'b' }, Settings: {} }]]);
  const Step = { Call: 'monitor', TargetID: 5, Payload: {}, Checks };
  assert.deepEqual(await SaveBulkJobs([{ Name: 'Desk', Steps: [Step] }], context(API)), [
    { Name: 'Desk', Error: 'This monitor no longer exists' },
  ]);
  assert.deepEqual(API.Calls, []);
});

test("a terminal's settings go along whole, with the change on top", async () => {
  const API = api();
  const Step = {
    Call: 'kiosk',
    UUID: 'k1',
    Payload: { Port: 81 },
    Settings: { G_Battery_On: true },
  };
  await SaveBulkJobs(
    [{ Name: 'Foyer', Steps: [Step] }],
    context(API, { KioskSettings: () => ({ DisplayMode: 'webview', G_Battery_On: false }) })
  );
  assert.deepEqual(API.Calls, [
    [
      'UpdateFreeKioskTerminal',
      'k1',
      { Port: 81, Settings: { DisplayMode: 'webview', G_Battery_On: true } },
    ],
  ]);
});

test('a tag is changed from its scope at that moment, and only if that changes it', async () => {
  const API = api();
  const Tag = { TagID: 1, Slug: 'video', Scope: { Clients: ['b'], Groups: [], Tags: [] } };
  const Job = (On) => [{ Name: 'VIDEO', Steps: [{ Call: 'tag', TagID: 1, On }] }];
  const Context = context(API, {
    Tags: () => [Tag],
    Entities: () => [
      { ScopedID: 'a', GroupID: null },
      { ScopedID: 'b', GroupID: null },
    ],
  });
  await SaveBulkJobs(Job(true), Context);
  assert.deepEqual(API.Calls[0].slice(0, 2), ['SetTagScope', 1]);
  assert.deepEqual(API.Calls[0][2].Clients, ['b', 'a']);
  Tag.Scope.Clients = ['a', 'b'];
  await SaveBulkJobs(Job(true), Context);
  assert.equal(API.Calls.length, 1);
});
