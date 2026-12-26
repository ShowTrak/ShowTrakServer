const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { makeUnreadable } = require('../test-support/unreadable-file');

// ServerIdentity persists a stable token to <Storage>/server-identity.json and
// caches it in-module. Run against a real temporary folder; each load() is a
// restart, with nothing remembered but what is on disk.

function makeStorage(t, Content) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-server-identity-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  if (Content !== undefined) fs.writeFileSync(identityFile(Dir), Content);
  return Dir;
}

const identityFile = (Dir) => path.join(Dir, 'server-identity.json');
const stored = (Dir) => JSON.parse(fs.readFileSync(identityFile(Dir), 'utf8'));

function load(Dir, uuid = 'generated-token') {
  const logs = [];
  const counts = { initialize: 0, generate: 0 };
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ServerIdentity', 'index.js'),
    {
      '../AppData': {
        Manager: {
          GetStorageDirectory: () => Dir,
          Initialize: () => {
            counts.initialize += 1;
          },
        },
      },
      '../Logger': {
        CreateLogger: () => ({
          warn: (...a) => logs.push(['warn', ...a]),
          error: (...a) => logs.push(['error', ...a]),
        }),
      },
      '../UUID': {
        Manager: {
          Generate: () => {
            counts.generate += 1;
            return uuid;
          },
        },
      },
    }
  );
  return { Manager, logs, counts };
}

test('GetIdentity generates and persists a new token when none exists on disk', (t) => {
  const Dir = makeStorage(t);
  const { Manager, counts, logs } = load(Dir, 'fresh-token');
  const identity = Manager.GetIdentity();
  assert.equal(identity.Token, 'fresh-token');
  assert.equal(typeof identity.CreatedAt, 'number');
  assert.deepEqual(stored(Dir), identity);
  assert.deepEqual(counts, { initialize: 1, generate: 1 });
  assert.deepEqual(logs, []);
});

test('GetIdentity caches within the module and does not re-read or re-generate', (t) => {
  const Dir = makeStorage(t);
  const { Manager, counts } = load(Dir, 'once');
  const first = Manager.GetIdentity();
  fs.rmSync(identityFile(Dir));
  assert.equal(Manager.GetIdentity(), first); // same cached object reference
  assert.equal(fs.existsSync(identityFile(Dir)), false); // only written on the first call
  assert.deepEqual(counts, { initialize: 1, generate: 1 });
});

test('GetIdentity loads and trims an existing valid token from disk', (t) => {
  const Content = JSON.stringify({ Token: '  existing-token  ', CreatedAt: 12345 });
  const Dir = makeStorage(t, Content);
  const { Manager, counts } = load(Dir);
  assert.deepEqual(Manager.GetIdentity(), { Token: 'existing-token', CreatedAt: 12345 });
  // Existing token means no write and no generation.
  assert.equal(fs.readFileSync(identityFile(Dir), 'utf8'), Content);
  assert.equal(counts.generate, 0);
});

test('GetIdentity defaults CreatedAt when the stored value is not a number', (t) => {
  const Dir = makeStorage(t, JSON.stringify({ Token: 'tok', CreatedAt: 'not-a-number' }));
  const identity = load(Dir).Manager.GetIdentity();
  assert.equal(identity.Token, 'tok');
  assert.equal(typeof identity.CreatedAt, 'number');
});

test('GetIdentity regenerates when the stored file is malformed or has an empty token', (t) => {
  for (const Content of ['{ not json', '', '[]', JSON.stringify({ Token: '   ' })]) {
    const Dir = makeStorage(t, Content);
    const { Manager, logs } = load(Dir, 'replacement');
    assert.equal(Manager.GetIdentity().Token, 'replacement', Content);
    assert.equal(stored(Dir).Token, 'replacement', Content);
    assert.equal(logs.length, 1, Content);
  }
});

// Every adopted client is told it belongs to another server when this token
// changes, and forgets this one.
test('an identity that cannot be read just now is not replaced, and is read when it can be', (t) => {
  const Content = JSON.stringify({ Token: 'the-one-clients-know', CreatedAt: 1 });
  const Dir = makeStorage(t, Content);
  let Now = Date.now();
  t.mock.method(Date, 'now', () => Now);
  const { Manager, logs, counts } = load(Dir);
  const Busy = makeUnreadable(t, identityFile(Dir));

  assert.equal(Manager.GetIdentityToken(), '');
  assert.throws(() => Manager.GetIdentity(), /cannot be read/);
  assert.equal(counts.generate, 0);
  assert.equal(logs.filter((l) => l[0] === 'error').length, 1);

  Busy.readable();
  assert.equal(fs.readFileSync(identityFile(Dir), 'utf8'), Content);
  Now += 10_000;
  assert.equal(Manager.GetIdentityToken(), 'the-one-clients-know');
});

test('GetIdentityToken returns the token string', (t) => {
  assert.equal(load(makeStorage(t), 'token-value').Manager.GetIdentityToken(), 'token-value');
});
