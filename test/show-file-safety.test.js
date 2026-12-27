// Opening and saving shows on a real database: what is in the open show, and in
// its file, when something goes wrong in between.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const DBPath = path.join(__dirname, '..', 'dist', 'Modules', 'DB', 'index.js');
const noop = () => {};
const logger = new Proxy({}, { get: () => noop });
const Root = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rd-'));
function load(R, Emits = []) {
  const Storage = path.join(R, 'Storage');
  fs.mkdirSync(Storage, { recursive: true });
  const AppData = {
    Manager: {
      GetStorageDirectory: () => Storage,
      GetStateFilePath: () => path.join(R, 'state.json'),
      GetBackupsDirectory: () => path.join(R, 'Backups'),
    },
  };
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'BackupManager', 'index.js'),
    {
      '../Logger': { CreateLogger: () => logger },
      '../AppData': AppData,
      '../Broadcast': { Manager: { emit: (E) => Emits.push(E) } },
    },
    { alsoEvict: [DBPath] }
  );
  return { B: Manager, DB: require(DBPath).Manager, Storage };
}
const titles = async (DB) =>
  ((await DB.All('SELECT Title FROM Groups ORDER BY Title'))[1] || []).map((r) => r.Title);
const add = async (DB, T) =>
  assert.equal((await DB.Run('INSERT INTO Groups (Title, Weight) VALUES (?,1)', [T]))[0], null);
async function twoShows(R) {
  const X = load(R);
  await X.DB.Ready();
  const A = path.join(R, 'A.ShowTrak');
  const Bp = path.join(R, 'B.ShowTrak');
  assert.equal((await X.B.New(Bp))[0], null);
  await add(X.DB, 'FromB');
  assert.equal((await X.B.Save(Bp))[0], null);
  assert.equal((await X.B.New(A))[0], null);
  await add(X.DB, 'FromA');
  assert.equal((await X.B.Save(A))[0], null);
  return { ...X, A, Bp };
}

test('a failed Open leaves the open show as it was (copy fails part way)', async (t) => {
  const R = Root();
  const { B, DB, A, Bp } = await twoShows(R);
  const m = t.mock.method(fs, 'copyFileSync', (S, D) => {
    fs.rmSync(D, { force: true }); // what libuv does with the target of a failed copy
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  });
  const [Err] = await B.Open(Bp);
  m.mock.restore();
  assert.ok(Err);
  assert.equal(B.GetCurrentFilePath(), A);
  const Working = await titles(DB);
  await add(DB, 'Later');
  await B.Save(B.GetCurrentFilePath());
  await DB.ReplaceWithFile(A);
  const Saved = await titles(DB);
  assert.deepEqual({ Working, Saved }, { Working: ['FromA'], Saved: ['FromA', 'Later'] });
});

test('a truncated show file is refused and the open show survives', async () => {
  const R = Root();
  const { B, DB, Bp } = await twoShows(R);
  const Size = fs.statSync(Bp).size;
  fs.truncateSync(Bp, Math.floor(Size / 2));
  const [Err, Out] = await B.RequestOpen(Bp);
  let Accept = null;
  if (Out && Out.Status === 'UpgradeRequired') Accept = await B.AcceptUpgrade();
  assert.deepEqual(
    { Refused: !!Err, Out: Out && Out.Status, Accept, Working: await titles(DB) },
    { Refused: true, Out: null, Accept: null, Working: ['FromA'] }
  );
});

test('accepting the upgrade of a file at the open path opens that file', async () => {
  const R = Root();
  const { B, DB, A, Bp } = await twoShows(R);
  // A colleague saves a different show, from an older version, over the same path.
  await DB.ReplaceWithFile(Bp);
  await DB.Run(
    "INSERT OR REPLACE INTO ShowFileInfo (Key, Value) VALUES ('SavedWithVersion','3.36.0')"
  );
  await DB.SnapshotTo(path.join(R, 'old.ShowTrak'));
  await B.Open(A);
  fs.copyFileSync(path.join(R, 'old.ShowTrak'), A);
  const [, Out] = await B.RequestOpen(A);
  assert.equal(Out.Status, 'UpgradeRequired');
  assert.equal((await B.AcceptUpgrade())[0], null);
  assert.deepEqual(await titles(DB), ['FromB']);
});

test('a show switch whose state.json could not be written does not overwrite the old show', async (t) => {
  const R = Root();
  const { B, DB, A, Bp } = await twoShows(R);
  const Real = fs.writeFileSync;
  const m = t.mock.method(fs, 'writeFileSync', (F, ...X) => {
    if (String(F).includes('state.json'))
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return Real(F, ...X);
  });
  await B.Open(Bp);
  m.mock.restore();
  await DB.Shutdown();
  const N = load(R); // next start
  await N.DB.Ready();
  await N.B.EnsureCurrentFileExists();
  await N.B.CheckCurrentFile();
  const Path = N.B.GetCurrentFilePath();
  await add(N.DB, 'Later');
  if (Path) await N.B.Save(Path);
  await N.DB.ReplaceWithFile(A);
  // An edit made to A itself may be there; what B holds may not.
  const InA = await titles(N.DB);
  assert.ok(InA.includes('FromA') && !InA.includes('FromB'), `A now holds ${InA}`);
});

test('a show file whose second half is zeros (interrupted copy) is refused', async () => {
  const R = Root();
  const { B, DB, Bp } = await twoShows(R);
  const Buf = fs.readFileSync(Bp);
  Buf.fill(0, Math.floor(Buf.length / 8));
  fs.writeFileSync(Bp, Buf);
  const [Err, Out] = await B.RequestOpen(Bp);
  let Accept = null;
  if (Out && Out.Status === 'UpgradeRequired') Accept = await B.AcceptUpgrade();
  assert.deepEqual(
    { Refused: !!Err || !!(Accept && Accept[0]), Working: await titles(DB) },
    { Refused: true, Working: ['FromA'] }
  );
});

// Holds a snapshot until the working data has been replaced, as a slow disk can.
// Given up on after a while: with one at a time the replacement comes later.
function snapshotAfterSwap(DB) {
  const { ReplaceWithFile, SnapshotTo } = DB;
  let Swapped;
  const Swap = new Promise((resolve) => (Swapped = resolve));
  DB.ReplaceWithFile = async (...Args) => {
    const Result = await ReplaceWithFile(...Args);
    Swapped();
    return Result;
  };
  DB.SnapshotTo = async (...Args) => {
    await Promise.race([Swap, new Promise((resolve) => setTimeout(resolve, 2000))]);
    return SnapshotTo(...Args);
  };
}

test('a save already running when another show is opened writes its own show', async () => {
  const { B, DB, A, Bp } = await twoShows(Root());
  await add(DB, 'Edit');
  snapshotAfterSwap(DB);
  const Saving = B.Save(A);
  const [OpenErr] = await B.Open(Bp);
  const [SaveErr] = await Saving;
  assert.deepEqual([OpenErr, SaveErr], [null, null]);
  assert.equal(B.GetCurrentFilePath(), Bp, 'the show that is open is the one saved from here on');
  assert.deepEqual(await titles(DB), ['FromB']);
  await DB.ReplaceWithFile(A);
  assert.deepEqual(await titles(DB), ['Edit', 'FromA']);
  await DB.Shutdown();
});

test('a save asked for while another show is being opened is dropped, and says so', async () => {
  const { B, DB, A, Bp } = await twoShows(Root());
  snapshotAfterSwap(DB);
  const Opening = B.Open(Bp);
  const Saving = B.Save(A);
  assert.equal((await Opening)[0], null);
  assert.equal((await Saving)[0], 'Another show was opened before this one could be saved');
  assert.equal(B.GetCurrentFilePath(), Bp);
  await DB.ReplaceWithFile(A);
  assert.deepEqual(await titles(DB), ['FromA']);
  await DB.Shutdown();
});
