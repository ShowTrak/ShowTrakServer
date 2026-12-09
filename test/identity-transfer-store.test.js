const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const Format = require('../dist/Modules/IdentityTransfer/format');

// Moving a server to another machine, against real temporary folders: each
// folder is one installation's Storage, and each load() is that installation
// starting up (nothing remembered from before but what is on disk).

const DIST = path.join(__dirname, '..', 'dist', 'Modules');
const PASSPHRASE = 'a passphrase for the move';
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

function makeStorage(t) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-identity-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  return Dir;
}

function load(Dir) {
  const logs = [];
  const mocks = {
    '../AppData': { Manager: { GetStorageDirectory: () => Dir, Initialize: () => {} } },
    '../Logger': {
      CreateLogger: () => ({
        log: (...a) => logs.push(['log', ...a]),
        warn: (...a) => logs.push(['warn', ...a]),
        error: (...a) => logs.push(['error', ...a]),
        debug: () => {},
      }),
    },
  };
  const Evict = [
    path.join(DIST, 'ServerIdentity', 'index.js'),
    path.join(DIST, 'SecureTransport', 'index.js'),
  ];
  const Transfer = loadWithMocks(path.join(DIST, 'IdentityTransfer', 'index.js'), mocks, {
    alsoEvict: Evict,
  }).Manager;
  // The same copies the transfer module was given, so all three agree on the folder.
  const Identity = require(Evict[0]).Manager;
  const Secure = require(Evict[1]).Manager;
  return { Transfer, Identity, Secure, logs };
}

const file = (Dir, Name) => path.join(Dir, Name);
const PENDING = 'server-identity-import.json';

test('what is exported is the identity this installation runs on', (t) => {
  const Dir = makeStorage(t);
  const Server = load(Dir);
  Server.Secure.TrustClientKey('client-a', KEY_A);
  const Payload = Server.Transfer.ReadCurrent();
  assert.equal(Payload.Identity.Token, Server.Identity.GetIdentityToken());
  assert.equal(Payload.Tls.Certificate, Server.Secure.GetCertificate());
  assert.equal(Payload.Tls.PrivateKey, Server.Secure.GetIdentity().PrivateKey);
  assert.deepEqual(Object.keys(Payload.ClientKeys), ['client-a']);
  // Hashes only: a client's key itself is never on the server to export.
  assert.equal(JSON.stringify(Payload).includes(KEY_A), false);
  assert.doesNotThrow(() => Format.ValidatePayload(Payload));
});

test('a replacement machine becomes the old server after a restart, and not before', (t) => {
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);

  // The old machine, with two clients that have pinned it.
  const Old = load(OldDir);
  Old.Secure.TrustClientKey('client-a', KEY_A);
  Old.Secure.TrustClientKey('client-b', KEY_B);
  const Exported = Format.SealIdentity(Old.Transfer.ReadCurrent(), PASSPHRASE, {
    ExportedAt: Date.now(),
    ExportedFrom: 'OLD',
    ServerVersion: '3.38.0',
  });
  const OldToken = Old.Identity.GetIdentityToken();
  const OldCertificate = Old.Secure.GetCertificate();

  // The new machine has run already, so it has an identity of its own.
  const Fresh = load(NewDir);
  const OwnToken = Fresh.Identity.GetIdentityToken();
  const OwnFingerprint = Fresh.Secure.GetFingerprint();
  assert.notEqual(OwnToken, OldToken);

  Fresh.Transfer.StageImport(Format.OpenIdentity(Exported, PASSPHRASE));
  // Still itself: clients connected to it are connected on this.
  assert.equal(Fresh.Identity.GetIdentityToken(), OwnToken);
  assert.equal(Fresh.Secure.GetFingerprint(), OwnFingerprint);
  assert.equal(
    JSON.parse(fs.readFileSync(file(NewDir, 'server-identity.json'), 'utf8')).Token,
    OwnToken
  );
  assert.equal(Fresh.Transfer.PendingImportFingerprint(), Old.Secure.GetFingerprint());

  // Restart.
  const Restarted = load(NewDir);
  const Applied = Restarted.Transfer.ApplyPendingImport(new Date('2026-12-09T21:30:00Z'));
  assert.equal(Applied.Fingerprint, Old.Secure.GetFingerprint());
  assert.equal(Restarted.Identity.GetIdentityToken(), OldToken);
  assert.equal(Restarted.Secure.GetCertificate(), OldCertificate);
  assert.equal(Restarted.Secure.GetIdentity().PrivateKey, Old.Secure.GetIdentity().PrivateKey);
  // The clients are known, and an impostor with another key still is not.
  assert.equal(Restarted.Secure.CheckClientKey('client-a', KEY_A), 'match');
  assert.equal(Restarted.Secure.CheckClientKey('client-b', KEY_B), 'match');
  assert.equal(Restarted.Secure.CheckClientKey('client-a', KEY_B), 'mismatch');
  // Nothing left waiting, so the start after this one changes nothing.
  assert.equal(fs.existsSync(file(NewDir, PENDING)), false);
  assert.equal(Restarted.Transfer.PendingImportFingerprint(), null);
  assert.equal(load(NewDir).Transfer.ApplyPendingImport(), null);
});

test('the identity an import replaces is kept beside it', (t) => {
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);
  const Old = load(OldDir);
  const Fresh = load(NewDir);
  Fresh.Secure.TrustClientKey('own-client', KEY_A);
  const OwnToken = Fresh.Identity.GetIdentityToken();
  Fresh.Secure.GetIdentity();
  const OwnTls = fs.readFileSync(file(NewDir, 'server-tls.json'), 'utf8');
  Fresh.Transfer.StageImport(Old.Transfer.ReadCurrent());

  const Applied = load(NewDir).Transfer.ApplyPendingImport(new Date('2026-12-09T21:30:05Z'));
  assert.equal(Applied.BackupDirectory, path.join(NewDir, 'identity-backups', '20261209-213005'));
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(Applied.BackupDirectory, 'server-identity.json'), 'utf8'))
      .Token,
    OwnToken
  );
  assert.equal(
    fs.readFileSync(path.join(Applied.BackupDirectory, 'server-tls.json'), 'utf8'),
    OwnTls
  );
  assert.ok(fs.existsSync(path.join(Applied.BackupDirectory, 'client-keys.json')));
});

test(
  'the files with the key in them are private to the user',
  { skip: process.platform === 'win32' },
  (t) => {
    const OldDir = makeStorage(t);
    const NewDir = makeStorage(t);
    const Old = load(OldDir);
    const Fresh = load(NewDir);
    Fresh.Identity.GetIdentityToken();
    Fresh.Secure.GetIdentity();
    Fresh.Transfer.StageImport(Old.Transfer.ReadCurrent());
    const Mode = (File) => fs.statSync(File).mode & 0o777;
    assert.equal(Mode(file(NewDir, PENDING)), 0o600);
    const Applied = load(NewDir).Transfer.ApplyPendingImport();
    assert.equal(Mode(file(NewDir, 'server-tls.json')), 0o600);
    assert.equal(Mode(path.join(Applied.BackupDirectory, 'server-tls.json')), 0o600);
    assert.equal(Mode(Applied.BackupDirectory), 0o700);
  }
);

test('a machine that has never run takes an import with nothing to keep', (t) => {
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);
  const Old = load(OldDir);
  load(NewDir).Transfer.StageImport(Old.Transfer.ReadCurrent());
  const Restarted = load(NewDir);
  const Applied = Restarted.Transfer.ApplyPendingImport();
  assert.equal(Applied.BackupDirectory, null);
  assert.equal(Restarted.Identity.GetIdentityToken(), Old.Identity.GetIdentityToken());
});

test("two imports in the same second do not write over each other's backup", (t) => {
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);
  const Old = load(OldDir);
  load(NewDir).Identity.GetIdentityToken();
  const At = new Date('2026-12-09T21:30:05Z');
  load(NewDir).Transfer.StageImport(Old.Transfer.ReadCurrent());
  const First = load(NewDir).Transfer.ApplyPendingImport(At);
  load(NewDir).Transfer.StageImport(Old.Transfer.ReadCurrent());
  const Second = load(NewDir).Transfer.ApplyPendingImport(At);
  assert.notEqual(First.BackupDirectory, Second.BackupDirectory);
  assert.ok(fs.existsSync(First.BackupDirectory));
  assert.ok(fs.existsSync(Second.BackupDirectory));
});

test('an import can be dropped before the restart, and then nothing changes', (t) => {
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);
  const Old = load(OldDir);
  const Fresh = load(NewDir);
  const OwnToken = Fresh.Identity.GetIdentityToken();
  Fresh.Transfer.StageImport(Old.Transfer.ReadCurrent());
  assert.equal(Fresh.Transfer.DiscardPendingImport(), true);
  assert.equal(Fresh.Transfer.DiscardPendingImport(), false);
  assert.equal(Fresh.Transfer.PendingImportFingerprint(), null);

  const Restarted = load(NewDir);
  assert.equal(Restarted.Transfer.ApplyPendingImport(), null);
  assert.equal(Restarted.Identity.GetIdentityToken(), OwnToken);
  assert.equal(fs.existsSync(path.join(NewDir, 'identity-backups')), false);
});

test('an import damaged while it waited is dropped, and the server stays itself', (t) => {
  const NewDir = makeStorage(t);
  const Fresh = load(NewDir);
  const OwnToken = Fresh.Identity.GetIdentityToken();
  const OwnFingerprint = Fresh.Secure.GetFingerprint();
  for (const Text of ['{ not json', '{}', JSON.stringify({ Identity: { Token: 'x' } })]) {
    fs.writeFileSync(file(NewDir, PENDING), Text);
    const Restarted = load(NewDir);
    assert.equal(Restarted.Transfer.ApplyPendingImport(), null);
    assert.equal(fs.existsSync(file(NewDir, PENDING)), false);
    assert.equal(Restarted.Identity.GetIdentityToken(), OwnToken);
    assert.equal(Restarted.Secure.GetFingerprint(), OwnFingerprint);
    assert.ok(Restarted.logs.some((Entry) => Entry[0] === 'error'));
  }
  assert.equal(fs.existsSync(path.join(NewDir, 'identity-backups')), false);
});

test('only a whole identity can be set aside', (t) => {
  const NewDir = makeStorage(t);
  const Fresh = load(NewDir);
  const Payload = Fresh.Transfer.ReadCurrent();
  assert.throws(() =>
    Fresh.Transfer.StageImport({ ...Payload, Tls: { ...Payload.Tls, PrivateKey: 'x' } })
  );
  assert.equal(fs.existsSync(file(NewDir, PENDING)), false);
});

test('importing the identity a server already has changes nothing clients can see', (t) => {
  const Dir = makeStorage(t);
  const Server = load(Dir);
  Server.Secure.TrustClientKey('client-a', KEY_A);
  const Before = Server.Transfer.ReadCurrent();
  Server.Transfer.StageImport(Before);
  const Restarted = load(Dir);
  assert.ok(Restarted.Transfer.ApplyPendingImport());
  assert.deepEqual(Restarted.Transfer.ReadCurrent(), Before);
});
