const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { makeUnreadable } = require('../test-support/unreadable-file');
const Format = require('../dist/Modules/IdentityTransfer/format');

// Moving a server to another machine, against real temporary folders: each
// folder is one installation's Storage, and each load() is that installation
// starting up (nothing remembered from before but what is on disk).

const DIST = path.join(__dirname, '..', 'dist', 'Modules');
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
  const Exported = Format.WriteIdentityFile(Old.Transfer.ReadCurrent(), {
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

  Fresh.Transfer.StageImport(Format.ReadIdentityFile(Exported).Payload);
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

const SETTINGS = 'install-settings.json';
const settings = (Dir) => JSON.parse(fs.readFileSync(file(Dir, SETTINGS), 'utf8'));

test('the Client Encryption setting comes across with the identity', (t) => {
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);
  const Old = load(OldDir);
  // The new machine has settings of its own, one of them this one.
  fs.writeFileSync(
    file(NewDir, SETTINGS),
    JSON.stringify({ CLIENT_ENCRYPTION: 'Preferred', SERVER_PORT: 3000 })
  );
  const Fresh = load(NewDir);
  Fresh.Identity.GetIdentityToken();

  const Exported = Old.Transfer.ReadCurrent('Required');
  assert.equal(Exported.ClientEncryption, 'Required');
  Fresh.Transfer.StageImport(Exported);
  // Not before the restart: the running server is still as it was set.
  assert.equal(settings(NewDir).CLIENT_ENCRYPTION, 'Preferred');
  assert.equal(Fresh.Transfer.PendingImportClientEncryption(), 'Required');

  const Restarted = load(NewDir);
  const Applied = Restarted.Transfer.ApplyPendingImport(new Date('2026-12-09T22:00:00Z'));
  assert.equal(Applied.ClientEncryption, 'Required');
  // Every other install setting is left alone.
  assert.deepEqual(settings(NewDir), { CLIENT_ENCRYPTION: 'Required', SERVER_PORT: 3000 });
  // What it was is kept with the identity it replaced.
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(Applied.BackupDirectory, SETTINGS), 'utf8'))
      .CLIENT_ENCRYPTION,
    'Preferred'
  );
  assert.ok(
    Restarted.logs.some(
      (Line) => /Client Encryption is Required/.test(Line[1]) && /was Preferred/.test(Line[1])
    )
  );
});

test('a machine with no settings yet gets the setting too, and Off is carried like the rest', (t) => {
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);
  const Old = load(OldDir);
  load(NewDir).Transfer.StageImport(Old.Transfer.ReadCurrent('Off'));
  assert.equal(fs.existsSync(file(NewDir, SETTINGS)), false);
  const Applied = load(NewDir).Transfer.ApplyPendingImport();
  assert.equal(Applied.ClientEncryption, 'Off');
  assert.deepEqual(settings(NewDir), { CLIENT_ENCRYPTION: 'Off' });
});

test('an identity that carries no setting leaves the one here alone', (t) => {
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);
  const Old = load(OldDir);
  fs.writeFileSync(file(NewDir, SETTINGS), JSON.stringify({ CLIENT_ENCRYPTION: 'Required' }));
  const Exported = Old.Transfer.ReadCurrent();
  assert.equal(Exported.ClientEncryption, null);
  load(NewDir).Transfer.StageImport(Exported);
  assert.equal(load(NewDir).Transfer.PendingImportClientEncryption(), null);
  const Applied = load(NewDir).Transfer.ApplyPendingImport();
  assert.equal(Applied.ClientEncryption, null);
  assert.deepEqual(settings(NewDir), { CLIENT_ENCRYPTION: 'Required' });
});

test('a settings file that cannot be read does not stop the import', (t) => {
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);
  const Old = load(OldDir);
  fs.writeFileSync(file(NewDir, SETTINGS), '{ not json');
  load(NewDir).Transfer.StageImport(Old.Transfer.ReadCurrent('Required'));
  const Applied = load(NewDir).Transfer.ApplyPendingImport();
  assert.equal(Applied.Fingerprint, Old.Secure.GetFingerprint());
  assert.deepEqual(settings(NewDir), { CLIENT_ENCRYPTION: 'Required' });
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

test('settings that cannot be read just now are not lost to an import: it waits for the next start', (t) => {
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);
  load(NewDir).Transfer.StageImport(load(OldDir).Transfer.ReadCurrent('Required'));
  const Own = { CLIENT_ENCRYPTION: 'Preferred', SERVER_PORT: 3000 };
  fs.writeFileSync(file(NewDir, SETTINGS), JSON.stringify(Own));
  const Busy = makeUnreadable(t, file(NewDir, SETTINGS));
  assert.equal(load(NewDir).Transfer.ApplyPendingImport(), null);
  Busy.readable();
  assert.deepEqual(settings(NewDir), Own);

  assert.equal(load(NewDir).Transfer.ApplyPendingImport().ClientEncryption, 'Required');
  assert.deepEqual(settings(NewDir), { CLIENT_ENCRYPTION: 'Required', SERVER_PORT: 3000 });
});

const SDK = { ApiKey: 'n'.repeat(48), Enabled: false };

test('the SDK API key and its switch come across with the identity, after the restart', (t) => {
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);
  const Own = { SDK_API_KEY: 'own-key', SDK_API_ENABLED: true, CLIENT_ENCRYPTION: 'Off' };
  fs.writeFileSync(file(NewDir, SETTINGS), JSON.stringify(Own));
  const Exported = Format.WriteIdentityFile(load(OldDir).Transfer.ReadCurrent('Required', SDK), {
    ExportedAt: Date.now(),
    ExportedFrom: 'OLD',
    ServerVersion: '3.38.1',
  });
  load(NewDir).Transfer.StageImport(Format.ReadIdentityFile(Exported).Payload);
  // Integrations connected to the running server are connected on its own key.
  assert.deepEqual(settings(NewDir), Own);

  const Restarted = load(NewDir);
  const Applied = Restarted.Transfer.ApplyPendingImport();
  assert.deepEqual(settings(NewDir), {
    SDK_API_KEY: SDK.ApiKey,
    SDK_API_ENABLED: false,
    CLIENT_ENCRYPTION: 'Required',
  });
  const Kept = JSON.parse(fs.readFileSync(path.join(Applied.BackupDirectory, SETTINGS), 'utf8'));
  assert.equal(Kept.SDK_API_KEY, 'own-key');
  // The log is what an operator sends when asked.
  assert.equal(JSON.stringify(Restarted.logs).includes(SDK.ApiKey), false);
});

test('an identity file from an older server leaves the SDK API key here alone', (t) => {
  const NewDir = makeStorage(t);
  const Own = { SDK_API_KEY: 'own-key', SDK_API_ENABLED: false };
  fs.writeFileSync(file(NewDir, SETTINGS), JSON.stringify(Own));
  load(NewDir).Transfer.StageImport(load(makeStorage(t)).Transfer.ReadCurrent('Off'));
  assert.ok(load(NewDir).Transfer.ApplyPendingImport());
  assert.deepEqual(settings(NewDir), { ...Own, CLIENT_ENCRYPTION: 'Off' });
});

test('a server that had no SDK API key does not take away the one here', (t) => {
  const NewDir = makeStorage(t);
  fs.writeFileSync(file(NewDir, SETTINGS), JSON.stringify({ SDK_API_KEY: 'own-key' }));
  const Payload = load(makeStorage(t)).Transfer.ReadCurrent(null, { ApiKey: '', Enabled: true });
  load(NewDir).Transfer.StageImport(Payload);
  assert.ok(load(NewDir).Transfer.ApplyPendingImport());
  assert.deepEqual(settings(NewDir), { SDK_API_KEY: 'own-key', SDK_API_ENABLED: true });
});

test('paired ShowTrak Remote devices move with the server, and an older file leaves them alone', (t) => {
  const Devices = (Dir) => JSON.parse(fs.readFileSync(file(Dir, 'remote-devices.json'), 'utf8'));
  const Device = {
    DeviceID: 'device-1',
    TokenHash: 'c'.repeat(64),
    DeviceName: 'iPad',
    Platform: 'ios',
    PairedAt: 1,
    LastSeenAt: 2,
  };
  const Export = (Payload) =>
    Format.ReadIdentityFile(
      Format.WriteIdentityFile(Payload, { ExportedAt: 1, ExportedFrom: 'OLD', ServerVersion: '1' })
    ).Payload;
  const OldDir = makeStorage(t);
  const NewDir = makeStorage(t);
  const Older = Export(load(OldDir).Transfer.ReadCurrent());
  fs.writeFileSync(file(OldDir, 'remote-devices.json'), JSON.stringify([Device]));
  const Whole = Export(load(OldDir).Transfer.ReadCurrent());

  const New = load(NewDir);
  New.Transfer.StageImport(Whole);
  assert.ok(load(NewDir).Transfer.ApplyPendingImport());
  assert.deepEqual(Devices(NewDir), [Device]);

  assert.equal(Older.RemoteDevices, null);
  New.Transfer.StageImport(Older);
  assert.ok(load(NewDir).Transfer.ApplyPendingImport());
  assert.deepEqual(Devices(NewDir), [Device]);
});
