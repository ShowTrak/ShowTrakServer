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
    value: { ipcMain: { handle() {} }, app: { relaunch: () => lifecycle.push('relaunch') } },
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
    match: matchesModule('../shutdown-coordinator'),
    value: { handleRpcShutdown: async (Confirmed) => lifecycle.push(`shutdown:${Confirmed}`) },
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

const PASSPHRASE = 'the passphrase for this test';
const call = (Channel, ...Args) => GetHandler(Channel)(null, ...Args);
const exportPath = () => state.saveDialog.filePath;
const pendingPath = path.join(Storage, 'server-identity-import.json');

test.beforeEach(() => {
  state.saveDialog = { canceled: false, filePath: path.join(Outside, 'export.ShowTrakIdentity') };
  state.openDialog = {
    canceled: false,
    filePaths: [path.join(Outside, 'export.ShowTrakIdentity')],
  };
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
  });
});

test('export writes an encrypted file where the operator chose, and records it', async () => {
  SecureTransport.TrustClientKey('client-a', 'a'.repeat(64));
  const [Err, Result] = await call('ServerIdentity:Export', PASSPHRASE);
  assert.equal(Err, null);
  assert.deepEqual(Result, {
    FilePath: exportPath(),
    Fingerprint: SecureTransport.GetFingerprint(),
    ClientKeyCount: 1,
  });
  const Text = fs.readFileSync(exportPath(), 'utf8');
  assert.equal(JSON.parse(Text).Format, 'ShowTrakServerIdentity');
  assert.equal(Text.includes(ServerIdentity.GetIdentityToken()), false);
  assert.equal(Text.includes(SecureTransport.GetIdentity().PrivateKey.split('\n')[1]), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(exportPath()).mode & 0o777, 0o600);

  // Offered under a name that says which machine it is of.
  assert.match(saveDialogArgs[0][1], /^ShowTrak Server Identity - .+\.ShowTrakIdentity$/);
  assert.equal(audit.length, 1);
  assert.equal(
    PlainText(audit[0].Summary),
    'Exported the server identity to export.ShowTrakIdentity'
  );
});

test('the passphrase goes nowhere but into the encryption', async () => {
  await call('ServerIdentity:Export', PASSPHRASE);
  await call('ServerIdentity:PickImport');
  await call('ServerIdentity:Import', 'a wrong passphrase');
  await call('ServerIdentity:Import', PASSPHRASE);
  const Everything = JSON.stringify([audit, logged]) + fs.readFileSync(exportPath(), 'utf8');
  assert.equal(Everything.includes(PASSPHRASE), false);
  assert.equal(Everything.includes('a wrong passphrase'), false);
  assert.equal(fs.readFileSync(pendingPath, 'utf8').includes(PASSPHRASE), false);
});

test('export refuses a passphrase too short to protect anything, before asking where to save', async () => {
  for (const Passphrase of ['short', '', undefined, 12345678, { length: 20 }]) {
    const [Err, Result] = await call('ServerIdentity:Export', Passphrase);
    assert.match(String(Err), /at least 8 characters|Invalid request/);
    assert.equal(Result, null);
  }
  assert.equal(saveDialogArgs.length, 0);
  assert.equal(fs.existsSync(exportPath()), false);
});

test('backing out of the save picker exports nothing', async () => {
  state.saveDialog = { canceled: true, filePath: undefined };
  assert.deepEqual(await call('ServerIdentity:Export', PASSPHRASE), ['Cancelled By User', null]);
  assert.equal(audit.length, 0);
});

test('a file that cannot be written is an error, not a success', async () => {
  state.saveDialog = { canceled: false, filePath: path.join(Outside, 'no-such-folder', 'x') };
  const [Err, Result] = await call('ServerIdentity:Export', PASSPHRASE);
  assert.ok(Err);
  assert.equal(Result, null);
  assert.equal(audit.length, 0);
});

test('picking a file says what it is without its passphrase', async () => {
  await call('ServerIdentity:Export', PASSPHRASE);
  const [Err, Info] = await call('ServerIdentity:PickImport');
  assert.equal(Err, null);
  assert.equal(Info.FileName, 'export.ShowTrakIdentity');
  assert.equal(Info.ExportedFrom, os.hostname());
  assert.equal(Info.Fingerprint, SecureTransport.GetFingerprint());
  assert.equal(Info.IsCurrent, true);
  assert.equal(typeof Info.ExportedAt, 'number');
  assert.equal(typeof Info.ClientKeyCount, 'number');
  assert.match(Info.ServerVersion, /^\d+\.\d+\.\d+/);
});

test('picking something that is not an identity file says so', async () => {
  fs.writeFileSync(exportPath(), 'just some text');
  assert.deepEqual(await call('ServerIdentity:PickImport'), [
    'This is not a ShowTrak Server identity file.',
    null,
  ]);
  // And there is then nothing to import.
  assert.deepEqual(await call('ServerIdentity:Import', PASSPHRASE), [
    'Choose an identity file first.',
    null,
  ]);
});

test('backing out of the open picker imports nothing', async () => {
  state.openDialog = { canceled: true, filePaths: [] };
  assert.deepEqual(await call('ServerIdentity:PickImport'), ['Cancelled By User', null]);
});

test('a wrong passphrase imports nothing and can be tried again', async () => {
  await call('ServerIdentity:Export', PASSPHRASE);
  await call('ServerIdentity:PickImport');
  audit.length = 0;
  for (const Wrong of ['not the passphrase', '', undefined, 42]) {
    assert.deepEqual(await call('ServerIdentity:Import', Wrong), [
      'The passphrase is not the one this file was exported with.',
      null,
    ]);
  }
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal(audit.length, 0);

  const [Err, Result] = await call('ServerIdentity:Import', PASSPHRASE);
  assert.equal(Err, null);
  assert.deepEqual(Result, { Fingerprint: SecureTransport.GetFingerprint() });
});

test('an import waits for a restart, is recorded, and stops a second export', async () => {
  await call('ServerIdentity:Export', PASSPHRASE);
  await call('ServerIdentity:PickImport');
  audit.length = 0;
  assert.equal((await call('ServerIdentity:Import', PASSPHRASE))[0], null);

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

  // The picked file is used once.
  assert.deepEqual(await call('ServerIdentity:Import', PASSPHRASE), [
    'Choose an identity file first.',
    null,
  ]);
  const [Err] = await call('ServerIdentity:Export', PASSPHRASE);
  assert.match(String(Err), /waiting for a restart/);
});

test('an import can be discarded before the restart', async () => {
  await call('ServerIdentity:Export', PASSPHRASE);
  await call('ServerIdentity:PickImport');
  await call('ServerIdentity:Import', PASSPHRASE);
  audit.length = 0;
  assert.deepEqual(await call('ServerIdentity:CancelImport'), [null, true]);
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal(PlainText(audit[0].Summary), 'Discarded the imported server identity');
  // Nothing waiting: nothing to discard, and nothing recorded.
  audit.length = 0;
  assert.deepEqual(await call('ServerIdentity:CancelImport'), [null, false]);
  assert.equal(audit.length, 0);
});

test('cancelling the dialog forgets the picked file', async () => {
  await call('ServerIdentity:Export', PASSPHRASE);
  await call('ServerIdentity:PickImport');
  await call('ServerIdentity:CancelImport');
  assert.deepEqual(await call('ServerIdentity:Import', PASSPHRASE), [
    'Choose an identity file first.',
    null,
  ]);
});

test('restart starts the app again through the ordinary shutdown', async () => {
  await call('ServerIdentity:Restart');
  assert.deepEqual(lifecycle, ['relaunch', 'shutdown:true']);
});

test('a file too large to be an identity is not read', async () => {
  fs.writeFileSync(exportPath(), Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
  assert.deepEqual(await call('ServerIdentity:PickImport'), [
    'This is not a ShowTrak Server identity file.',
    null,
  ]);
});
