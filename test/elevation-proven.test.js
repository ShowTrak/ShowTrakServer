const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const Namespace = require('../test-support/client-namespace-harness');

// Running as administrator and a second connection under the same client ID that
// is not the client proven: a plain one, or an encrypted one whose key differs
// from the one on record (see client-namespace-proven.test.js for how that is
// judged). What a client said about administrator rights was kept per client
// ID, last one to speak wins, so such a connection could say "no" for the client
// and have its administrator scripts refused, or say "yes" for a client that
// cannot. It is no longer believed, and changes nothing of what the client
// proven said. A client whose only connection has a different key is told so,
// in words that say what to do.

const DIST = path.join(__dirname, '..', 'dist');
const silentLogger = {
  CreateLogger: () => ({ log() {}, info() {}, warn() {}, error() {}, debug() {}, success() {} }),
};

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

const client = (O = {}) => ({
  UUID: 'client-1',
  Encrypted: true,
  Proven: true,
  Blocked: false,
  ...O,
});
/** The other machine: encrypted, but not with the key on record for the client. */
const stranger = (O = {}) => client({ Proven: false, ...O });

const YES = { Available: true, Reason: null, Mode: 'helper' };
const NO = { Available: false, Reason: 'not-installed', Mode: null };
const NOT_BELIEVED = { Available: false, Reason: 'unencrypted', Mode: null };

// --- What the server keeps of it (ElevationManager) ---------------------------

test('a connection that is not the client proven is not believed about administrator rights', () => {
  const { Manager } = loadElevationManager();
  Manager.SetAvailability(stranger(), { Available: true, Reason: null, Mode: 'native' });
  assert.deepEqual(Manager.ViewOf('client-1'), NOT_BELIEVED);
});

test('nor does what it says replace what the client proven said, whoever speaks last', () => {
  const { Manager, Views } = loadElevationManager();
  Manager.SetAvailability(client(), YES);
  // It cannot say no for the client: its administrator scripts would be refused.
  Manager.SetAvailability(stranger(), NO);
  assert.deepEqual(Manager.ViewOf('client-1'), YES);
  assert.deepEqual(Views.at(-1), ['client-1', YES]);

  // Nor yes for a client that said it cannot.
  const Other = loadElevationManager();
  Other.Manager.SetAvailability(stranger(), { Available: true, Reason: null, Mode: 'native' });
  Other.Manager.SetAvailability(client(), NO);
  Other.Manager.SetAvailability(stranger(), { Available: true, Reason: null, Mode: 'native' });
  assert.deepEqual(Other.Manager.ViewOf('client-1'), NO);
});

test('nor does its going away take the answer of the client proven with it', () => {
  const { Manager } = loadElevationManager();
  const Client = client();
  const Stranger = stranger();
  Manager.SetAvailability(Client, YES);
  Manager.SetAvailability(Stranger, YES);
  Manager.HandleDisconnect(Stranger);
  assert.deepEqual(Manager.ViewOf('client-1'), YES);

  // The other way about: with the client proven gone, what is left can run
  // nothing as administrator, and says so until it goes too.
  Manager.SetAvailability(Stranger, YES);
  Manager.HandleDisconnect(Client);
  assert.deepEqual(Manager.ViewOf('client-1'), NOT_BELIEVED);
  Manager.HandleDisconnect(Stranger);
  assert.equal(Manager.ViewOf('client-1'), null);
});

test('what it said is shown again as well when the client list is loaded again', () => {
  const { Manager, Views, Broadcast } = loadElevationManager();
  Manager.SetAvailability(client(), YES);
  Manager.SetAvailability(stranger(), YES);
  Manager.SetAvailability(stranger({ UUID: 'client-2' }), YES);
  Views.length = 0;
  Broadcast.emit('ClientConnectionsRestored');
  assert.deepEqual(Views, [
    ['client-1', YES],
    ['client-2', NOT_BELIEVED],
  ]);
});

// The same through the client namespace, which is where each connection is
// judged: the real manager behind the real admission.
test('a second machine using a client ID with a key of its own cannot answer for it', async () => {
  const { KEY_A, KEY_B } = Namespace;
  const { Manager } = loadElevationManager();
  const H = await Namespace.setup({ elevation: Manager, keys: { 'client-1': KEY_A } });
  const Client = await H.connect({ encrypted: true, key: KEY_A });
  const Twin = await H.connect({ encrypted: true, key: KEY_B, address: '10.0.0.9' });

  await Client.trigger('ElevationAvailability', { Available: true, Mode: 'helper' });
  // The last one to speak used to be the one believed.
  await Twin.trigger('ElevationAvailability', { Available: false, Reason: 'not-installed' });
  assert.deepEqual(Manager.ViewOf('client-1'), YES);

  H.sockets.delete(Twin.id);
  H.rooms.set('client-1', new Set([Client.id]));
  await Twin.trigger('disconnect', 'transport close');
  assert.deepEqual(Manager.ViewOf('client-1'), YES);
});

// --- The reason an operator is given (src/common) ------------------------------

const Elevation = require(path.join(DIST, 'common', 'elevation.js'));
const Terminal = require(path.join(DIST, 'common', 'terminal.js'));

const ALONE = { Addresses: ['10.0.0.9'], Alone: true };
const BESIDE = { Addresses: ['10.0.0.9'], Alone: false };

test('a different key is unaccepted while the connection that presented it is all there is of the client', () => {
  const { IsKeyChangeUnaccepted } = require(path.join(DIST, 'common', 'key-change.js'));
  assert.equal(IsKeyChangeUnaccepted({ EncryptionKeyChange: ALONE }), true);
  assert.equal(IsKeyChangeUnaccepted({ EncryptionKeyChange: BESIDE }), false);
  assert.equal(IsKeyChangeUnaccepted({ EncryptionKeyChange: null }), false);
  assert.equal(IsKeyChangeUnaccepted({}), false);
  assert.equal(IsKeyChangeUnaccepted(null), false);
});

test('running as administrator: a different key is the reason given, ahead of what such a connection said', () => {
  const Reason = (Client) => Elevation.GetElevationBlockReason(Client);
  // The server shows what an unproven connection said as 'unencrypted'.
  assert.equal(
    Reason({ Online: true, Elevation: NOT_BELIEVED, EncryptionKeyChange: ALONE }),
    'key-changed'
  );
  // It need not have said anything: it is not "a client too old" either.
  assert.equal(Reason({ Online: true, EncryptionKeyChange: ALONE }), 'key-changed');
  // What comes first is unchanged.
  assert.equal(Reason({ Online: false, EncryptionKeyChange: ALONE }), 'offline');
  assert.equal(
    Reason({ Online: true, Integrated: true, EncryptionKeyChange: ALONE }),
    'client-too-old'
  );
  // With the client proven here as well, it is whatever that one said.
  assert.equal(Reason({ Online: true, Elevation: YES, EncryptionKeyChange: BESIDE }), null);
  assert.equal(
    Reason({ Online: true, Elevation: NO, EncryptionKeyChange: BESIDE }),
    'not-installed'
  );
  // And a plain connection on its own is still told to encrypt.
  assert.equal(Reason({ Online: true, Elevation: NOT_BELIEVED }), 'unencrypted');
});

test('Live Terminal: the same', () => {
  const Reason = (Client, Enabled = true) => Terminal.GetTerminalBlockReason(Client, Enabled);
  const None = { Available: false, Reason: 'unencrypted', Shells: [], Active: false };
  const Ready = { Available: true, Reason: null, Shells: [{ ID: 'sh', Label: 'sh' }] };
  assert.equal(Reason({ Online: true, Terminal: None, EncryptionKeyChange: ALONE }), 'key-changed');
  assert.equal(Reason({ Online: true, EncryptionKeyChange: ALONE }), 'key-changed');
  assert.equal(
    Reason({ Online: true, Terminal: None, EncryptionKeyChange: ALONE }, false),
    'feature-disabled'
  );
  assert.equal(Reason({ Online: false, EncryptionKeyChange: ALONE }), 'offline');
  assert.equal(Reason({ Online: true, Terminal: Ready, EncryptionKeyChange: BESIDE }), null);
  assert.equal(Reason({ Online: true, Terminal: None }), 'unencrypted');
});

test('both sentences say what happened and how the key is accepted, in plain punctuation', () => {
  for (const Sentence of [
    Elevation.DescribeElevationBlock('key-changed'),
    Terminal.DescribeTerminalBlock('key-changed'),
  ]) {
    assert.match(Sentence, /different encryption key from the one on record/);
    assert.match(Sentence, /Reset Encryption Key on its Info tab/);
    assert.match(Sentence, /^[A-Z].*\.$/);
    assert.doesNotMatch(Sentence, /[—–]|\.\.\./);
  }
  // A browser cannot accept a key: a run as administrator can be refused there too.
  assert.match(Elevation.DescribeElevationBlock('key-changed'), /in the desktop app\.$/);
});

// --- Sending a run (ScriptExecutionManager) -----------------------------------

test('a script set to run as administrator is not sent to a client whose only connection has a different key', async () => {
  let Counter = 0;
  const Client = {
    UUID: 'uuid-1',
    OperatingSystem: 'Windows',
    Online: true,
    Elevation: NOT_BELIEVED,
    EncryptionKeyChange: ALONE,
  };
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
            Elevated: true,
          }),
        },
      },
      '../ClientManager': { Manager: { Get: async () => [null, Client] } },
      '../Broadcast': { Manager: { on: () => {}, emit: () => {} } },
      '../UUID': { Manager: { Generate: () => `req-${++Counter}` } },
    }
  );
  const Dispatched = [];
  SetDispatchHandler((...Args) => Dispatched.push(Args));

  await Manager.AddToQueue('uuid-1', 'admin-script');
  const [Row] = await Manager.GetAllExecutions();
  assert.equal(Row.Status, 'Failed');
  assert.match(Row.Error, /^Cannot run as administrator: /);
  assert.match(Row.Error, /different encryption key from the one on record/);
  assert.match(Row.Error, /Reset Encryption Key/);
  assert.deepEqual(Dispatched, [], 'nothing was sent');
  await Manager.ClearSettled();
});
