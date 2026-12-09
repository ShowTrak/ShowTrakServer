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
  const clientManager = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ClientManager', 'index.js'),
    {
      '../Logger': loggerStub(),
      '../DB': dbModule,
      '../Broadcast': { Manager: { emit: (event, ...args) => events.push([event, ...args]) } },
      '../SettingsManager': { Manager: { GetValue: async () => undefined } },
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
  return { Manager: clientManager.Manager, events, forgotten };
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
