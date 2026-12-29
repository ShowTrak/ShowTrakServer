const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { CurrentAuditSource, RunWithAuditSource } = require('../dist/Modules/AuditLog/source');
const { Manager: IPCValidation } = require('../dist/Modules/IPCValidation');

// Starting, stopping, force stopping and restarting an application on a client:
// the server half (Modules/Server/application-control.ts). Every refusal the
// server can work out is made before anything is sent, what takes administrator
// rights only goes to a connection proven to be the client's, and each request
// leaves one line in the audit log. And who may ask.

const CAN = { Available: true, Reason: null, Mode: 'helper' };

function client(Overrides = {}, Applications = {}) {
  return {
    UUID: 'c1',
    Nickname: 'FOH',
    Hostname: 'foh-pc',
    Online: true,
    Integrated: false,
    Elevation: null,
    RunningApplications: {
      Capabilities: { Responding: true, Foreground: true, Control: true },
      Status: { State: 'ok', Message: null, Platform: 'win32' },
      ...Applications,
    },
    ...Overrides,
  };
}
const app = (Overrides = {}) => ({ Name: 'QLab', Count: 1, IsRunning: true, ...Overrides });
const WORKED = (reply) => reply(null, [{ Success: true, Error: null }]);

/** Send one request; says what it resolved to, what was sent and what was recorded. */
async function control(Action, { Client = client(), App = app(), Answer = WORKED } = {}) {
  const Sent = [];
  const Audit = [];
  const { SendApplicationControl } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'application-control.js'),
    {
      '../AuditLog/edits': {
        RecordAction: (Entry) =>
          Audit.push({
            Text: Entry.Summary.map((Segment) => Segment.T).join(''),
            Source: CurrentAuditSource(),
            ...Entry,
          }),
      },
      '../Shared/audit-names': { AuditStep: async (Fn) => Fn() },
    }
  );
  const Deps = {
    io: {
      to: (room) => ({
        timeout: (ms) => ({
          emit: (event, request, callback) => {
            Sent.push({ room, ms, event, request });
            Answer(callback);
          },
        }),
      }),
    },
    GetClient: async () => (Client ? [null, Client] : ['Client Not Found', null]),
    GetApplication: () => App,
    ProvenRoom: (UUID) => `proven/${UUID}`,
  };
  const Result = await RunWithAuditSource('Web UI (10.0.0.7)', () =>
    SendApplicationControl(Deps, 'c1', { Name: 'qlab', Action })
  );
  return { Result, Sent, Audit };
}

test('a request goes out with the name as the client spells it, and is recorded once', async () => {
  const { Result, Sent, Audit } = await control('force-stop');
  assert.deepEqual(Result, [null, { Success: true, Error: null }]);
  assert.deepEqual(Sent, [
    {
      room: 'c1',
      ms: 35000,
      event: 'ControlApplication',
      request: { Name: 'QLab', Action: 'force-stop' },
    },
  ]);
  assert.equal(Audit.length, 1);
  assert.equal(Audit[0].Text, 'Force stopped QLab on FOH');
  assert.deepEqual([Audit[0].Severity, Audit[0].Source], ['info', 'Web UI (10.0.0.7)']);
});

test('one that is still open is an answer, not an error, and is recorded as a failure', async () => {
  const Reply = { Success: false, Error: 'It did not close', StillRunning: true, Extra: 1 };
  const { Result, Audit } = await control('stop', { Answer: (reply) => reply(null, [Reply]) });
  assert.deepEqual(Result, [
    null,
    { Success: false, Error: 'It did not close', StillRunning: true },
  ]);
  assert.equal(Audit[0].Text, 'Tried to stop QLab on FOH');
  assert.deepEqual([Audit[0].Severity, Audit[0].Details], ['error', ['It did not close']]);
});

test('no answer in time is a failure of a request that was sent', async () => {
  const { Result, Audit } = await control('stop', {
    Answer: (reply) => reply(new Error('timeout'), []),
  });
  assert.equal(Result[0], null);
  assert.equal(Result[1].Success, false);
  assert.match(Result[1].Error, /did not answer in time/);
  assert.equal(Audit.length, 1);
});

test('what the server can refuse by itself is never sent', async () => {
  const Without = (Capabilities) => client({}, { Capabilities });
  const Admin = app({ Administrator: true });
  const Cases = [
    ['stop', { Client: client({ Online: false }) }, /not online/],
    ['stop', { Client: client({ Integrated: true }) }, /SDK clients/],
    ['stop', { Client: Without(null) }, /not reported its applications/],
    ['stop', { Client: Without({ Responding: true, Foreground: true }) }, /Update ShowTrak Client/],
    ['start', { Client: client({}, { Status: { State: 'error' } }) }, /at the moment/],
    ['stop', { App: null }, /not on this client/],
    ['start', {}, /already running/],
    ['stop', { App: app({ IsRunning: false }) }, /not running/],
    ['force-stop', { App: app({ IsRunning: false }) }, /not running/],
    ['restart', { App: app({ IsRunning: false }) }, /not running/],
    [
      'stop',
      { App: Admin, Client: client({ Elevation: { Available: false, Reason: 'not-installed' } }) },
      /administrator helper is not installed/,
    ],
    [
      'stop',
      { App: Admin, Client: client({ Elevation: { Available: false, Reason: 'unencrypted' } }) },
      /^Controlling this application needs an encrypted connection/,
    ],
  ];
  for (const [Action, Options, Pattern] of Cases) {
    const { Result, Sent, Audit } = await control(Action, Options);
    assert.match(Result[0], Pattern);
    assert.equal(Sent.length, 0, Result[0]);
    assert.equal(Audit.length, 1, 'what was refused was still asked for');
  }
  const Gone = await control('stop', { Client: null });
  assert.deepEqual([Gone.Result[0], Gone.Audit.length], ['Client Not Found', 0]);
});

test('one that takes administrator rights goes to the proven connections only', async () => {
  const { Result, Sent } = await control('stop', {
    App: app({ Administrator: true }),
    Client: client({ Elevation: CAN }),
  });
  assert.equal(Result[1].Success, true);
  assert.equal(Sent[0].room, 'proven/c1');
  const Start = await control('start', { App: app({ IsRunning: false }) });
  assert.equal(Start.Sent[0].room, 'c1');
});

test('only a name and one of four actions get past the validator', () => {
  const Valid = { Name: ' QLab ', Action: 'force-stop', Path: '/bin/sh', Arguments: ['-c'] };
  assert.deepEqual(IPCValidation.ApplicationControlRequest(Valid), {
    Name: 'QLab',
    Action: 'force-stop',
  });
  for (const Bad of [
    null,
    'QLab',
    {},
    { ...Valid, Name: '' },
    { ...Valid, Name: 'x'.repeat(257) },
    { ...Valid, Action: 'kill' },
    { ...Valid, Action: undefined },
  ]) {
    assert.throws(() => IPCValidation.ApplicationControlRequest(Bad), undefined, String(Bad));
  }
});

test('remote surfaces need the script permission, in either mode', async () => {
  const Ask = (Settings, Mode, Prefix) =>
    loadWithMocks(path.join(__dirname, '..', 'dist', 'Modules', 'RemoteAccess', 'index.js'), {
      '../SettingsManager': { Manager: { GetValue: async (Key) => Settings[Key] } },
      '../ModeManager': { Manager: { Get: () => Mode } },
    }).AuthorizeChannel(Prefix, 'ControlClientApplication');
  for (const Prefix of ['WEBUI', 'REMOTE']) {
    for (const Mode of ['SHOW', 'EDIT']) {
      const Allowed = { [`${Prefix}_ALLOW_REMOTE_SCRIPT_EXECUTION`]: 1 };
      assert.equal((await Ask(Allowed, Mode, Prefix)).allowed, true);
      const Other = { [`${Prefix}_ALLOW_CLIENT_MANAGEMENT`]: 1 };
      assert.equal((await Ask(Other, Mode, Prefix)).allowed, false);
    }
  }
});

// --- What the client reports, on its way to the buttons -----------------------------------

const { Manager: SocketValidation } = require('../dist/Modules/SocketValidation');
const { clientHarness } = require('../test-support/application-client');

const snapshot = (Items, Capabilities = { Responding: true, Foreground: true, Control: true }) =>
  SocketValidation.RunningApplications({
    SampledAt: 1,
    TotalCount: Items.length,
    Truncated: false,
    Items,
    Status: { State: 'ok', Platform: 'win32' },
    Capabilities,
  });

test('Administrator and Control reach the view, and a change of either is a change', async () => {
  const { client: Target, updates } = await clientHarness();
  const Item = () => Target.RunningApplications.Items.find((Entry) => Entry.Key === 'qlab');
  Target.SetOnline(true);
  Target.SetRunningApplications(snapshot([{ Name: 'QLab', Count: 1 }]));
  assert.equal(Target.RunningApplications.Capabilities.Control, true);
  assert.equal('Administrator' in Item(), false);

  let Before = updates();
  let Signature = Target.RunningApplicationsSignature;
  Target.SetRunningApplications(snapshot([{ Name: 'QLab', Count: 1, Administrator: true }]));
  assert.equal(Item().Administrator, true);
  assert.equal(updates(), Before + 1);
  assert.notEqual(Target.RunningApplicationsSignature, Signature);

  // Kept by a change of something else, and taken back by its own.
  const Delta = (Value) => Target.ApplyApplicationDelta(SocketValidation.ApplicationDelta(Value));
  Delta({ Started: [{ Name: 'OBS', Count: 1 }], TotalCount: 2 });
  assert.equal(Item().Administrator, true);
  assert.equal(Target.RunningApplications.Capabilities.Control, true);
  Delta({ Changed: [{ Name: 'QLab', Count: 1 }], TotalCount: 2 });
  assert.equal('Administrator' in Item(), false);

  // Two spellings are one application: rights for either are rights for both.
  Target.SetRunningApplications(
    snapshot([
      { Name: 'QLab', Count: 1 },
      { Name: 'qlab', Count: 1, Administrator: true },
    ])
  );
  assert.deepEqual([Item().Count, Item().Administrator], [2, true]);

  Before = updates();
  Signature = snapshot([{ Name: 'QLab', Count: 2, Administrator: 'yes' }]);
  assert.equal('Administrator' in Signature.Items[0], false, 'only true is true');
});

test('whether a client can be asked is for each connection to say', async () => {
  const { client: Target } = await clientHarness();
  Target.SetOnline(true);
  Target.SetRunningApplications(snapshot([{ Name: 'QLab', Count: 1 }]));
  Target.SetOnline(false);
  Target.SetOnline(true);
  assert.equal(Target.RunningApplications.Items.length, 1);
  assert.equal(Target.RunningApplications.Capabilities.Control, undefined);
  const Older = { Responding: true, Foreground: true };
  Target.SetRunningApplications(snapshot([{ Name: 'QLab', Count: 1 }], Older));
  assert.equal(Target.RunningApplications.Capabilities.Control, undefined);
  Target.SetRunningApplications(snapshot([{ Name: 'QLab', Count: 1 }]));
  assert.equal(Target.RunningApplications.Capabilities.Control, true);
});
