const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

// Running a script as administrator on a client (Server 3.38.0+): the setting
// on the script, what a client says it can do, and the rule that ties them
// together - a script set to run as administrator is sent with that word to a
// client that said it can, and to nobody else. Run without the rights it was
// written for, it would fail half way through whatever it was meant to do.

const DIST = path.join(__dirname, '..', 'dist');
const settle = () => new Promise((resolve) => setImmediate(resolve));
const silentLogger = {
  CreateLogger: () => ({ log() {}, info() {}, warn() {}, error() {}, debug() {}, success() {} }),
};

// --- What both processes agree on (src/common/elevation.ts) -------------------

const Common = require(path.join(DIST, 'common', 'elevation.js'));

test('a client can run as administrator only when its live connection said so', () => {
  const Can = { Available: true, Reason: null, Mode: 'helper' };
  assert.equal(Common.GetElevationBlockReason({ Online: true, Elevation: Can }), null);
  assert.equal(Common.GetElevationBlockReason({ Online: false, Elevation: Can }), 'offline');
  // Never said anything: it predates the setting.
  assert.equal(Common.GetElevationBlockReason({ Online: true }), 'client-too-old');
  assert.equal(Common.GetElevationBlockReason({ Online: true, Elevation: null }), 'client-too-old');
  // An SDK client runs no agent that could.
  assert.equal(
    Common.GetElevationBlockReason({ Online: true, Integrated: true, Elevation: Can }),
    'client-too-old'
  );
  assert.equal(Common.GetElevationBlockReason(null), 'client-too-old');
  for (const Reason of ['not-installed', 'unencrypted', 'unsupported', 'start-failed']) {
    assert.equal(
      Common.GetElevationBlockReason({ Online: true, Elevation: { Available: false, Reason } }),
      Reason
    );
  }
  assert.equal(
    Common.GetElevationBlockReason({
      Online: true,
      Elevation: { Available: false, Reason: null },
    }),
    'unsupported'
  );
});

test('every reason has a sentence for the operator, with no em dash in it', () => {
  const Reasons = [
    'offline',
    'client-too-old',
    'not-installed',
    'unencrypted',
    'unsupported',
    'start-failed',
    'key-changed',
  ];
  const Sentences = Reasons.map((Reason) => Common.DescribeElevationBlock(Reason));
  assert.equal(new Set(Sentences).size, Reasons.length);
  for (const Sentence of Sentences) {
    assert.match(Sentence, /\.$/);
    assert.doesNotMatch(Sentence, /—/);
  }
  assert.match(Common.DescribeElevationBlock('not-installed'), /administrator helper/i);
  assert.match(Common.DescribeElevationBlock('client-too-old'), /3\.32\.0/);
  assert.equal(
    Common.DescribeElevationBlock('something-new'),
    Common.DescribeElevationBlock('unsupported')
  );
});

// --- What a client may say (SocketValidation) ---------------------------------

const { Manager: SocketValidation } = require(
  path.join(DIST, 'Modules', 'SocketValidation', 'index')
);

test('what a client says about administrator rights is reduced to what the server understands', () => {
  assert.deepEqual(
    SocketValidation.ElevationAvailability({ Available: true, Mode: 'helper', Extra: 1 }),
    { Available: true, Reason: null, Mode: 'helper' }
  );
  assert.deepEqual(
    SocketValidation.ElevationAvailability({ Available: true, Mode: 'native', Reason: 'x' }),
    { Available: true, Reason: null, Mode: 'native' }
  );
  // A mode nobody knows is still a client that can: the helper is the default.
  assert.deepEqual(SocketValidation.ElevationAvailability({ Available: true, Mode: 'magic' }), {
    Available: true,
    Reason: null,
    Mode: 'helper',
  });
  assert.deepEqual(
    SocketValidation.ElevationAvailability({ Available: false, Reason: 'not-installed' }),
    { Available: false, Reason: 'not-installed', Mode: null }
  );
  // Only a plain true is a yes, and an unknown reason reads as "it cannot".
  assert.deepEqual(
    SocketValidation.ElevationAvailability({ Available: 'yes', Reason: 'because' }),
    {
      Available: false,
      Reason: 'unsupported',
      Mode: null,
    }
  );
  assert.throws(() => SocketValidation.ElevationAvailability('yes'));
  assert.throws(() => SocketValidation.ElevationAvailability(null));
});

// --- What the server keeps of it (ElevationManager) ---------------------------

function loadElevationManager() {
  const Views = [];
  const Broadcast = new EventEmitter();
  const { Manager } = loadWithMocks(path.join(DIST, 'Modules', 'ElevationManager', 'index.js'), {
    '../Logger': silentLogger,
    '../Broadcast': { Manager: Broadcast },
    '../ClientManager': {
      Manager: {
        SetElevation: async (UUID, View) => {
          Views.push([UUID, View]);
          return [null, true];
        },
      },
    },
  });
  return { Manager, Views, Broadcast };
}

// Proven: the server judged the connection to be the client (encrypted, with
// the key on record for it).
const socket = (O = {}) => ({
  UUID: 'client-1',
  Encrypted: true,
  Proven: true,
  Blocked: false,
  ...O,
});

test("a connected client's answer is shown again when the client list is loaded again", () => {
  const { Manager, Views, Broadcast } = loadElevationManager();
  const Socket = socket();
  Manager.SetAvailability(Socket, { Available: true, Reason: null, Mode: 'helper' });
  Views.length = 0;

  Broadcast.emit('ClientConnectionsRestored');
  assert.deepEqual(Views, [['client-1', { Available: true, Reason: null, Mode: 'helper' }]]);

  Manager.HandleDisconnect(Socket);
  Views.length = 0;
  Broadcast.emit('ClientConnectionsRestored');
  assert.deepEqual(Views, []);
});

test("a client's answer is shown on the client, and goes when its connection does", () => {
  const { Manager, Views } = loadElevationManager();
  const Socket = socket();
  Manager.SetAvailability(Socket, { Available: true, Reason: null, Mode: 'helper' });
  assert.deepEqual(Views.at(-1), ['client-1', { Available: true, Reason: null, Mode: 'helper' }]);
  assert.deepEqual(Manager.ViewOf('client-1'), { Available: true, Reason: null, Mode: 'helper' });

  Manager.SetAvailability(Socket, { Available: false, Reason: 'not-installed', Mode: null });
  assert.deepEqual(Views.at(-1), [
    'client-1',
    { Available: false, Reason: 'not-installed', Mode: null },
  ]);

  // A connection that was already replaced closing changes nothing.
  Manager.HandleDisconnect(socket());
  assert.deepEqual(Manager.ViewOf('client-1'), {
    Available: false,
    Reason: 'not-installed',
    Mode: null,
  });
  Manager.HandleDisconnect(Socket);
  assert.equal(Manager.ViewOf('client-1'), null);
  assert.deepEqual(Views.at(-1), ['client-1', null]);
});

test('nothing is believed over a connection that is not encrypted, whatever the client says', () => {
  const { Manager } = loadElevationManager();
  const Yes = { Available: true, Reason: null, Mode: 'native' };
  Manager.SetAvailability(socket({ Encrypted: false, Proven: false }), Yes);
  assert.deepEqual(Manager.ViewOf('client-1'), {
    Available: false,
    Reason: 'unencrypted',
    Mode: null,
  });
  // Encrypted, but being refused by the server.
  Manager.SetAvailability(socket({ Blocked: true, Proven: false }), Yes);
  assert.equal(Manager.ViewOf('client-1').Available, false);
  Manager.SetAvailability(socket(), Yes);
  assert.deepEqual(Manager.ViewOf('client-1'), { Available: true, Reason: null, Mode: 'native' });
});

// --- The setting on a script (schema + ScriptManager) -------------------------

const { NormalizeScriptConfig } = require(path.join(DIST, 'Modules', 'ScriptManager', 'schema'));

const VALID_BASE = {
  Name: 'Deploy',
  Description: '',
  Colour: 6,
  Icon: 'terminal',
  Weight: 0,
  Confirmation: false,
  Enabled: true,
  Timeout: 15000,
  Platforms: { Windows: 'win.bat', macOS: '', Linux: '' },
  Arguments: { Windows: '', macOS: '', Linux: '' },
  ConsoleFilter: { Mode: 'none', Pattern: '', Strip: false },
};

test('"Elevated" is written only when true, so every other Script.json stays as it was', () => {
  // A script that never asked keeps the file it has always had.
  const Plain = NormalizeScriptConfig({ ...VALID_BASE }, 'Deploy');
  assert.equal(Plain.changed, false);
  assert.equal('Elevated' in Plain.config, false);

  const On = NormalizeScriptConfig({ ...VALID_BASE, Elevated: true }, 'Deploy');
  assert.equal(On.changed, false);
  assert.equal(On.errors.length, 0);
  assert.equal(On.config.Elevated, true);

  // An explicit false is redundant: dropped without comment.
  const Off = NormalizeScriptConfig({ ...VALID_BASE, Elevated: false }, 'Deploy');
  assert.equal('Elevated' in Off.config, false);
  assert.equal(Off.changed, true);
  assert.equal(Off.errors.length, 0);

  // Anything else is not a yes.
  for (const Bad of ['true', 1, 'yes', null, {}]) {
    const Result = NormalizeScriptConfig({ ...VALID_BASE, Elevated: Bad }, 'Deploy');
    assert.equal('Elevated' in Result.config, false);
    assert.match(Result.errors.join(' '), /"Elevated"/);
  }
});

function loadScriptManager(t, Config) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-elevated-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const ScriptDir = path.join(Dir, 'Deploy');
  fs.mkdirSync(ScriptDir, { recursive: true });
  fs.writeFileSync(path.join(ScriptDir, 'Script.json'), JSON.stringify(Config), 'utf8');
  fs.writeFileSync(path.join(ScriptDir, 'win.bat'), 'echo test', 'utf8');
  const { Manager } = loadWithMocks(path.join(DIST, 'Modules', 'ScriptManager', 'index.js'), {
    '../Logger': silentLogger,
    '../AppData': { Manager: { GetScriptsDirectory: () => Dir } },
    '@showtrak/protocol/runtime': { ChecksumFile: async () => 'sum123' },
    '../Broadcast': { Manager: { emit: () => {} } },
    // Without its folder watcher, which nothing here needs. A watcher still
    // open on a folder that is then deleted (the t.after above) never lets the
    // process end on Windows: it reports the folder as renamed again and again,
    // without end.
    './directory-watcher': { EnsureScriptDirectoryWatcher: () => {} },
  });
  const ReadJson = () => JSON.parse(fs.readFileSync(path.join(ScriptDir, 'Script.json'), 'utf8'));
  return { Manager, ReadJson };
}

test('a script carries the setting in the catalog and in its editor, and a save changes it', async (t) => {
  const { Manager, ReadJson } = loadScriptManager(t, { ...VALID_BASE });
  assert.equal((await Manager.Get('Deploy')).Elevated, false);
  let [, Editable] = await Manager.GetEditable('Deploy');
  assert.equal(Editable.elevated, false);

  await Manager.SaveFields('Deploy', { ...Editable, elevated: true });
  assert.equal(ReadJson().Elevated, true);
  assert.equal((await Manager.Get('Deploy')).Elevated, true);
  [, Editable] = await Manager.GetEditable('Deploy');
  assert.equal(Editable.elevated, true);

  await Manager.SaveFields('Deploy', { ...Editable, elevated: false });
  assert.equal('Elevated' in ReadJson(), false);
  assert.equal((await Manager.Get('Deploy')).Elevated, false);
});

test('an editor that does not know the setting leaves it as it is', async (t) => {
  const { Manager, ReadJson } = loadScriptManager(t, { ...VALID_BASE, Elevated: true });
  const [, Editable] = await Manager.GetEditable('Deploy');
  assert.equal(Editable.elevated, true);
  // An older Remote or Web UI sends every field it knows, and not this one.
  const { elevated: _Unknown, ...Older } = Editable;
  await Manager.SaveFields('Deploy', { ...Older, description: 'Edited elsewhere' });
  assert.equal(ReadJson().Description, 'Edited elsewhere');
  assert.equal(ReadJson().Elevated, true);
  // Something that is not a yes or a no is not an answer either.
  await Manager.SaveFields('Deploy', { ...Older, elevated: 'please' });
  assert.equal(ReadJson().Elevated, true);
});

// --- Sending a run (ScriptExecutionManager) -----------------------------------

function loadExecutions({ script = {}, client = {} } = {}) {
  let Counter = 0;
  const Client = { UUID: 'uuid-1', OperatingSystem: 'Windows', Online: true, ...client };
  const { Manager, SetDispatchHandler } = loadWithMocks(
    path.join(DIST, 'Modules', 'ScriptExecutionManager', 'index.js'),
    {
      '../Logger': silentLogger,
      '../ScriptManager': {
        Manager: {
          Get: async (ID) => ({
            ID,
            Name: ID,
            Timeout: 5000,
            Platforms: { Windows: 'windows.bat', macOS: '', Linux: '' },
            CompatiblePlatforms: ['Windows'],
            // Looked up by name, so one test can queue both kinds.
            Elevated: ID.startsWith('admin'),
            ...script,
          }),
        },
      },
      '../ClientManager': { Manager: { Get: async () => [null, Client] } },
      '../Broadcast': { Manager: { on: () => {}, emit: () => {} } },
      '../UUID': { Manager: { Generate: () => `req-${++Counter}` } },
    }
  );
  const Dispatched = [];
  SetDispatchHandler((UUID, RequestID, ScriptID, Options) =>
    Dispatched.push({ UUID, RequestID, ScriptID, Options })
  );
  const Drain = async () => {
    for (const Execution of await Manager.GetAllExecutions()) {
      if (Execution.Status === 'Pending') await Manager.Complete(Execution.RequestID, null);
    }
    await Manager.ClearSettled();
  };
  return { Manager, Dispatched, Client, Drain };
}

const CAN = { Available: true, Reason: null, Mode: 'helper' };

test('every run says whether it is to be run as administrator', async () => {
  const { Manager, Dispatched, Drain } = loadExecutions({ client: { Elevation: CAN } });
  const First = await Manager.AddToQueue('uuid-1', 'plain-script');
  assert.deepEqual(Dispatched.at(-1).Options, { Elevated: false });
  await Manager.Complete(First, null);
  await Manager.AddToQueue('uuid-1', 'admin-script');
  assert.deepEqual(Dispatched.at(-1).Options, { Elevated: true });
  assert.equal(Dispatched.at(-1).ScriptID, 'admin-script');
  await Drain();
});

test('an ordinary script still runs on a client that cannot run as administrator', async () => {
  for (const Elevation of [undefined, null, { Available: false, Reason: 'not-installed' }]) {
    const { Manager, Dispatched, Drain } = loadExecutions({ client: { Elevation } });
    const RequestID = await Manager.AddToQueue('uuid-1', 'plain-script');
    const [Row] = await Manager.GetAllExecutions();
    assert.equal(Row.RequestID, RequestID);
    assert.equal(Row.Status, 'Pending');
    assert.deepEqual(Dispatched.at(-1).Options, { Elevated: false });
    await Drain();
  }
});

test('a script set to run as administrator is not sent to a client that cannot, and says why', async () => {
  const Cases = [
    [{}, /3\.32\.0 or newer/],
    [{ Elevation: { Available: false, Reason: 'not-installed' } }, /helper is not installed/],
    [{ Elevation: { Available: false, Reason: 'unencrypted' } }, /encrypted connection/],
    [{ Elevation: { Available: false, Reason: 'unsupported' } }, /no way to run/],
    [{ Integrated: true, Elevation: CAN }, /3\.32\.0 or newer/],
  ];
  for (const [client, Expected] of Cases) {
    const { Manager, Dispatched, Drain } = loadExecutions({ client });
    await Manager.AddToQueue('uuid-1', 'admin-script');
    const [Row] = await Manager.GetAllExecutions();
    assert.equal(Row.Status, 'Failed');
    assert.match(Row.Error, /^Cannot run as administrator: /);
    assert.match(Row.Error, Expected);
    assert.equal(Dispatched.length, 0, 'nothing was sent to the client');
    await Drain();
  }
});

test('the check is made again when a queued script gets its turn', async () => {
  const { Manager, Dispatched, Client, Drain } = loadExecutions({ client: { Elevation: CAN } });
  const First = await Manager.AddToQueue('uuid-1', 'plain-script');
  const Second = await Manager.AddToQueue('uuid-1', 'admin-script');
  assert.equal(Dispatched.length, 1);
  // The helper is removed while the script waits behind another.
  Client.Elevation = { Available: false, Reason: 'not-installed', Mode: null };
  await Manager.Complete(First, null);
  await settle();
  const Row = (await Manager.GetAllExecutions()).find((E) => E.RequestID === Second);
  assert.equal(Row.Status, 'Failed');
  assert.match(Row.Error, /helper is not installed/);
  assert.equal(Dispatched.length, 1, 'the queued run was never sent');
  await Drain();
});

test('a run through the helper is given longer before the client is taken to have gone silent', async () => {
  // The helper may have to be started first, which the client does not count
  // against the script (it says so itself when the helper does not start).
  const Waits = async (client, script) => {
    const { Manager, Drain } = loadExecutions({ client });
    const Asked = [];
    const Real = Manager.SetTimeout;
    Manager.SetTimeout = (RequestID, Timeout, ...Rest) => {
      Asked.push(Timeout);
      return Real(RequestID, Timeout, ...Rest);
    };
    await Manager.AddToQueue('uuid-1', script);
    await Drain();
    return Asked.at(-1);
  };
  const NATIVE = { Available: true, Reason: null, Mode: 'native' };
  // The script's own timeout (5 seconds here), as ever, for an ordinary run.
  assert.equal(await Waits({ Elevation: CAN }, 'plain-script'), 5000);
  assert.equal(await Waits({ Elevation: CAN }, 'admin-script'), 5000 + 45000);
  // A client that is itself an administrator starts it at once, like any other.
  assert.equal(await Waits({ Elevation: NATIVE }, 'admin-script'), 5000);
  assert.equal(await Waits({ Elevation: NATIVE }, 'plain-script'), 5000);
});

test('the console of a run as administrator says so', async () => {
  const { Manager, Drain } = loadExecutions({ client: { Elevation: CAN } });
  const RequestID = await Manager.AddToQueue('uuid-1', 'admin-script');
  const Output = await Manager.GetOutput(RequestID);
  assert.match(JSON.stringify(Output), /to run as administrator/);
  await Drain();
});

// --- What the operator sees (renderer) ----------------------------------------

const Layout = require(
  path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app', 'lib', 'client-list-layout.js')
);

test("a client's view says whether scripts can run as administrator there, and why not", () => {
  const Helper = Layout.GetClientElevationDisplay({ Online: true, Elevation: CAN });
  assert.match(Helper.Text, /^Available/);
  assert.match(Helper.Text, /helper installed/);
  const Native = Layout.GetClientElevationDisplay({
    Online: true,
    Elevation: { Available: true, Reason: null, Mode: 'native' },
  });
  assert.match(Native.Text, /runs as administrator/);

  const Missing = Layout.GetClientElevationDisplay({
    Online: true,
    Elevation: { Available: false, Reason: 'not-installed', Mode: null },
  });
  assert.match(Missing.Text, /not installed/);
  // The tooltip is the whole sentence, with what to do about it.
  assert.equal(Missing.Title, Common.DescribeElevationBlock('not-installed'));

  // Installed and not starting is its own thing: installing again is not the cure.
  const Stuck = Layout.GetClientElevationDisplay({
    Online: true,
    Elevation: { Available: false, Reason: 'start-failed', Mode: null },
  });
  assert.equal(Stuck.Text, 'Not available - administrator helper did not start');
  assert.equal(Stuck.Title, Common.DescribeElevationBlock('start-failed'));
  assert.match(Stuck.Title, /keeps trying/);
  assert.deepEqual(
    SocketValidation.ElevationAvailability({ Available: false, Reason: 'start-failed' }),
    { Available: false, Reason: 'start-failed', Mode: null }
  );

  assert.match(Layout.GetClientElevationDisplay({ Online: true }).Text, /3\.32\.0/);
  assert.match(Layout.GetClientElevationDisplay({ Online: false, Elevation: CAN }).Text, /offline/);
  assert.match(Layout.GetClientElevationDisplay(null).Text, /3\.32\.0/);
  for (const Client of [
    { Online: true, Elevation: CAN },
    { Online: true },
    { Online: false },
    { Online: true, Elevation: { Available: false, Reason: 'unencrypted', Mode: null } },
    { Online: true, Elevation: { Available: false, Reason: 'unsupported', Mode: null } },
  ]) {
    const Display = Layout.GetClientElevationDisplay(Client);
    assert.doesNotMatch(Display.Text + Display.Title, /—/);
  }
});
