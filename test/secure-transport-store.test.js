const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { makeUnreadable } = require('../test-support/unreadable-file');

// SecureTransport keeps two files with this installation: the server's own
// certificate and key (server-tls.json), and a hash of each client's key
// (client-keys.json). Run against a real temporary folder, because what matters
// is what is on disk after a restart.

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

function makeStorage(t) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-secure-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  return Dir;
}

// A fresh load is a restart: the module's in-memory copies start empty.
function load(Dir) {
  const logs = [];
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'SecureTransport', 'index.js'),
    {
      '../AppData': { Manager: { GetStorageDirectory: () => Dir, Initialize: () => {} } },
      '../Logger': {
        CreateLogger: () => ({
          log: (...a) => logs.push(['log', ...a]),
          warn: (...a) => logs.push(['warn', ...a]),
          error: (...a) => logs.push(['error', ...a]),
          debug: () => {},
        }),
      },
    }
  );
  return { Manager, logs };
}

const tlsFile = (Dir) => path.join(Dir, 'server-tls.json');
const keysFile = (Dir) => path.join(Dir, 'client-keys.json');

test('the certificate is created once and is the same after a restart', (t) => {
  const Dir = makeStorage(t);
  const First = load(Dir).Manager.GetIdentity();
  assert.equal(fs.existsSync(tlsFile(Dir)), true);
  assert.match(First.Fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(new crypto.X509Certificate(First.Certificate).fingerprint256, First.Fingerprint);

  const Second = load(Dir).Manager;
  assert.equal(Second.GetCertificate(), First.Certificate);
  assert.equal(Second.GetFingerprint(), First.Fingerprint);
  assert.equal(Second.GetIdentity().PrivateKey, First.PrivateKey);
});

test('the key file is private to the user', { skip: process.platform === 'win32' }, (t) => {
  const Dir = makeStorage(t);
  const { Manager } = load(Dir);
  Manager.GetIdentity();
  Manager.TrustClientKey('client-1', KEY_A);
  assert.equal(fs.statSync(tlsFile(Dir)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(keysFile(Dir)).mode & 0o777, 0o600);
});

test('a damaged file, or a certificate without its key, is replaced', (t) => {
  const Dir = makeStorage(t);
  const Original = load(Dir).Manager.GetIdentity();

  fs.writeFileSync(tlsFile(Dir), '{ not json');
  const AfterGarbage = load(Dir).Manager.GetIdentity();
  assert.notEqual(AfterGarbage.Fingerprint, Original.Fingerprint);
  // The file that is kept is named after the millisecond, and one run of the server
  // keeps one. The two runs of this test must not fall into the same millisecond:
  // the second file would be written over the first.
  const KeptAt = Date.now();
  while (Date.now() === KeptAt);

  // The certificate of one identity with the key of another cannot serve TLS.
  const Stored = JSON.parse(fs.readFileSync(tlsFile(Dir), 'utf8'));
  fs.writeFileSync(tlsFile(Dir), JSON.stringify({ ...Stored, PrivateKey: Original.PrivateKey }));
  const Reloaded = load(Dir);
  const AfterMismatch = Reloaded.Manager.GetIdentity();
  assert.notEqual(AfterMismatch.Fingerprint, AfterGarbage.Fingerprint);
  assert.ok(Reloaded.logs.some((l) => l[0] === 'warn' && /cannot be used/.test(String(l[1]))));
  // Each is kept: it is the one clients trust.
  const Kept = fs.readdirSync(Dir).filter((Name) => Name.startsWith('server-tls.json.damaged-'));
  assert.ok(Kept.length >= 1);
  assert.ok(
    Kept.some((Name) => fs.readFileSync(path.join(Dir, Name), 'utf8').includes('not json'))
  );
  // And what replaced it is usable.
  const x509 = new crypto.X509Certificate(AfterMismatch.Certificate);
  assert.equal(x509.checkPrivateKey(crypto.createPrivateKey(AfterMismatch.PrivateKey)), true);
});

// Every encrypted client trusts this one certificate. A virus scanner or a backup
// holding the file open at the wrong moment must not cost the rig its server.
test('a file that is there and cannot be read is left alone, and read when it can be', (t) => {
  const Dir = makeStorage(t);
  const Original = load(Dir).Manager.GetIdentity();
  // A folder of that name: there, and not readable as a file, on every system.
  fs.renameSync(tlsFile(Dir), path.join(Dir, 'aside'));
  fs.mkdirSync(tlsFile(Dir));

  let Now = Date.now();
  t.mock.method(Date, 'now', () => Now);
  const { Manager, logs } = load(Dir);
  assert.throws(() => Manager.GetIdentity(), /cannot be read/);
  assert.equal(logs.filter((l) => l[0] === 'error').length, 1);
  assert.equal(fs.statSync(tlsFile(Dir)).isDirectory(), true, 'nothing was written over it');

  fs.rmdirSync(tlsFile(Dir));
  fs.renameSync(path.join(Dir, 'aside'), tlsFile(Dir));
  // Not tried again on every connection that arrives meanwhile.
  assert.throws(() => Manager.GetIdentity(), /cannot be read/);
  assert.equal(logs.filter((l) => l[0] === 'error').length, 1);
  Now += 10_000;
  assert.equal(Manager.GetIdentity().Fingerprint, Original.Fingerprint);
});

test('only 64 hex characters are a client key', (t) => {
  const { Manager } = load(makeStorage(t));
  assert.equal(Manager.NormalizeClientKey(KEY_A), KEY_A);
  assert.equal(Manager.NormalizeClientKey('AB'.repeat(32)), 'ab'.repeat(32));
  for (const Bad of [undefined, null, '', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 5, {}]) {
    assert.equal(Manager.NormalizeClientKey(Bad), '');
    assert.equal(Manager.CheckClientKey('client-1', Bad), 'none');
    assert.equal(Manager.TrustClientKey('client-1', Bad), false);
  }
});

test('a first key is new, then it either matches or it does not', (t) => {
  const { Manager } = load(makeStorage(t));
  assert.equal(Manager.CheckClientKey('client-1', KEY_A), 'new');
  // Checking records nothing.
  assert.equal(Manager.HasClientKey('client-1'), false);

  assert.equal(Manager.TrustClientKey('client-1', KEY_A), true);
  assert.equal(Manager.HasClientKey('client-1'), true);
  assert.equal(Manager.CheckClientKey('client-1', KEY_A), 'match');
  assert.equal(Manager.CheckClientKey('client-1', KEY_A.toUpperCase()), 'match');
  assert.equal(Manager.CheckClientKey('client-1', KEY_B), 'mismatch');
  // One client's key says nothing about another's.
  assert.equal(Manager.CheckClientKey('client-2', KEY_A), 'new');
});

test('client keys survive a restart, and only as hashes', (t) => {
  const Dir = makeStorage(t);
  load(Dir).Manager.TrustClientKey('client-1', KEY_A);

  const OnDisk = fs.readFileSync(keysFile(Dir), 'utf8');
  assert.equal(OnDisk.includes(KEY_A), false, 'the key itself is never written');
  assert.equal(
    JSON.parse(OnDisk)['client-1'].Hash,
    crypto.createHash('sha256').update(KEY_A).digest('hex')
  );

  const { Manager } = load(Dir);
  assert.equal(Manager.CheckClientKey('client-1', KEY_A), 'match');
  assert.equal(Manager.CheckClientKey('client-1', KEY_B), 'mismatch');
});

test('trusting a new key replaces the old one', (t) => {
  const Dir = makeStorage(t);
  const { Manager } = load(Dir);
  Manager.TrustClientKey('client-1', KEY_A);
  Manager.TrustClientKey('client-1', KEY_B);
  assert.equal(Manager.CheckClientKey('client-1', KEY_B), 'match');
  assert.equal(Manager.CheckClientKey('client-1', KEY_A), 'mismatch');
  assert.equal(load(Dir).Manager.CheckClientKey('client-1', KEY_B), 'match');
});

test('forgetting a key makes the next one new again, and one that is waited for', (t) => {
  const Dir = makeStorage(t);
  const { Manager } = load(Dir);
  const { NewClientKeys } = require('../dist/Modules/SecureTransport/new-client-keys');
  Manager.TrustClientKey('client-1', KEY_A);
  assert.equal(Manager.ForgetClientKey('client-1'), true);
  assert.equal(Manager.ForgetClientKey('client-1'), false, 'nothing left to forget');
  assert.equal(Manager.CheckClientKey('client-1', KEY_B), 'new');
  assert.equal(load(Dir).Manager.HasClientKey('client-1'), false);
  assert.equal(NewClientKeys.WasExpected('client-1'), true);
  assert.equal(NewClientKeys.WasExpected('client-1'), false, 'the one after it is not');
});

test('a damaged key file reads as no keys on record', (t) => {
  const Dir = makeStorage(t);
  fs.writeFileSync(keysFile(Dir), 'not json');
  const { Manager } = load(Dir);
  assert.equal(Manager.CheckClientKey('client-1', KEY_A), 'new');
  // Entries without a hash are ignored rather than trusted or matched.
  fs.writeFileSync(keysFile(Dir), JSON.stringify({ 'client-1': { SetAt: 1 }, 'client-2': 7 }));
  assert.equal(load(Dir).Manager.HasClientKey('client-1'), false);
});

test('a key file that cannot be read just now is never written over', (t) => {
  const Dir = makeStorage(t);
  load(Dir).Manager.TrustClientKey('client-1', KEY_A);
  load(Dir).Manager.TrustClientKey('client-2', KEY_B);
  const Before = fs.readFileSync(keysFile(Dir), 'utf8');
  let Now = Date.now();
  t.mock.method(Date, 'now', () => Now);
  const { Manager, logs } = load(Dir);
  const Busy = makeUnreadable(t, keysFile(Dir));

  // Clients are let in as if they were new, and nothing is put on record.
  assert.equal(Manager.CheckClientKey('client-1', KEY_A), 'new');
  assert.equal(Manager.TrustClientKey('client-1', KEY_A), false);
  assert.equal(Manager.ForgetClientKey('client-2'), false);
  assert.throws(() => Manager.ListClientKeys(), /cannot be read/, 'an export must not lack them');
  assert.equal(logs.filter((l) => l[0] === 'error').length, 1);

  Busy.readable();
  assert.equal(fs.readFileSync(keysFile(Dir), 'utf8'), Before);
  Now += 10_000;
  assert.equal(Manager.CheckClientKey('client-1', KEY_A), 'match');
  assert.equal(Manager.CheckClientKey('client-1', KEY_B), 'mismatch');
  assert.equal(Manager.CheckClientKey('client-2', KEY_B), 'match');
});

test('one copy of a damaged certificate is kept, even while a new one cannot be saved', (t) => {
  const Dir = makeStorage(t);
  fs.writeFileSync(tlsFile(Dir), '{ not json');
  const { Manager } = load(Dir);
  const Full = t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  });
  for (let i = 0; i < 3; i += 1) assert.throws(() => Manager.GetIdentity(), /ENOSPC/);
  Full.mock.restore();
  assert.match(Manager.GetIdentity().Fingerprint, /^[0-9A-F]{2}:/);
  const Kept = fs.readdirSync(Dir).filter((Name) => Name.startsWith('server-tls.json.damaged-'));
  assert.equal(Kept.length, 1);
});
