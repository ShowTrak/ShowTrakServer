const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installModuleMocks, matchesModule } = require('./helpers/main-mocks');

// Exercises src/main/registrars/identity.ts: File menu > Export / Import Server
// Identity. Only Electron, the file pickers, the audit log and the shutdown are
// stubbed; the identity itself, its encryption and its files are the real ones,
// in a temporary Storage folder.

const Storage = fs.mkdtempSync(path.join(os.tmpdir(), 'st-identity-registrar-'));
const Outside = fs.mkdtempSync(path.join(os.tmpdir(), 'st-identity-export-'));

const state = {
  requested: null,
  saveDialog: { canceled: false, filePath: path.join(Outside, 'export.ShowTrakIdentity') },
  openDialog: { canceled: false, filePaths: [path.join(Outside, 'export.ShowTrakIdentity')] },
};
const audit = [];
const logged = [];
const lifecycle = [];
const saveDialogArgs = [];

const record = (...Args) =>
  logged.push(Args.map((A) => (A instanceof Error ? A.message : String(A))).join(' '));
const loggerStub = {
  CreateLogger: () => ({
    log: record,
    info: record,
    warn: record,
    error: record,
    debug: record,
    success: record,
  }),
};

const restore = installModuleMocks([
  {
    match: matchesModule('electron/main'),
    value: { ipcMain: { handle() {} }, app: {} },
  },
  { match: matchesModule('/Modules/Logger'), value: loggerStub },
  { match: (request) => request === '../Logger', value: loggerStub },
  {
    match: matchesModule('/AppData'),
    value: { Manager: { GetStorageDirectory: () => Storage, Initialize: () => {} } },
  },
  {
    match: matchesModule('/Modules/FileSelectorManager'),
    value: {
      Manager: {
        SaveIdentityDialog: async (...Args) => {
          saveDialogArgs.push(Args);
          return state.saveDialog;
        },
        OpenIdentityDialog: async () => state.openDialog,
      },
    },
  },
  {
    match: matchesModule('../file-associations'),
    value: {
      IdentityFiles: {
        TakeShowFileRequest: () => {
          const Request = state.requested;
          state.requested = null;
          return Request;
        },
      },
    },
  },
  {
    match: matchesModule('../shutdown-coordinator'),
    value: { handleRestart: async () => lifecycle.push('restart') },
  },
  {
    // The real one reads the settings, which need the show database.
    match: matchesModule('/SecureTransport/policy'),
    value: { GetClientEncryptionMode: async () => state.mode },
  },
  {
    match: matchesModule('/Modules/SettingsManager'),
    value: {
      Manager: {
        GetValue: async (Key) => {
          if (state.settings instanceof Error) throw state.settings;
          return state.settings[Key];
        },
      },
    },
  },
  {
    match: matchesModule('/AuditLog/edits'),
    value: { RecordEdit: async (Entry) => audit.push(Entry) },
  },
  {
    match: matchesModule('/Shared/audit-names'),
    value: { AuditStep: async (Run) => Run() },
  },
  { match: matchesModule('/AuditLog/source'), value: { RunWithAuditSource: (_s, Run) => Run() } },
]);
test.after(() => {
  restore();
  fs.rmSync(Storage, { recursive: true, force: true });
  fs.rmSync(Outside, { recursive: true, force: true });
});

const { register } = require('../dist/main/registrars/identity');
const { GetHandler } = require('../dist/main/handler-registry');
const { Manager: SecureTransport } = require('../dist/Modules/SecureTransport');
const { Manager: ServerIdentity } = require('../dist/Modules/ServerIdentity');
const { PlainText } = require('../dist/Modules/AuditLog/message');
register();

const call = (Channel, ...Args) => GetHandler(Channel)(null, ...Args);
const exportPath = () => state.saveDialog.filePath;
const pendingPath = path.join(Storage, 'server-identity-import.json');

test.beforeEach(() => {
  state.saveDialog = { canceled: false, filePath: path.join(Outside, 'export.ShowTrakIdentity') };
  state.openDialog = {
    canceled: false,
    filePaths: [path.join(Outside, 'export.ShowTrakIdentity')],
  };
  state.requested = null;
  state.mode = 'preferred';
  state.settings = { SDK_API_KEY: 'the-sdk-key', SDK_API_ENABLED: true };
  audit.length = 0;
  logged.length = 0;
  lifecycle.length = 0;
  saveDialogArgs.length = 0;
  fs.rmSync(pendingPath, { force: true });
  fs.rmSync(exportPath(), { force: true });
});

test("the state is this server's fingerprint, with nothing waiting", async () => {
  assert.deepEqual(await call('ServerIdentity:GetState'), {
    Fingerprint: SecureTransport.GetFingerprint(),
    PendingImportFingerprint: null,
    ClientEncryption: 'Preferred',
  });
});

test('export writes the identity where the operator chose, and records it', async () => {
  SecureTransport.TrustClientKey('client-a', 'a'.repeat(64));
  const [Err, Result] = await call('ServerIdentity:Export');
  assert.equal(Err, null);
  assert.deepEqual(Result, {
    FilePath: exportPath(),
    Fingerprint: SecureTransport.GetFingerprint(),
    ClientKeyCount: 1,
    ClientEncryption: 'Preferred',
  });
  const File = JSON.parse(fs.readFileSync(exportPath(), 'utf8'));
  assert.equal(File.Format, 'ShowTrakServerIdentity');
  assert.equal(File.Identity.Token, ServerIdentity.GetIdentityToken());
  assert.equal(File.Tls.Certificate, SecureTransport.GetCertificate());
  assert.equal(File.ExportedFrom, os.hostname());
  if (process.platform !== 'win32') assert.equal(fs.statSync(exportPath()).mode & 0o777, 0o600);

  // Offered under this machine's host name, with no dots but the extension's.
  assert.equal(saveDialogArgs[0][0], 'Export Server Identity');
  const Offered = saveDialogArgs[0][1];
  assert.match(Offered, /^[A-Za-z0-9_-]+\.ShowTrakIdentity$/);
  assert.equal(Offered.split('.').length, 2);
  const Short = os
    .hostname()
    .split('.')[0]
    .replace(/[^A-Za-z0-9_-]+/g, '-');
  if (/^[A-Za-z0-9_]/.test(Short)) assert.ok(Offered.startsWith(Short.slice(0, 60)));
  assert.equal(audit.length, 1);
  assert.equal(
    PlainText(audit[0].Summary),
    'Exported the server identity to export.ShowTrakIdentity'
  );
});

test(
  'exporting over an older file still leaves it private to the user',
  { skip: process.platform === 'win32' },
  async () => {
    fs.writeFileSync(exportPath(), 'old', { mode: 0o644 });
    await call('ServerIdentity:Export');
    assert.equal(fs.statSync(exportPath()).mode & 0o777, 0o600);
  }
);

test('the private key is in the file and nowhere else', async () => {
  await call('ServerIdentity:Export');
  await call('ServerIdentity:PickImport');
  await call('ServerIdentity:Import');
  const KeyBody = SecureTransport.GetIdentity().PrivateKey.split('\n')[1];
  assert.equal(JSON.stringify([audit, logged]).includes(KeyBody), false);
});

test('the SDK API key and its switch are in the file, and no log or audit entry has the key', async () => {
  await call('ServerIdentity:Export');
  const File = JSON.parse(fs.readFileSync(exportPath(), 'utf8'));
  assert.deepEqual(File.Sdk, { ApiKey: 'the-sdk-key', Enabled: true });

  state.settings = { SDK_API_KEY: 'another-key', SDK_API_ENABLED: false };
  await call('ServerIdentity:PickImport');
  await call('ServerIdentity:Import');
  const Waiting = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  assert.deepEqual(Waiting.Sdk, { ApiKey: 'the-sdk-key', Enabled: true });
  const Details = audit[1].Details.join('; ');
  assert.match(Details, /SDK API Key changes/);
  assert.match(Details, /SDK Control API changes from Off to On/);
  assert.equal(JSON.stringify([audit, logged]).includes('the-sdk-key'), false);
  assert.equal(JSON.stringify([audit, logged]).includes('another-key'), false);
});

test('an export that cannot read the SDK API key is an error, not a file without it', async () => {
  state.settings = new Error('the settings cannot be read');
  const [Err] = await call('ServerIdentity:Export');
  assert.match(Err, /cannot be read/);
  assert.equal(fs.existsSync(exportPath()), false);
});

test('backing out of the save picker exports nothing', async () => {
  state.saveDialog = { canceled: true, filePath: undefined };
  assert.deepEqual(await call('ServerIdentity:Export'), ['Cancelled By User', null]);
  assert.equal(audit.length, 0);
});

test('a file that cannot be written is an error, not a success', async () => {
  state.saveDialog = { canceled: false, filePath: path.join(Outside, 'no-such-folder', 'x') };
  const [Err, Result] = await call('ServerIdentity:Export');
  assert.ok(Err);
  assert.equal(Result, null);
  assert.equal(audit.length, 0);
});

test('picking a file says what it is before anything is imported', async () => {
  await call('ServerIdentity:Export');
  const [Err, Info] = await call('ServerIdentity:PickImport');
  assert.equal(Err, null);
  assert.equal(Info.FileName, 'export.ShowTrakIdentity');
  assert.equal(Info.ExportedFrom, os.hostname());
  assert.equal(Info.Fingerprint, SecureTransport.GetFingerprint());
  assert.equal(Info.IsCurrent, true);
  assert.equal(typeof Info.ExportedAt, 'number');
  assert.equal(typeof Info.ClientKeyCount, 'number');
  assert.match(Info.ServerVersion, /^\d+\.\d+\.\d+/);
  assert.equal(fs.existsSync(pendingPath), false);
});

test('picking something that is not an identity file says so', async () => {
  fs.writeFileSync(exportPath(), 'just some text');
  assert.deepEqual(await call('ServerIdentity:PickImport'), [
    'This is not a ShowTrak Server identity file.',
    null,
  ]);
  // And there is then nothing to import.
  assert.deepEqual(await call('ServerIdentity:Import'), ['Choose an identity file first.', null]);
});

test('a damaged file is refused when picked, not when imported', async () => {
  await call('ServerIdentity:Export');
  const File = JSON.parse(fs.readFileSync(exportPath(), 'utf8'));
  fs.writeFileSync(
    exportPath(),
    JSON.stringify({ ...File, Tls: { ...File.Tls, PrivateKey: 'x' } })
  );
  assert.deepEqual(await call('ServerIdentity:PickImport'), [
    'This identity file is damaged and cannot be used.',
    null,
  ]);
  assert.deepEqual(await call('ServerIdentity:Import'), ['Choose an identity file first.', null]);
});

test('backing out of the open picker imports nothing', async () => {
  state.openDialog = { canceled: true, filePaths: [] };
  assert.deepEqual(await call('ServerIdentity:PickImport'), ['Cancelled By User', null]);
});

test('a file opened from the operating system is chosen without the picker', async () => {
  await call('ServerIdentity:Export');
  // Nothing waiting: nothing to show.
  assert.deepEqual(await call('ServerIdentity:TakeRequested'), [null, null]);

  state.requested = { FilePath: exportPath(), Source: 'Launch' };
  state.openDialog = { canceled: true, filePaths: [] };
  const [Err, Info] = await call('ServerIdentity:TakeRequested');
  assert.equal(Err, null);
  assert.equal(Info.FileName, 'export.ShowTrakIdentity');
  assert.equal(Info.Fingerprint, SecureTransport.GetFingerprint());
  // Taken once.
  assert.deepEqual(await call('ServerIdentity:TakeRequested'), [null, null]);
  // Shown, not imported: that still takes the operator saying so.
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal((await call('ServerIdentity:Import'))[0], null);
  assert.ok(fs.existsSync(pendingPath));
});

test('a file opened from the operating system that is not an identity says so', async () => {
  const Bad = path.join(Outside, 'bad.ShowTrakIdentity');
  fs.writeFileSync(Bad, '{}');
  state.requested = { FilePath: Bad, Source: 'Running' };
  assert.deepEqual(await call('ServerIdentity:TakeRequested'), [
    'This is not a ShowTrak Server identity file.',
    null,
  ]);
  state.requested = { FilePath: path.join(Outside, 'gone.ShowTrakIdentity'), Source: 'Running' };
  const [Err, Info] = await call('ServerIdentity:TakeRequested');
  assert.ok(Err);
  assert.equal(Info, null);
});

test('an import waits for a restart, is recorded, and stops a second export', async () => {
  await call('ServerIdentity:Export');
  await call('ServerIdentity:PickImport');
  audit.length = 0;
  const [Err, Result] = await call('ServerIdentity:Import');
  assert.equal(Err, null);
  assert.deepEqual(Result, {
    Fingerprint: SecureTransport.GetFingerprint(),
    ClientEncryption: 'Preferred',
  });

  assert.ok(fs.existsSync(pendingPath));
  assert.equal(
    (await call('ServerIdentity:GetState')).PendingImportFingerprint,
    SecureTransport.GetFingerprint()
  );
  assert.equal(audit.length, 1);
  assert.equal(
    PlainText(audit[0].Summary),
    'Imported a server identity from export.ShowTrakIdentity'
  );
  assert.ok(audit[0].Details.includes('In use after a restart'));

  // The chosen file is used once.
  assert.deepEqual(await call('ServerIdentity:Import'), ['Choose an identity file first.', null]);
  const [ExportErr] = await call('ServerIdentity:Export');
  assert.match(String(ExportErr), /waiting for a restart/);
});

test('the Client Encryption setting is exported, shown before importing, and recorded', async () => {
  // Exported from a server set to Required.
  state.mode = 'required';
  const [, Exported] = await call('ServerIdentity:Export');
  assert.equal(Exported.ClientEncryption, 'Required');
  assert.equal(JSON.parse(fs.readFileSync(exportPath(), 'utf8')).ClientEncryption, 'Required');
  assert.ok(audit[0].Details.includes('Client Encryption Required'));
  assert.equal((await call('ServerIdentity:GetState')).ClientEncryption, 'Required');

  // Opened on a server that is on Preferred: both are said, so the dialog can
  // say what importing changes.
  state.mode = 'preferred';
  const [, Info] = await call('ServerIdentity:PickImport');
  assert.equal(Info.ClientEncryption, 'Required');
  assert.equal(Info.CurrentClientEncryption, 'Preferred');
  audit.length = 0;
  const [, Result] = await call('ServerIdentity:Import');
  assert.equal(Result.ClientEncryption, 'Required');
  assert.ok(audit[0].Details.includes('Client Encryption changes from Preferred to Required'));
  await call('ServerIdentity:CancelImport');

  // The same on both: said as staying.
  state.mode = 'required';
  await call('ServerIdentity:PickImport');
  audit.length = 0;
  await call('ServerIdentity:Import');
  assert.ok(audit[0].Details.includes('Client Encryption stays Required'));
});

test('a file from before the setting was carried says nothing about it', async () => {
  await call('ServerIdentity:Export');
  const File = JSON.parse(fs.readFileSync(exportPath(), 'utf8'));
  delete File.ClientEncryption;
  fs.writeFileSync(exportPath(), JSON.stringify(File));
  const [Err, Info] = await call('ServerIdentity:PickImport');
  assert.equal(Err, null);
  assert.equal(Info.ClientEncryption, null);
  audit.length = 0;
  const [, Result] = await call('ServerIdentity:Import');
  assert.equal(Result.ClientEncryption, null);
  assert.equal(
    audit[0].Details.some((Line) => /Client Encryption/.test(Line)),
    false
  );
});

test('an import can be discarded before the restart', async () => {
  await call('ServerIdentity:Export');
  await call('ServerIdentity:PickImport');
  await call('ServerIdentity:Import');
  audit.length = 0;
  assert.deepEqual(await call('ServerIdentity:CancelImport'), [null, true]);
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal(PlainText(audit[0].Summary), 'Discarded the imported server identity');
  // Nothing waiting: nothing to discard, and nothing recorded.
  audit.length = 0;
  assert.deepEqual(await call('ServerIdentity:CancelImport'), [null, false]);
  assert.equal(audit.length, 0);
});

test('cancelling the dialog forgets the chosen file', async () => {
  await call('ServerIdentity:Export');
  await call('ServerIdentity:PickImport');
  await call('ServerIdentity:CancelImport');
  assert.deepEqual(await call('ServerIdentity:Import'), ['Choose an identity file first.', null]);
});

test('restart goes through the shutdown coordinator', async () => {
  await call('ServerIdentity:Restart');
  assert.deepEqual(lifecycle, ['restart']);
});

test('a file too large to be an identity is not read', async () => {
  fs.writeFileSync(exportPath(), Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
  assert.deepEqual(await call('ServerIdentity:PickImport'), [
    'This is not a ShowTrak Server identity file.',
    null,
  ]);
});
