// Opening a show, with nothing changed in it, must not leave it with unsaved
// changes: autosave and quitting would write to the file, and with autosave off
// quitting would ask about changes nobody made.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadDB } = require('../test-support/db-harness');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const {
  MONITORING_TARGET_MANAGER_PATH,
} = require('../test-support/monitoring-target-manager-harness');

const quiet = { CreateLogger: () => new Proxy({}, { get: () => () => {} }) };

// The real database in a folder of the test, and the monitors over it.
async function Load(t) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mon-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const { Manager: DB } = loadDB(Dir);
  await DB.Ready();
  const { Manager: Monitors } = loadWithMocks(MONITORING_TARGET_MANAGER_PATH, {
    '../Logger': quiet,
    '../DB': { Manager: DB },
    '../Broadcast': { Manager: { emit: () => {} } },
  });
  t.after(() => Monitors.Shutdown());
  return { Dir, DB, Monitors };
}

// A show file with one check, stored under `Method`, opened as File > Open does.
async function OpenShowWith(t, Method) {
  const { Dir, DB, Monitors } = await Load(t);
  await DB.Run("INSERT INTO MonitoringTargets (Nickname, Method, Timestamp) VALUES ('Mac', '', 1)");
  await DB.Run(
    "INSERT INTO MonitoringChecks (TargetID, Name, Address, Method, Timestamp) VALUES (1, 'QLab', '127.0.0.1', ?, 1)",
    [Method]
  );
  const File = path.join(Dir, 'Show.ShowTrak');
  assert.equal((await DB.SnapshotTo(File))[0], null);

  assert.equal((await DB.ReplaceWithFile(File))[0], null);
  DB.MarkClean();
  await Monitors.Reload();
  const [, List] = await Monitors.GetAll();
  return { DB, Method: List[0].Checks[0].Method };
}

test('loading the monitors of a show just opened is not an edit', async (t) => {
  const { DB, Method } = await OpenShowWith(t, 'qlab5');
  assert.equal(Method, 'qlab5');
  assert.equal(await DB.HasUnsavedChanges(), false);
  await DB.Shutdown();
});

// The file still holds the former name: the next save writes the current one.
test('a show opened with a check under a former method name is converted, and that is an edit', async (t) => {
  const { DB, Method } = await OpenShowWith(t, 'qlab-workspace');
  assert.equal(Method, 'qlab5', 'the former name is replaced');
  assert.equal(await DB.HasUnsavedChanges(), true);
  await DB.Shutdown();
});

// After a crash, a forced shutdown or an update the working data is ahead of the show
// file, and nothing but this says so: without it that work is never written, and the
// next File > Open drops it without a question.
test('at the start of the app the show counts as changed, with nothing to convert', async (t) => {
  const { DB, Monitors } = await Load(t);
  await DB.Run("INSERT INTO MonitoringTargets (Nickname, Method, Timestamp) VALUES ('Mac', '', 1)");
  DB.MarkClean();
  assert.equal(await DB.HasUnsavedChanges(), false);

  await Monitors.Init();
  assert.equal(await DB.HasUnsavedChanges(), true);
  await DB.Shutdown();
});
