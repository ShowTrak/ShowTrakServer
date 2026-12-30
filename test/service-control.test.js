const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { service, status } = require('../test-support/service-fixtures');
const { CurrentAuditSource, RunWithAuditSource } = require('../dist/Modules/AuditLog/source');
const { Manager: IPCValidation } = require('../dist/Modules/IPCValidation');
const Common = require('../dist/common/service-control');

// Starting, stopping and restarting a client's services: the server half
// (Modules/Server/service-control.ts). Every refusal the server can work out is
// made before anything is sent, what takes administrator rights only goes to a
// connection proven to be the client's, and each request leaves one line in the
// audit log. And who may ask: the validator and the remote permission.

const CAN = { Available: true, Reason: null, Mode: 'helper' };

function client(Overrides = {}, Platform = 'win32') {
  return {
    UUID: 'c1',
    Nickname: 'FOH',
    Hostname: 'foh-pc',
    Online: true,
    Integrated: false,
    Elevation: CAN,
    ServiceStatus: { SampledAt: 1, Status: { ...status(), Platform } },
    ...Overrides,
  };
}

const WORKED = (reply) => reply(null, [{ Success: true, Error: null }]);

/** Send one request; says what it resolved to, what was sent and what was recorded. */
async function control(Request, { Client = client(), Service = service(), Answer = WORKED } = {}) {
  const Sent = [];
  const Audit = [];
  const { SendServiceControl } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'service-control.js'),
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
    GetService: () => Service,
    ProvenRoom: (UUID) => `proven/${UUID}`,
  };
  const Result = await RunWithAuditSource('Web UI (10.0.0.7)', () =>
    SendServiceControl(Deps, 'c1', { Name: 'spooler', Scope: 'system', ...Request })
  );
  return { Result, Sent, Audit };
}

test('a request goes out with the name as the client spells it, and is recorded once', async () => {
  const { Result, Sent, Audit } = await control({ Action: 'restart' });
  assert.deepEqual(Result, [null, true]);
  assert.deepEqual(Sent, [
    {
      room: 'proven/c1',
      ms: 75000,
      event: 'ControlService',
      request: { Name: 'Spooler', Scope: 'system', Action: 'restart' },
    },
  ]);
  assert.equal(Audit.length, 1);
  assert.equal(Audit[0].Text, 'Restarted Print Spooler on FOH');
  assert.deepEqual([Audit[0].Severity, Audit[0].Source], ['info', 'Web UI (10.0.0.7)']);
  assert.deepEqual([Audit[0].EntityType, Audit[0].EntityID], ['client', 'c1']);
});

test("the client's own words for a failure reach the operator and the audit log", async () => {
  const Answer = (reply) => reply(null, [{ Success: false, Error: 'It ended with exit code 3' }]);
  const { Result, Audit } = await control({ Action: 'start' }, { Answer });
  assert.deepEqual(Result, ['It ended with exit code 3', null]);
  assert.equal(Audit[0].Text, 'Tried to start Print Spooler on FOH');
  assert.deepEqual([Audit[0].Severity, Audit[0].Details], ['error', ['It ended with exit code 3']]);
});

test('no answer in time is a failure, unless one of two connections did answer', async () => {
  const Silent = await control(
    { Action: 'stop' },
    { Answer: (reply) => reply(new Error('timeout'), []) }
  );
  assert.match(Silent.Result[0], /did not answer in time/);
  assert.equal(Silent.Audit.length, 1);
  const Half = await control(
    { Action: 'stop' },
    { Answer: (reply) => reply(new Error('timeout'), [{ Success: true, Error: null }]) }
  );
  assert.deepEqual(Half.Result, [null, true]);
  const Mute = await control({ Action: 'stop' }, { Answer: (reply) => reply(null, [{}]) });
  assert.match(Mute.Result[0], /did not say why/);
});

test('what the server can refuse by itself is never sent', async () => {
  const Unread = client({ ServiceStatus: { SampledAt: null, Status: status() } });
  const Cases = [
    ['stop', { Client: client({ Online: false }) }, /not online/],
    ['stop', { Client: client({ Integrated: true }) }, /SDK clients/],
    ['stop', { Client: client({ ServiceStatus: null }) }, /not reported its services/],
    ['stop', { Client: Unread }, /not reported its services/],
    ['stop', { Service: null }, /not on this client/],
    ['start', { Service: service({ Startup: 'disabled' }) }, /disabled/],
    ['restart', { Service: service({ Startup: 'disabled' }) }, /disabled/],
    [
      'stop',
      { Client: client({}, 'darwin'), Service: service({ BuiltIn: true }) },
      /operating system/,
    ],
    [
      'stop',
      { Client: client({ Elevation: { Available: false, Reason: 'not-installed' } }) },
      /administrator helper is not installed/,
    ],
    [
      'stop',
      { Client: client({ Elevation: { Available: false, Reason: 'unencrypted' } }) },
      /^Controlling this service needs an encrypted connection/,
    ],
    ['stop', { Client: client({ Elevation: null }) }, /needs ShowTrak Client/],
  ];
  for (const [Action, Options, Pattern] of Cases) {
    const { Result, Sent, Audit } = await control({ Action }, Options);
    assert.match(Result[0], Pattern);
    assert.equal(Sent.length, 0, Result[0]);
    assert.equal(Audit.length, 1, 'what was refused was still asked for');
  }
  // One that is disabled and runs anyway can be stopped.
  const Disabled = await control({ Action: 'stop' }, { Service: service({ Startup: 'disabled' }) });
  assert.deepEqual(Disabled.Result, [null, true]);

  const Gone = await control({ Action: 'stop' }, { Client: null });
  assert.deepEqual([Gone.Result[0], Gone.Audit.length], ['Client Not Found', 0]);
});

test("the account's own services take no administrator rights, except on Windows", async () => {
  const Service = service({ Scope: 'user' });
  const Elevation = { Available: false, Reason: 'unencrypted' };
  for (const Platform of ['linux', 'darwin']) {
    const Client = client({ Elevation }, Platform);
    const Own = await control({ Action: 'stop', Scope: 'user' }, { Client, Service });
    assert.deepEqual(Own.Result, [null, true], Platform);
    assert.equal(Own.Sent[0].room, 'c1');
    assert.ok((await control({ Action: 'stop' }, { Client })).Result[0], Platform);
  }
  const Windows = await control(
    { Action: 'stop', Scope: 'user' },
    { Client: client({ Elevation }), Service }
  );
  assert.match(Windows.Result[0], /encrypted/);
  assert.equal(Common.ServiceNeedsAdministrator('', { Scope: 'user' }), true, 'not told: assumed');
});

// --- Who may ask, and with what ----------------------------------------------------

test('only a service and one of three actions get past the validator', () => {
  const Valid = { Name: ' Spooler ', Scope: 'system', Action: 'stop', Smuggled: '; rm -rf /' };
  assert.deepEqual(IPCValidation.ServiceControlRequest(Valid), {
    Name: 'Spooler',
    Scope: 'system',
    Action: 'stop',
  });
  for (const Bad of [
    null,
    'Spooler',
    {},
    { ...Valid, Name: '' },
    { ...Valid, Name: 'x'.repeat(513) },
    { ...Valid, Scope: 'machine' },
    { ...Valid, Action: 'delete' },
    { ...Valid, Action: undefined },
  ]) {
    assert.throws(() => IPCValidation.ServiceControlRequest(Bad), undefined, JSON.stringify(Bad));
  }
});

test('remote surfaces need the script permission, in either mode', async () => {
  const Ask = (Settings, Mode, Prefix) =>
    loadWithMocks(path.join(__dirname, '..', 'dist', 'Modules', 'RemoteAccess', 'index.js'), {
      '../SettingsManager': { Manager: { GetValue: async (Key) => Settings[Key] } },
      '../ModeManager': { Manager: { Get: () => Mode } },
    }).AuthorizeChannel(Prefix, 'ControlClientService');
  for (const Prefix of ['WEBUI', 'REMOTE']) {
    for (const Mode of ['SHOW', 'EDIT']) {
      const Allowed = { [`${Prefix}_ALLOW_REMOTE_SCRIPT_EXECUTION`]: 1 };
      assert.equal((await Ask(Allowed, Mode, Prefix)).allowed, true);
      const Other = { [`${Prefix}_ALLOW_CLIENT_MANAGEMENT`]: 1 };
      assert.equal((await Ask(Other, Mode, Prefix)).allowed, false);
    }
  }
});
