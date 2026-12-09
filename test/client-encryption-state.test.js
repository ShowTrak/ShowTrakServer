const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

// What the server remembers and shows about a client's encrypted connection:
// the runtime state on the client record, the key reset, the grace a client is
// given while it changes over to TLS, and the wording an operator reads.

function loggerStub() {
  const noop = () => {};
  return { CreateLogger: () => new Proxy({}, { get: () => noop }) };
}

async function loadClientManager() {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-enc-db-'));
  const dbModule = loadWithMocks(path.join(__dirname, '..', 'dist', 'Modules', 'DB', 'index.js'), {
    '../Logger': loggerStub(),
    '../AppData': { Manager: { GetStorageDirectory: () => storageDir } },
  });
  await dbModule.Manager.Ready();
  const events = [];
  const forgotten = [];
  const audit = [];
  const clientManager = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ClientManager', 'index.js'),
    {
      '../Logger': loggerStub(),
      '../DB': dbModule,
      '../Broadcast': { Manager: { emit: (event, ...args) => events.push([event, ...args]) } },
      '../SettingsManager': { Manager: { GetValue: async () => undefined } },
      '../AuditLog': {
        Manager: { IsStarted: () => true, Record: (Entry) => audit.push(Entry) },
      },
      '../AuditLog/edits': {
        RecordAction: (Entry) => audit.push({ ...Entry, Category: 'action' }),
        RecordEdit: () => {},
        RecordUpdate: () => {},
      },
      '../SecureTransport': {
        Manager: {
          ForgetClientKey: (UUID) => {
            forgotten.push(UUID);
            return true;
          },
        },
      },
    }
  );
  return { Manager: clientManager.Manager, events, forgotten, audit };
}

const named = (events, name) => events.filter((e) => e[0] === name);

test.afterEach(() => mock.timers.reset());

// --- The client record -------------------------------------------------------------

test('a client starts with nothing known about its connection', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('c1');
  const [, client] = await Manager.Get('c1');
  assert.equal(client.Encrypted, null);
  assert.equal(client.EncryptionBlock, null);
});

test('SetTransport records the connection, and announces only a change', async () => {
  const { Manager, events } = await loadClientManager();
  await Manager.Create('c1');
  const [, client] = await Manager.Get('c1');
  events.length = 0;

  assert.deepEqual(await Manager.SetTransport('c1', { Encrypted: true, Block: null }), [
    null,
    true,
  ]);
  assert.equal(client.Encrypted, true);
  assert.equal(named(events, 'ClientUpdated').length, 1);

  await Manager.SetTransport('c1', { Encrypted: true, Block: null });
  assert.equal(named(events, 'ClientUpdated').length, 1, 'no change, no update');

  // A refusal says nothing about the admitted connection's state, and the
  // other way about: each field is only touched when it is given.
  await Manager.SetTransport('c1', { Block: 'required' });
  assert.equal(client.Encrypted, true);
  assert.equal(client.EncryptionBlock, 'required');
  await Manager.SetTransport('c1', { Block: null });
  assert.equal(client.EncryptionBlock, null);
  assert.equal(named(events, 'ClientUpdated').length, 3);
});

test('SetTransport for a client that does not exist fails without throwing', async () => {
  const { Manager } = await loadClientManager();
  const [Err, Result] = await Manager.SetTransport('nobody', { Encrypted: true });
  assert.ok(Err);
  assert.equal(Result, null);
});

// --- Keys --------------------------------------------------------------------------

test('resetting a key forgets it and asks for the client to be bounced', async () => {
  const { Manager, events, forgotten } = await loadClientManager();
  await Manager.Create('c1');
  forgotten.length = 0;

  assert.deepEqual(await Manager.ResetEncryptionKey('c1'), [null, true]);
  assert.deepEqual(forgotten, ['c1']);
  assert.deepEqual(named(events, 'ClientEncryptionKeyReset'), [['ClientEncryptionKeyReset', 'c1']]);

  const [Err] = await Manager.ResetEncryptionKey('nobody');
  assert.ok(Err);
  assert.deepEqual(forgotten, ['c1']);
});

const said = (Entry) => Entry.Summary.map((Segment) => Segment.T).join('');

test('a key reset is in the audit log as something the operator did', async () => {
  const { Manager, audit } = await loadClientManager();
  await Manager.Create('c1');
  const [, client] = await Manager.Get('c1');
  await client.SetNickname('FOH-01');
  audit.length = 0;
  await Manager.ResetEncryptionKey('c1');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].Category, 'action');
  assert.equal(audit[0].EntityID, 'c1');
  assert.equal(said(audit[0]), 'Reset the encryption key of FOH-01');
  // Nothing for a client that is not there.
  await Manager.ResetEncryptionKey('nobody');
  assert.equal(audit.length, 1);
});

test('a key replaced on its own is in the audit log as something that happened', async () => {
  const { Manager, audit } = await loadClientManager();
  await Manager.Create('c1');
  audit.length = 0;
  await Manager.NoteEncryptionKeyReplaced('c1');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].Category, 'status');
  assert.equal(audit[0].Severity, 'warning');
  assert.match(said(audit[0]), / presented a new encryption key$/);
  await Manager.NoteEncryptionKeyReplaced('nobody');
  assert.equal(audit.length, 1);
});

// --- A client that refuses this server ---------------------------------------------

const T0 = 1_800_000_000_000;

async function clientAt(Manager, UUID, IP) {
  await Manager.Create(UUID);
  const [, client] = await Manager.Get(UUID);
  await client.SetIP(IP);
  return client;
}

test('an offline client whose address keeps abandoning TLS connections is shown as refusing', async () => {
  const { Manager, events } = await loadClientManager();
  const client = await clientAt(Manager, 'c1', '10.0.0.21');
  const other = await clientAt(Manager, 'c2', '10.0.0.22');
  events.length = 0;

  // Once is anything: a browser, a scan.
  Manager.NoteAbandonedSecureConnection('::ffff:10.0.0.21', T0);
  assert.equal(client.EncryptionBlock, null);
  Manager.NoteAbandonedSecureConnection('10.0.0.21', T0 + 3000);
  assert.equal(client.EncryptionBlock, 'certificate');
  assert.equal(other.EncryptionBlock, null);
  assert.equal(named(events, 'ClientUpdated').length, 1);
  // It keeps at it: nothing new to announce.
  Manager.NoteAbandonedSecureConnection('10.0.0.21', T0 + 6000);
  assert.equal(named(events, 'ClientUpdated').length, 1);
});

test('an address no client is known at, or whose client is connected, is nobody refusing', async () => {
  const { Manager } = await loadClientManager();
  const client = await clientAt(Manager, 'c1', '10.0.0.21');
  for (let i = 0; i < 5; i += 1) Manager.NoteAbandonedSecureConnection('10.0.0.99', T0 + i);
  assert.equal(client.EncryptionBlock, null);

  client.SetOnline(true);
  for (let i = 0; i < 5; i += 1) Manager.NoteAbandonedSecureConnection('10.0.0.21', T0 + i);
  assert.equal(client.EncryptionBlock, null);

  // Nor one the server itself is turning away: that is said already.
  client.SetOnline(false);
  await Manager.SetTransport('c1', { Block: 'key' });
  for (let i = 0; i < 5; i += 1) Manager.NoteAbandonedSecureConnection('10.0.0.21', T0 + 10 + i);
  assert.equal(client.EncryptionBlock, 'key');
  Manager.NoteAbandonedSecureConnection('', T0);
});

test('a client that stops refusing stops being shown as refusing', async () => {
  const { Manager } = await loadClientManager();
  const client = await clientAt(Manager, 'c1', '10.0.0.21');
  mock.timers.enable({ apis: ['setTimeout'] });
  Manager.NoteAbandonedSecureConnection('10.0.0.21', T0);
  Manager.NoteAbandonedSecureConnection('10.0.0.21', T0 + 1000);
  assert.equal(client.EncryptionBlock, 'certificate');
  // Still at it a minute later: the time runs from the last one.
  mock.timers.tick(60_000);
  Manager.NoteAbandonedSecureConnection('10.0.0.21', T0 + 61_000);
  mock.timers.tick(100_000);
  assert.equal(client.EncryptionBlock, 'certificate');
  mock.timers.tick(30_000);
  assert.equal(client.EncryptionBlock, null, 'turned off, or gone elsewhere');
});

test('a client that connects after all is no longer refusing, and starts from nothing', async () => {
  const { Manager } = await loadClientManager();
  const client = await clientAt(Manager, 'c1', '10.0.0.21');
  Manager.NoteAbandonedSecureConnection('10.0.0.21', T0);
  Manager.NoteAbandonedSecureConnection('10.0.0.21', T0 + 1000);
  assert.equal(client.EncryptionBlock, 'certificate');

  // Reset at its machine and adopted again: it is let in.
  await Manager.SetTransport('c1', { Encrypted: true, Block: null });
  assert.equal(client.EncryptionBlock, null);
  // One stray connection afterwards does not bring the old count back.
  Manager.NoteAbandonedSecureConnection('10.0.0.21', T0 + 2000);
  assert.equal(client.EncryptionBlock, null);
});

test('adopting and deleting a client both discard any key on record for its UUID', async () => {
  // Adoption is the operator's say-so, and a deleted client's key must not
  // decide who may use that UUID next.
  const { Manager, forgotten } = await loadClientManager();
  await Manager.Create('c1');
  assert.deepEqual(forgotten, ['c1']);
  await Manager.Delete('c1');
  assert.deepEqual(forgotten, ['c1', 'c1']);
});

// --- Changing over to TLS ----------------------------------------------------------

test('a client changing transport is not marked offline in the gap', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('c1');
  const [, client] = await Manager.Get('c1');
  client.SetOnline(true);
  mock.timers.enable({ apis: ['setTimeout'] });

  // No grace of its own (the default): without the handoff allowance it would
  // go offline at once.
  await Manager.Disconnected('c1', { MinGraceSeconds: 8 });
  assert.equal(client.Online, true);
  mock.timers.tick(7000);
  assert.equal(client.Online, true);
  mock.timers.tick(2000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.Online, false, 'it never came back: offline after the allowance');
});

test('an ordinary disconnect is unchanged: offline at once without a grace period', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('c1');
  const [, client] = await Manager.Get('c1');
  client.SetOnline(true);
  await Manager.Disconnected('c1');
  assert.equal(client.Online, false);
  client.SetOnline(true);
  await Manager.Disconnected('c1', {});
  assert.equal(client.Online, false);
});

// --- What the UI is told -----------------------------------------------------------

test('the client view carries the connection state only while there is a connection', () => {
  const { ToPublicClient } = require(
    path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'serializers.js')
  );
  const view = (extra) => ToPublicClient({ UUID: 'c1', ...extra });
  assert.equal(view({ Online: true, Encrypted: true }).Encrypted, true);
  assert.equal(view({ Online: true, Encrypted: false }).Encrypted, false);
  // The last connection's state does not describe an offline client.
  assert.equal(view({ Online: false, Encrypted: true }).Encrypted, null);
  assert.equal(view({ Online: true }).Encrypted, null);
  assert.equal(view({ Online: false, EncryptionBlock: 'key' }).EncryptionBlock, 'key');
  assert.equal(view({ Online: true }).EncryptionBlock, null);
});

// --- Wording -----------------------------------------------------------------------

const Layout = require(
  path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app', 'lib', 'client-list-layout.js')
);

test('the Connection field says how the client is connected', () => {
  const text = Layout.GetClientConnectionDisplayText;
  assert.equal(text({ Online: true, Encrypted: true }), 'Encrypted');
  assert.equal(text({ Online: true, Encrypted: false }), 'Not encrypted');
  // An integrated or monitor-style client, or one from before the field existed.
  assert.equal(text({ Online: true, Encrypted: null }), 'Connected');
  assert.equal(text({ Online: true }), 'Connected');
  assert.equal(text({ Online: false, Encrypted: true }), 'Not connected');
  assert.equal(text(null), 'Not connected');
  assert.equal(text(undefined), 'Not connected');
});

test('a refused client says why, in words an operator can act on', () => {
  const text = Layout.GetClientConnectionDisplayText;
  assert.equal(
    text({ Online: false, EncryptionBlock: 'required' }),
    'Refused - encryption is required and this client is not using it'
  );
  assert.equal(
    text({ Online: false, EncryptionBlock: 'key' }),
    'Refused - its encryption key does not match'
  );
});

test('a client that refuses this server says so, and is not called refused', () => {
  const Refusing = { Online: false, EncryptionBlock: 'certificate' };
  assert.equal(
    Layout.GetClientConnectionDisplayText(Refusing),
    "Refusing this server - it trusts a different server's certificate"
  );
  for (const Label of [Layout.GetClientStatusDisplayText, Layout.GetClientCompactStatusLabel]) {
    assert.equal(Label(Refusing), 'Refusing');
    assert.equal(Label({ ...Refusing, Online: true }), 'Online');
  }
});

test('a refused client reads "Refused" rather than "Offline", on the tile and in the modal', () => {
  // The machine is there and trying to connect, which "Offline" would hide.
  for (const Label of [Layout.GetClientStatusDisplayText, Layout.GetClientCompactStatusLabel]) {
    assert.equal(Label({ Online: false, EncryptionBlock: 'required' }), 'Refused');
    assert.equal(Label({ Online: false, EncryptionBlock: 'key' }), 'Refused');
    assert.equal(Label({ Online: false, EncryptionBlock: null }), 'Offline');
    assert.equal(Label({ Online: false }), 'Offline');
    // A live, admitted connection outranks a stale refusal flag.
    assert.equal(Label({ Online: true, EncryptionBlock: 'key' }), 'Online');
  }
  // An empty slot is still an empty slot.
  assert.equal(
    Layout.GetClientCompactStatusLabel({ Online: false, Unassigned: true, EncryptionBlock: 'key' }),
    'Unassigned'
  );
});
