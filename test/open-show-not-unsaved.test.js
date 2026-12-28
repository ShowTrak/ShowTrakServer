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

test('loading the monitors of a show just opened is not an edit', async (t) => {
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

  // A show with a check stored under a method's former name.
  await DB.Run("INSERT INTO MonitoringTargets (Nickname, Method, Timestamp) VALUES ('Mac', '', 1)");
  await DB.Run(
    "INSERT INTO MonitoringChecks (TargetID, Name, Address, Method, Timestamp) VALUES (1, 'QLab', '127.0.0.1', 'qlab-workspace', 1)"
  );
  const File = path.join(Dir, 'Show.ShowTrak');
  assert.equal((await DB.SnapshotTo(File))[0], null);

  assert.equal((await DB.ReplaceWithFile(File))[0], null);
  DB.MarkClean();
  await Monitors.Reload();

  const [, List] = await Monitors.GetAll();
  assert.equal(List[0].Checks[0].Method, 'qlab5', 'the former name is still replaced');
  assert.equal(await DB.HasUnsavedChanges(), false);
  await DB.Shutdown();
});
