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

test('a new key is shown on the client and in the audit log until it is dismissed', async () => {
  const { Manager, events, audit } = await loadClientManager();
  const { ToPublicClient } = require('../dist/Modules/Server/serializers');
  for (const UUID of ['c1', 'c2']) await Manager.Create(UUID);
  // The Web UI is sent this view, and the server's own window the entry's fields.
  const shown = async (UUID) => {
    const [, Entry] = await Manager.Get(UUID);
    assert.deepEqual({ ...Entry }.NewEncryptionKey, ToPublicClient(Entry).NewEncryptionKey);
    return { ...Entry }.NewEncryptionKey;
  };
  assert.equal(await shown('c1'), null);

  events.length = 0;
  for (const UUID of ['c1', 'c2']) await Manager.NoteNewEncryptionKey(UUID, '::ffff:10.0.0.5');
  assert.equal((await shown('c1')).Address, '10.0.0.5');
  assert.equal(named(events, 'ClientUpdated').length, 2);
  assert.equal(audit.length, 2);
  assert.equal(audit[0].Severity, 'warning');
  const Said = audit[0].Summary.map((Part) => Part.T).join('');
  assert.match(Said, / connected with a new encryption key$/);
  assert.match(audit[0].Details[0], /10\.0\.0\.5/);

  // Opening a show makes the entries anew, and does not take it away.
  await Manager.ClearCache();
  assert.equal((await shown('c1')).Address, '10.0.0.5');

  events.length = 0;
  await Manager.DismissNewEncryptionKey('c1');
  assert.equal(await shown('c1'), null);
  assert.equal(named(events, 'ClientUpdated').length, 1);
  assert.notEqual(await shown('c2'), null);
  await Manager.DismissNewEncryptionKey(null);
  assert.equal(await shown('c2'), null);

  // Reset Encryption Key: the next one is waited for, so there is nothing to look at.
  await Manager.NoteNewEncryptionKey('c1', '10.0.0.5');
  await Manager.ResetEncryptionKey('c1');
  assert.equal(await shown('c1'), null);
});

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

test('a connection with a different key from the one on record is shown on the client while it is here', async () => {
  const { Manager, events } = await loadClientManager();
  await Manager.Create('c1');
  const [, client] = await Manager.Get('c1');
  assert.equal(client.EncryptionKeyChange, null);
  events.length = 0;

  const Change = { Addresses: ['10.0.0.9'], Alone: true };
  assert.deepEqual(await Manager.SetEncryptionKeyChange('c1', Change), [null, true]);
  assert.deepEqual(client.EncryptionKeyChange, Change);
  assert.equal(named(events, 'ClientUpdated').length, 1);
  // The audit log hears of it through that update (audit-log-status.test.js).
  await Manager.SetEncryptionKeyChange('c1', { Addresses: ['10.0.0.9'], Alone: true });
  assert.equal(named(events, 'ClientUpdated').length, 1, 'no change, no update');

  // A connection with the key on record is here as well: said, as it changes
  // what the operator should do about it.
  await Manager.SetEncryptionKeyChange('c1', { Addresses: ['10.0.0.9'], Alone: false });
  assert.equal(client.EncryptionKeyChange.Alone, false);
  await Manager.SetEncryptionKeyChange('c1', null);
  assert.equal(client.EncryptionKeyChange, null);
  assert.equal(named(events, 'ClientUpdated').length, 3);

  const [Err, Result] = await Manager.SetEncryptionKeyChange('nobody', Change);
  assert.ok(Err);
  assert.equal(Result, null);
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

// --- Two machines connected as one client ------------------------------------------

/** A heartbeat a second from each connection, for `Seconds`. */
function heartbeats(Manager, UUID, Sources, From, Seconds) {
  for (let Tick = 0; Tick <= Seconds; Tick += 1) {
    for (const [ID, Address] of Sources) {
      Manager.NoteHeartbeatSource(UUID, ID, Address, From + Tick * 1000);
    }
  }
}

test('two connections that both keep reporting mark the client, and tell the operator once', async () => {
  const { Manager, events } = await loadClientManager();
  const client = await clientAt(Manager, 'c1', '10.0.0.21');
  const other = await clientAt(Manager, 'c2', '10.0.0.22');
  client.SetOnline(true);
  events.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });

  const Both = [
    ['s1', '::ffff:10.0.0.21'],
    ['s2', '10.0.0.30'],
  ];
  heartbeats(Manager, 'c1', Both, T0, 3);
  assert.equal(client.DuplicateIdentity, null);
  heartbeats(Manager, 'c1', Both, T0 + 4000, 20);
  assert.deepEqual(client.DuplicateIdentity, { Addresses: ['10.0.0.21', '10.0.0.30'] });
  assert.equal(other.DuplicateIdentity, null);
  // Said once, however long it goes on.
  assert.equal(named(events, 'ClientUpdated').length, 1);
  const Told = named(events, 'Notify');
  assert.equal(Told.length, 1);
  assert.match(Told[0][1], /Two machines are connected as/);
  assert.doesNotMatch(Told[0][1], /\u2014/);
});

test('a client with one machine again stops being marked', async () => {
  const { Manager } = await loadClientManager();
  const client = await clientAt(Manager, 'c1', '10.0.0.21');
  mock.timers.enable({ apis: ['setTimeout'] });
  const Both = [
    ['s1', '10.0.0.21'],
    ['s2', '10.0.0.30'],
  ];
  heartbeats(Manager, 'c1', Both, T0, 10);
  assert.ok(client.DuplicateIdentity);
  // The copy was unplugged: its connection closes, the other carries on.
  Manager.ForgetHeartbeatSource('c1', 's2');
  heartbeats(Manager, 'c1', [['s1', '10.0.0.21']], T0 + 11_000, 10);
  mock.timers.tick(29_000);
  assert.ok(client.DuplicateIdentity, 'not at once: a copy that drops in and out is one warning');
  mock.timers.tick(2_000);
  assert.equal(client.DuplicateIdentity, null);
});

test('a reconnect, or a connection for a client nobody has adopted, marks nothing', async () => {
  const { Manager, events } = await loadClientManager();
  const client = await clientAt(Manager, 'c1', '10.0.0.21');
  events.length = 0;
  heartbeats(Manager, 'c1', [['old', '10.0.0.21']], T0, 30);
  heartbeats(Manager, 'c1', [['new', '10.0.0.21']], T0 + 31_000, 30);
  assert.equal(client.DuplicateIdentity, null);
  heartbeats(
    Manager,
    'never-adopted',
    [
      ['x', '10.0.0.40'],
      ['y', '10.0.0.41'],
    ],
    T0,
    30
  );
  assert.equal(named(events, 'Notify').length, 0);
});

test('the client view carries it, and says nothing when there is nothing', async () => {
  const { ToPublicClient } = require('../dist/Modules/Server/serializers');
  const Base = { UUID: 'c1', Online: true };
  assert.equal(ToPublicClient(Base).DuplicateIdentity, null);
  assert.deepEqual(
    ToPublicClient({ ...Base, DuplicateIdentity: { Addresses: ['10.0.0.5', '10.0.0.6'] } })
      .DuplicateIdentity,
    { Addresses: ['10.0.0.5', '10.0.0.6'] }
  );
});

test('the Info tab says which machines, and what to do', () => {
  const text = Layout.GetClientDuplicateIdentityText;
  assert.equal(text(null), null);
  assert.equal(text({ Online: true }), null);
  assert.equal(text({ DuplicateIdentity: null }), null);
  const Two = text({ DuplicateIdentity: { Addresses: ['10.0.0.5', '10.0.0.6'] } });
  assert.match(Two, /^Two machines are connected as this client \(10\.0\.0\.5 and 10\.0\.0\.6\)\./);
  assert.match(Two, /reaches both/);
  assert.match(Two, /Take the copy off the network/);
  assert.match(
    text({ DuplicateIdentity: { Addresses: ['10.0.0.5', '10.0.0.6', '10.0.0.7'] } }),
    /\(10\.0\.0\.5, 10\.0\.0\.6 and 10\.0\.0\.7\)/
  );
  assert.match(
    text({ DuplicateIdentity: { Addresses: ['10.0.0.5'] } }),
    /\(both from 10\.0\.0\.5\)/
  );
  // An older or odd server: still said, without the part that is missing.
  assert.match(text({ DuplicateIdentity: {} }), /^Two machines are connected as this client\. /);
  assert.doesNotMatch(Two, /\u2014/);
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

test('a machine put in the place of a client starts with no key on record', async () => {
  const { Manager, forgotten } = await loadClientManager();
  await Manager.Create('c1');
  forgotten.length = 0;
  const [Err] = await Manager.ReplaceClient('c1', 'c2');
  assert.equal(Err, null);
  assert.ok(forgotten.includes('c2'));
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
