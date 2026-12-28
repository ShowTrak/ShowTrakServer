// The open show must survive what goes wrong around its file: a question that is
// cancelled, a file that is read-only or not there at start, and a new file that
// turns out not to open. On a real database.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { loadWithMocks } = require('../test-support/load-with-mocks');

const DBPath = path.join(__dirname, '..', 'dist', 'Modules', 'DB', 'index.js');
const logger = new Proxy({}, { get: () => () => {} });

function load(R) {
  const Storage = path.join(R, 'Storage');
  fs.mkdirSync(Storage, { recursive: true });
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'BackupManager', 'index.js'),
    {
      '../Logger': { CreateLogger: () => logger },
      '../AppData': {
        Manager: {
          GetStorageDirectory: () => Storage,
          GetStateFilePath: () => path.join(R, 'state.json'),
          GetBackupsDirectory: () => path.join(R, 'Backups'),
        },
      },
      '../Broadcast': { Manager: { emit: () => {} } },
    },
    { alsoEvict: [DBPath] }
  );
  return { B: Manager, DB: require(DBPath).Manager, WorkingFile: path.join(Storage, 'DB.sqlite') };
}
const titles = async (DB) =>
  ((await DB.All('SELECT Title FROM Groups ORDER BY Title'))[1] || []).map((r) => r.Title);
const add = async (DB, T) =>
  assert.equal((await DB.Run('INSERT INTO Groups (Title, Weight) VALUES (?,1)', [T]))[0], null);
const backups = (R) =>
  fs.existsSync(path.join(R, 'Backups')) ? fs.readdirSync(path.join(R, 'Backups')) : [];

function change(File, SQL) {
  const Db = new DatabaseSync(File);
  Db.exec(SQL);
  Db.close();
}

// Show A open with an unsaved group, show B on disk beside it.
async function openA(R, { OlderB = false } = {}) {
  const X = load(R);
  await X.DB.Ready();
  const A = path.join(R, 'A.ShowTrak');
  const Bp = path.join(R, 'B.ShowTrak');
  assert.equal((await X.B.New(Bp))[0], null);
  await add(X.DB, 'FromB');
  assert.equal((await X.B.Save(Bp))[0], null);
  if (OlderB) change(Bp, "UPDATE ShowFileInfo SET Value='3.30.0' WHERE Key='SavedWithVersion'");
  assert.equal((await X.B.New(A))[0], null);
  await add(X.DB, 'FromA');
  assert.equal((await X.B.Save(A))[0], null);
  await add(X.DB, 'Unsaved');
  return { ...X, A, Bp };
}
const root = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kept-'));

test('declining the upgrade of a picked file leaves the open show as it is', async () => {
  // A second load of the same installation, where B counts as picked again.
  const R = root();
  const { B, DB, A, Bp } = await openA(R, { OlderB: true });
  // B was saved by this session, so it is not looked at again for a save; the
  // question is about opening it.
  const [, Outcome] = await B.RequestOpen(Bp);
  assert.equal(Outcome.Status, 'UpgradeRequired');
  assert.equal(B.PendingReplacesShow(), true);

  assert.equal((await B.DeclineUpgrade())[0], null);
  assert.equal(B.GetPendingUpgrade(), null);
  assert.equal(B.GetCurrentFilePath(), A);
  assert.deepEqual(await titles(DB), ['FromA', 'Unsaved']);
  assert.equal(await B.HasUnsavedChanges(), true);
});

test('a new show put where the older picked file is backs that file up first', async () => {
  const R = root();
  const Bp = path.join(R, 'B.ShowTrak');
  const First = await openA(R, { OlderB: true });
  await First.DB.Shutdown();
  const { B, DB } = load(R); // a new session: B has not been written by it
  await DB.Ready();
  await B.EnsureCurrentFileExists();
  await B.RequestOpen(Bp);
  const [Err] = await B.New(Bp);
  assert.equal(Err, null);
  assert.equal(B.GetCurrentFilePath(), Bp);
  assert.equal(backups(R).length, 1);
  assert.match(backups(R)[0], /^B \(v3\.30\.0\)/);
});

test('a read-only show opens with a working database that can be changed and saved elsewhere', async () => {
  const R = root();
  const { B, DB, Bp, A, WorkingFile } = await openA(R);
  fs.chmodSync(Bp, 0o444);
  assert.equal((await B.Open(Bp))[0], null);
  assert.equal(B.GetReadOnlyFileName(), 'B.ShowTrak');
  assert.ok(fs.statSync(WorkingFile).mode & 0o200);
  await add(DB, 'Added');

  const [SaveErr] = await B.Save(Bp);
  assert.match(SaveErr, /^B\.ShowTrak is read-only, so changes can't be saved to it\. Use Save As/);
  assert.equal(B.GetCurrentFilePath(), Bp);

  const C = path.join(R, 'C.ShowTrak');
  assert.equal((await B.Save(C))[0], null);
  assert.equal(B.GetReadOnlyFileName(), null);
  assert.equal((await B.Open(A))[0], null);
  assert.equal((await B.Open(C))[0], null);
  assert.deepEqual(await titles(DB), ['Added', 'FromB']);
});

test('a working database left read-only by an earlier version is writable again', async () => {
  const R = root();
  const First = await openA(R);
  await First.DB.Shutdown();
  fs.chmodSync(First.WorkingFile, 0o444);
  const { DB } = load(R);
  await DB.Ready();
  await add(DB, 'Later');
  assert.deepEqual(await titles(DB), ['FromA', 'Later', 'Unsaved']);
});

test('a show file that is not there at start keeps the working copy until the operator chooses', async () => {
  const R = root();
  const { DB: Old, A } = await openA(R);
  await Old.Shutdown();
  fs.renameSync(A, `${A}.away`);

  const { B, DB } = load(R);
  await DB.Ready();
  assert.deepEqual(await B.EnsureCurrentFileExists(), [null, { Missing: true, FilePath: A }]);
  assert.deepEqual(await titles(DB), ['FromA', 'Unsaved']);
  assert.equal(await B.HasUnsavedWorkingData(), true, 'opening another show must ask');
  // Autosave does not make a new file where the old one was.
  assert.match((await B.Save(A))[0], /A\.ShowTrak could not be found/);
  assert.equal(fs.existsSync(A), false);

  // The drive is back: the same show carries on, unsaved changes included.
  fs.renameSync(`${A}.away`, A);
  assert.deepEqual(await B.ResumeCurrentFile(), [null, true]);
  assert.deepEqual(await titles(DB), ['FromA', 'Unsaved']);
  assert.equal((await B.Save(A))[0], null);
  assert.match((await B.StartEmpty())[0], /is open/, 'only while the file is missing');
});

test('Save As and Start Empty settle a show file that is not there', async () => {
  for (const Choice of ['SaveAs', 'StartEmpty']) {
    const R = root();
    const { DB: Old, A } = await openA(R);
    await Old.Shutdown();
    fs.rmSync(A);
    const { B, DB } = load(R);
    await DB.Ready();
    await B.EnsureCurrentFileExists();
    if (Choice === 'SaveAs') {
      const C = path.join(R, 'C.ShowTrak');
      assert.equal((await B.Save(C))[0], null);
      assert.equal(B.GetCurrentFilePath(), C);
      assert.deepEqual(await titles(DB), ['FromA', 'Unsaved']);
    } else {
      assert.equal((await B.StartEmpty())[0], null);
      assert.equal(B.GetCurrentFilePath(), null);
      assert.deepEqual(await titles(DB), []);
    }
    assert.deepEqual(await B.EnsureCurrentFileExists(), [null, { Missing: false }]);
  }
});

test('a show file whose tables cannot be made goes back to the show that was open', async () => {
  const R = root();
  const { B, DB, A, Bp, WorkingFile } = await openA(R);
  // Passes every check of the file itself; the table cannot be created over an index of its name.
  change(Bp, 'DROP TABLE Variables; CREATE INDEX Variables ON Groups (Title);');
  const [Err] = await B.Open(Bp);
  assert.match(String(Err), /already an index named Variables/);
  assert.equal(B.GetCurrentFilePath(), A);
  assert.deepEqual(await titles(DB), ['FromA', 'Unsaved']);
  assert.equal(await B.HasUnsavedChanges(), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(R, 'state.json'))).CurrentFilePath, A);
  assert.equal(fs.existsSync(`${WorkingFile}.previous`), false);
  assert.equal((await B.Save(A))[0], null);
  await DB.ReplaceWithFile(A);
  assert.deepEqual(await titles(DB), ['FromA', 'Unsaved']);
});

test('a swap cut off by a power cut is undone at the next start', async () => {
  const R = root();
  const { DB: Old, WorkingFile } = await openA(R);
  await Old.Shutdown();
  fs.renameSync(WorkingFile, `${WorkingFile}.previous`);
  const { DB } = load(R);
  await DB.Ready();
  assert.deepEqual(await titles(DB), ['FromA', 'Unsaved']);
});
