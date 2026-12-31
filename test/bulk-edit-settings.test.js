// The settings of a bulk edit: which things are edited, which fields they get,
// what a field shows while they differ, and which changes a save makes of it.
const test = require('node:test');
const assert = require('node:assert/strict');

const Fields = require('../dist-test/UI/js/app/lib/bulk-edit-fields');
const {
  BulkEditTitle,
  ResolveBulkTargets,
} = require('../dist-test/UI/js/app/lib/bulk-edit-selection');
const Settings = require('../dist-test/UI/js/app/lib/bulk-edit-settings');
const {
  BulkEditError,
  DropDoneEdits,
  PlanBulkEdit,
} = require('../dist-test/UI/js/app/lib/bulk-edit-plan');

const EDITOR = { canManageClients: true, canManageMonitoring: true };

const client = (UUID, Extra = {}) => ({
  UUID,
  Hostname: UUID.toUpperCase(),
  Nickname: null,
  GroupID: null,
  OfflineGraceSeconds: null,
  RunOnLaunchScriptID: null,
  RunOnLaunchDelaySeconds: null,
  ...Extra,
});
const check = (CheckID, Extra = {}) => ({
  CheckID,
  Name: '',
  Method: 'ping',
  Address: '10.0.0.1',
  FailureThreshold: null,
  DegradedThresholdMs: null,
  Settings: { Timeout: 2000 },
  ...Extra,
});
const SHOW = {
  Clients: [
    client('a', { GroupID: 1 }),
    client('b', { GroupID: 1, Nickname: 'Playback', RunOnLaunchScriptID: 'start' }),
    client('sdk', { Integrated: true, IntegratedType: 'sdk' }),
  ],
  Monitors: [
    {
      TargetID: 1,
      Nickname: 'Desk',
      GroupID: 2,
      Interval: 10000,
      FailureThreshold: null,
      Checks: [
        check(11),
        check(12, { Method: 'http', Address: 'desk.local', Settings: { Port: 80, Path: '/a' } }),
      ],
    },
    {
      TargetID: 2,
      Nickname: 'Switcher',
      GroupID: null,
      Interval: 5000,
      FailureThreshold: 3,
      Checks: [check(21, { DegradedThresholdMs: 200 })],
    },
  ],
  Dummies: [{ UUID: 'd1', Nickname: 'Rack', GroupID: null, Interval: 30000 }],
  Kiosks: [
    { UUID: 'k1', Nickname: 'Foyer', GroupID: null, Port: 8080, Interval: 30000, TimeoutMs: 5000 },
    { UUID: 'k2', Nickname: 'Bar', GroupID: null, Port: 8081, Interval: 30000, TimeoutMs: 5000 },
  ],
};
const FROM = {
  Groups: [
    { GroupID: 1, Title: 'Stage' },
    { GroupID: 2, Title: 'Booth' },
  ],
  Scripts: [{ ID: 'start', Name: 'Start Show' }],
  InheritedGrace: 0,
  GlobalFailureThreshold: 1,
  Variables: new Map([
    ['a', [{ VariableID: 7, EnvironmentKey: 'HOST', DefaultValue: 'x', Value: '' }]],
    ['b', [{ VariableID: 7, EnvironmentKey: 'HOST', DefaultValue: 'x', Value: 'own' }]],
  ]),
  Methods: [
    {
      ID: 'ping',
      Name: 'Ping (ICMP)',
      UsesAddress: true,
      Settings: [{ Key: 'Timeout', Label: 'Timeout', Type: 'number', Default: 2000 }],
    },
    {
      ID: 'http',
      Name: 'HTTP',
      UsesAddress: true,
      Settings: [
        { Key: 'Port', Label: 'Port', Type: 'number', Min: 1, Max: 65535 },
        { Key: 'Path', Label: 'Path', Type: 'string' },
        {
          Key: 'Body',
          Label: 'Body',
          Type: 'string',
          VisibleWhen: { Key: 'Path', Equals: '/post' },
        },
      ],
    },
  ],
  FreeKiosk: null,
};

const targets = (Selection, Permissions = EDITOR) =>
  ResolveBulkTargets(Selection, SHOW, Permissions);

/** A selection as the window holds it: its fields and an empty draft. */
function open(Selection, CheckType = null) {
  const Targets = targets(Selection);
  const Group = Settings.GroupField(Targets, FROM.Groups);
  const Sections = [
    { Fields: Group ? [Group] : [] },
    ...Settings.ClientSections(Targets, FROM),
    ...Settings.VariableSections(Targets, FROM),
    ...Settings.MonitorSections(Targets, FROM),
    ...Settings.CheckSections(Targets, FROM, CheckType),
    ...Settings.DummySections(Targets),
    ...Settings.KioskSections(Targets, FROM),
  ];
  const List = Sections.flatMap((Section) => Section.Fields);
  const Draft = new Map();
  const Find = (ID) => List.find((Field) => Field.ID === ID);
  const Input = {
    Targets,
    Fields: List,
    Items: [],
    Tags: [],
    Edits: { Settings: Draft, Tags: new Map(), Items: new Map() },
  };
  return {
    Draft,
    Find,
    Input,
    IDs: List.map((Field) => Field.ID),
    set: (ID, Value) => Fields.SetDraftValue(Draft, Find(ID), Value),
    plan: () => PlanBulkEdit(Input),
    error: () => BulkEditError(Input),
  };
}

// --- Which things ---------------------------------------------------------------

test('the title counts what was selected, and there is none for a single thing', () => {
  const Title = (...Selection) => BulkEditTitle(targets(Selection));
  assert.equal(Title('a', 'b', 'monitor:1', 'dummy:d1', 'kiosk:k1'), 'Edit 5 Targets');
  assert.equal(Title('a'), null);
  assert.equal(Title(), null);
  assert.equal(Title('monitor:1'), 'Edit 2 Checks', 'one monitor is opened for its checks');
  assert.equal(Title('monitor:2'), null, 'which needs more than one');
  assert.equal(Title('check:11', 'check:21'), 'Edit 2 Targets');
  assert.equal(Title('monitor:1', 'check:11'), 'Edit 2 Checks', 'its own check counts once');
  assert.equal(Title('a', 'gone', 'check:99'), null, 'what no longer exists does not count');
});

test('an outdated client is left out: it can only be updated', () => {
  const Clients = [client('a'), client('b'), client('old', { Outdated: true })];
  const Of = (...Keys) => ResolveBulkTargets(Keys, { ...SHOW, Clients }, EDITOR);
  assert.equal(BulkEditTitle(Of('a', 'b', 'old')), 'Edit 2 Targets');
  assert.deepEqual(
    Of('a', 'b', 'old').Clients.map((Client) => Client.UUID),
    ['a', 'b']
  );
  assert.equal(BulkEditTitle(Of('a', 'old')), null, 'one editable client is not a bulk edit');
});

test('what this surface may not manage is left out', () => {
  const All = ['a', 'b', 'monitor:1', 'dummy:d1', 'kiosk:k1'];
  const Viewer = targets(All, { canManageClients: false, canManageMonitoring: false });
  assert.equal(BulkEditTitle(Viewer), null);
  const Clients = targets(All, { canManageClients: true, canManageMonitoring: false });
  assert.deepEqual([Clients.Count, Clients.Monitors.length], [2, 0]);
});

test('each kind brings its own fields, and an SDK client no scripts', () => {
  assert.deepEqual(open(['a', 'b']).IDs, [
    'GroupID',
    'Client_OfflineGrace',
    'Client_LaunchScript',
    'Client_LaunchDelay',
    'Var_7',
  ]);
  assert.deepEqual(open(['sdk', 'dummy:d1']).IDs, [
    'GroupID',
    'Client_OfflineGrace',
    'Dummy_Interval',
  ]);
  assert.ok(open(['kiosk:k1', 'kiosk:k2']).IDs.includes('Kiosk_ApiKey'));
});

test("a check type's own settings appear once every check is of that type", () => {
  const Own = (Of) => Of.IDs.filter((ID) => ID.startsWith('CheckSetting_'));
  assert.deepEqual(Own(open(['monitor:1', 'monitor:2'])), []);
  assert.deepEqual(Own(open(['monitor:1', 'monitor:2'], 'http')), [
    'CheckSetting_Port',
    'CheckSetting_Path',
    'CheckSetting_Body',
  ]);
  assert.deepEqual(Own(open(['check:11', 'check:21'])), ['CheckSetting_Timeout']);
});

// --- What a field shows -----------------------------------------------------------

test('a field shows what they share, and says the values where they differ', () => {
  const { Find, Draft } = open(['a', 'b', 'monitor:1', 'dummy:d1', 'kiosk:k1']);
  assert.equal(Fields.CurrentValue(Find('GroupID'), Draft), undefined);
  assert.equal(
    Fields.DescribeValues(Find('GroupID')),
    'Multiple values: Stage (2), No Group (2), Booth (1)'
  );
  assert.equal(Fields.CurrentValue(open(['a', 'b']).Find('GroupID'), new Map()), '1');
});

test('a password among differing values is never spelled out', () => {
  const Secret = {
    ID: 'P',
    Field: { Key: 'P', Label: 'Password', Type: 'string', Sensitive: true },
    Targets: [
      { Key: '1', Name: 'One', Value: 'hunter2' },
      { Key: '2', Name: 'Two', Value: 'swordfish' },
    ],
  };
  assert.equal(Fields.DescribeValues(Secret), 'Multiple values');
});

test('going back to the shared value is no change', () => {
  const { set, Draft, plan } = open(['kiosk:k1', 'kiosk:k2']);
  set('Kiosk_Interval', 60);
  assert.equal(Draft.size, 1);
  set('Kiosk_Interval', 30);
  assert.equal(Draft.size, 0);
  assert.deepEqual(plan(), []);
});

// --- What is saved -----------------------------------------------------------------

test('nothing touched is nothing saved', () => {
  assert.deepEqual(open(['a', 'b', 'monitor:1', 'dummy:d1', 'kiosk:k1']).plan(), []);
});

test('only the targets that do not have the value yet are updated', () => {
  const Of = open(['a', 'b', 'monitor:1', 'monitor:2', 'dummy:d1', 'kiosk:k1']);
  Of.set('GroupID', '1');
  assert.deepEqual(Of.plan(), [
    {
      Name: 'Desk',
      Steps: [{ Call: 'monitor', TargetID: 1, Payload: { GroupID: 1 }, Checks: new Map() }],
    },
    {
      Name: 'Switcher',
      Steps: [{ Call: 'monitor', TargetID: 2, Payload: { GroupID: 1 }, Checks: new Map() }],
    },
    { Name: 'Rack', Steps: [{ Call: 'dummy', UUID: 'd1', Payload: { GroupID: 1 } }] },
    {
      Name: 'Foyer',
      Steps: [{ Call: 'kiosk', UUID: 'k1', Payload: { GroupID: 1 }, Settings: {} }],
    },
  ]);
  Of.set('GroupID', '');
  assert.equal(Of.plan()[0].Steps[0].Payload.GroupID, null, 'No Group is null');
});

test('intervals are typed in seconds and saved in milliseconds', () => {
  const Of = open(['monitor:1', 'monitor:2', 'dummy:d1', 'kiosk:k1', 'kiosk:k2']);
  Of.set('Monitor_Interval', 15);
  Of.set('Dummy_Interval', 45);
  Of.set('Kiosk_Timeout', 2.5);
  const Payloads = Of.plan().map((Job) => Job.Steps[0].Payload);
  assert.deepEqual(Payloads, [
    { Interval: 15000 },
    { Interval: 15000 },
    { Interval: 45000 },
    { TimeoutMs: 2500 },
    { TimeoutMs: 2500 },
  ]);
});

test('a launch script travels with its delay, and leaves with it', () => {
  const Of = open(['a', 'b']);
  const Payloads = () => Of.plan().map((Job) => [Job.Name, Job.Steps[0].Payload]);
  Of.set('Client_LaunchDelay', 20);
  assert.deepEqual(Payloads(), [
    ['Playback', { RunOnLaunchScriptID: 'start', RunOnLaunchDelaySeconds: 20 }],
  ]);
  Of.set('Client_LaunchScript', 'start');
  assert.equal(Payloads().length, 2);
  assert.deepEqual(Payloads()[0][1], { RunOnLaunchScriptID: 'start', RunOnLaunchDelaySeconds: 20 });
  Of.set('Client_LaunchScript', '');
  assert.deepEqual(Payloads(), [
    ['Playback', { RunOnLaunchScriptID: null, RunOnLaunchDelaySeconds: null }],
  ]);
});

test('an empty variable goes back to its default', () => {
  const Of = open(['a', 'b']);
  Of.set('Var_7', '10.0.0.5');
  assert.deepEqual(
    Of.plan().map((Job) => Job.Steps[0].Payload.Variables),
    [{ 7: '10.0.0.5' }, { 7: '10.0.0.5' }]
  );
  Of.set('Var_7', '');
  assert.deepEqual(
    Of.plan().map((Job) => [Job.Name, Job.Steps[0].Payload.Variables]),
    [['Playback', { 7: null }]]
  );
});

test('an API key can be set and is never cleared', () => {
  const Of = open(['kiosk:k1', 'kiosk:k2']);
  Of.set('Kiosk_ApiKey', ' secret ');
  assert.deepEqual(
    Of.plan().map((Job) => Job.Steps[0].Payload),
    [{ ApiKey: 'secret' }, { ApiKey: 'secret' }]
  );
  Of.set('Kiosk_ApiKey', '   ');
  assert.deepEqual(Of.plan(), []);
});

test('checks are changed through their monitor, by check', () => {
  const Of = open(['monitor:1', 'check:21']);
  Of.set('Check_FailureThreshold', '4');
  Of.set('Check_DegradedThreshold', 200);
  const Jobs = Of.plan();
  assert.deepEqual(
    Jobs.map((Job) => Job.Name),
    ['Desk', 'Switcher']
  );
  const [Desk, Switcher] = Jobs.map((Job) => Job.Steps[0]);
  assert.deepEqual(Desk.Payload, {});
  assert.deepEqual([...Desk.Checks.keys()], [11, 12]);
  assert.deepEqual(Desk.Checks.get(11).Values, { FailureThreshold: 4, DegradedThresholdMs: 200 });
  assert.deepEqual(Switcher.Checks.get(21).Values, { FailureThreshold: 4 }, 'it had 200 already');
});

test('a setting that is not on screen is not saved', () => {
  const Of = open(['monitor:1', 'monitor:2'], 'http');
  Of.set('CheckSetting_Path', '/post');
  Of.set('CheckSetting_Body', 'hello');
  const Patch = () => Of.plan()[0].Steps[0].Checks.get(12).Settings;
  assert.deepEqual(Patch(), { Path: '/post', Body: 'hello' });
  Of.set('CheckSetting_Path', '/other');
  assert.deepEqual(Patch(), { Path: '/other' });
});

test('a value out of range stops the save and names the field', () => {
  const Of = open(['monitor:1', 'monitor:2']);
  Of.set('Monitor_Interval', 2);
  assert.equal(Of.error(), 'Check Interval (seconds): Enter a number from 5 to 300');
  Of.set('Monitor_Interval', 5);
  assert.equal(Of.error(), null);
  Of.set('Check_Address', '  ');
  assert.equal(Of.error(), 'IP / Hostname / Domain: This cannot be empty');
});

test('after a save that partly failed, only what is left to do stays an edit', () => {
  const Of = open(['a', 'b', 'monitor:1', 'monitor:2']);
  Of.set('GroupID', '2');
  Of.set('Client_OfflineGrace', '30');
  const Tag = (TagID, Clients) => ({
    TagID,
    Slug: `tag${TagID}`,
    Scope: { Workspace: false, Groups: [], Clients, Tags: [] },
  });
  Of.Input.Tags = [Tag(1, ['a', 'b', 'monitor:1', 'monitor:2']), Tag(2, ['a'])];
  Of.Input.Edits.Tags = new Map([
    [1, true],
    [2, true],
    [3, true],
  ]);
  // What the server answered: every group, and the grace of the first client.
  for (const Target of Of.Find('GroupID').Targets) Target.Value = '2';
  Of.Find('Client_OfflineGrace').Targets[0].Value = '30';
  DropDoneEdits(Of.Input);
  assert.deepEqual([...Of.Draft.keys()], ['Client_OfflineGrace']);
  assert.deepEqual([...Of.Input.Edits.Tags.keys()], [2]);
  assert.equal(Of.plan().length, 2, 'the second client, and the tag');
});
