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
