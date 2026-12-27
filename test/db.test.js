// The DB module against a real sqlite file in a throwaway directory: schema
// creation, queries and dirty tracking, how transactions queue, nest and roll
// back, SQL errors, shutdown, the connection's pragmas and indexes, and the
// AlertHistory repository. Migrations are in db-migrations.test.js; show-file
// snapshots, opens, resets and compaction in db-show-files.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { Database, OPEN_READONLY } = require('sqlite3');

const { loadDB } = require('../test-support/db-harness');

test('DB initializes schema, runs queries, and tracks dirty state', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  // Schema tables exist after initialization.
  const [tablesErr, tables] = await DB.All(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
  );
  assert.equal(tablesErr, null);
  const names = new Set(tables.map((t) => t.name));
  for (const required of [
    'Groups',
    'Clients',
    'Settings',
    'MonitoringTargets',
    'AlertRules',
    'AlertHistory',
    'CriticalUSBDevices',
    'CriticalApplications',
  ]) {
    assert.equal(names.has(required), true, `expected table ${required}`);
  }

  // A fresh database has no user data and no unsaved changes.
  assert.equal(await DB.HasData(), false);
  assert.equal(await DB.HasUnsavedChanges(), false);

  // The SDK API key the server makes for itself is not user data: a new
  // installation would otherwise be asked to save a show it does not have.
  await DB.RunWithoutDirtyTracking('INSERT INTO Settings (Key, Value) VALUES (?, ?)', [
    'SDK_API_KEY',
    'abc',
  ]);
  assert.equal(await DB.HasData(), false);
  // Any other setting was somebody's choice.
  await DB.RunWithoutDirtyTracking('INSERT INTO Settings (Key, Value) VALUES (?, ?)', [
    'OSC_ENABLED',
    'false',
  ]);
  assert.equal(await DB.HasData(), true);
  await DB.RunWithoutDirtyTracking('DELETE FROM Settings');

  // A write marks the database dirty and is persisted.
  const [insErr, insStmt] = await DB.Run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', [
    'Alpha',
    10,
  ]);
  assert.equal(insErr, null);
  assert.equal(insStmt.changes, 1);
  assert.equal(await DB.HasUnsavedChanges(), true);
  assert.equal(await DB.HasData(), true);

  const [getErr, row] = await DB.Get('SELECT Title FROM Groups WHERE Title = ?', ['Alpha']);
  assert.equal(getErr, null);
  assert.equal(row.Title, 'Alpha');

  // MarkClean resets the unsaved flag.
  DB.MarkClean();
  assert.equal(await DB.HasUnsavedChanges(), false);

  // RunWithoutDirtyTracking does not flip the unsaved flag.
  const [silentErr] = await DB.RunWithoutDirtyTracking(
    'UPDATE Groups SET Weight = ? WHERE Title = ?',
    [99, 'Alpha']
  );
  assert.equal(silentErr, null);
  assert.equal(await DB.HasUnsavedChanges(), false);

  await DB.Shutdown();
});

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

async function countGroups(DB, title) {
  const [, row] = await DB.Get('SELECT COUNT(*) AS N FROM Groups WHERE Title = ?', [title]);
  return row.N;
}

test('DB runs overlapping transactions one at a time instead of failing on BEGIN', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  const order = [];
  const holdFirst = deferred();
  const first = DB.WithTransaction(async (run) => {
    order.push('first:start');
    const [err] = await run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['First', 1]);
    if (err) throw err;
    await holdFirst.promise;
    order.push('first:end');
    return 'first';
  });
  const second = DB.WithTransaction(async (run) => {
    order.push('second:start');
    const [err] = await run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Second', 2]);
    if (err) throw err;
    return 'second';
  });

  await tick();
  assert.deepEqual(order, ['first:start'], 'the second transaction did not wait its turn');
  holdFirst.resolve();

  assert.deepEqual(await first, [null, 'first']);
  assert.deepEqual(await second, [null, 'second']);
  assert.deepEqual(order, ['first:start', 'first:end', 'second:start']);
  assert.equal(await countGroups(DB, 'First'), 1);
  assert.equal(await countGroups(DB, 'Second'), 1);

  await DB.Shutdown();
});

test('DB keeps an outside write out of a transaction that rolls back', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  const inserted = deferred();
  const holdTx = deferred();
  const tx = DB.WithTransaction(async (run) => {
    await run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Doomed', 1]);
    inserted.resolve();
    await holdTx.promise;
    throw new Error('boom');
  });
  await inserted.promise;

  // Issued while the transaction is open: it must wait, not join it.
  let outsideSettled = false;
  const outside = DB.Run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Outsider', 2]).then(
    (result) => {
      outsideSettled = true;
      return result;
    }
  );
  await tick();
  assert.equal(outsideSettled, false, 'the outside write ran inside the open transaction');

  holdTx.resolve();
  const [txErr] = await tx;
  assert.ok(txErr instanceof Error);
  const [outsideErr] = await outside;
  assert.equal(outsideErr, null);

  assert.equal(await countGroups(DB, 'Doomed'), 0);
  assert.equal(await countGroups(DB, 'Outsider'), 1);

  await DB.Shutdown();
});

test('DB lets a transaction read through the manager directly without deadlocking', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  // ReplaceClientUUID reads AlertRules with DB.All inside its transaction. That
  // read belongs to the transaction, so it must bypass the gate (and sees the
  // transaction's own uncommitted write).
  const [err, seen] = await DB.WithTransaction(async (run) => {
    await run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Inner', 1]);
    const [, row] = await DB.Get('SELECT COUNT(*) AS N FROM Groups WHERE Title = ?', ['Inner']);
    const [, rows] = await DB.All('SELECT Title FROM Groups WHERE Title = ?', ['Inner']);
    return [row.N, rows.length];
  });
  assert.equal(err, null);
  assert.deepEqual(seen, [1, 1]);

  // A nested transaction fails fast rather than queueing behind itself.
  const [outerErr, innerResult] = await DB.WithTransaction(async () =>
    DB.WithTransaction(async () => 'never')
  );
  assert.equal(outerErr, null);
  assert.ok(innerResult[0] instanceof Error);

  await DB.Shutdown();
});

test('DB.Shutdown lets an open transaction commit before closing', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  const inserted = deferred();
  const holdTx = deferred();
  const tx = DB.WithTransaction(async (run) => {
    await run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Survivor', 1]);
    inserted.resolve();
    await holdTx.promise;
    const [err] = await run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Late', 2]);
    if (err) throw err;
  });
  await inserted.promise;

  const shutdown = DB.Shutdown();
  // New outside work is refused straight away...
  const [refusedErr] = await DB.Get('SELECT 1');
  assert.match(String(refusedErr && refusedErr.message), /closing/i);
  // ...but the open transaction may still finish and commit.
  holdTx.resolve();
  const [txErr] = await tx;
  assert.equal(txErr, null);
  await shutdown;

  // A queued transaction reaching the front after shutdown is refused.
  const [lateErr] = await DB.WithTransaction(async () => 'never');
  assert.match(String(lateErr && lateErr.message), /closing/i);

  const { Manager: Reopened } = loadDB(storageDir);
  await Reopened.Ready();
  assert.equal(await countGroups(Reopened, 'Survivor'), 1);
  assert.equal(await countGroups(Reopened, 'Late'), 1);
  await Reopened.Shutdown();
});

test('DB.Shutdown lets a database that is still opening finish first', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  // No wait for Ready: this is Quit at the port prompt, straight after launch.
  const { Manager: DB } = loadDB(storageDir);
  await DB.Shutdown();
  await DB.Ready();

  const [err] = await DB.Get('SELECT 1');
  assert.match(String(err && err.message), /closing/i);

  // Nothing was cut off: the file on disk is complete, down to its last migration.
  const { Migrations } = require('../dist/Modules/DB/schema');
  const File = new Database(path.join(storageDir, 'DB.sqlite'), OPEN_READONLY);
  const row = await new Promise((resolve, reject) =>
    File.get('SELECT MAX(Version) AS Version FROM SchemaMigrations', (e, r) =>
      e ? reject(e) : resolve(r)
    )
  );
  await new Promise((resolve) => File.close(resolve));
  assert.equal(row.Version, Math.max(...Migrations.map((M) => M.Version)));
});

test('DB.Shutdown does not wait on a database that could not be opened', async () => {
  // A folder where the file should be: sqlite cannot open it.
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  fs.mkdirSync(path.join(storageDir, 'DB.sqlite'));
  const { Manager: DB } = loadDB(storageDir);
  const ready = assert.rejects(DB.Ready(), /SQLITE_CANTOPEN/);
  await DB.Shutdown();
  await ready;
  const [err] = await DB.Get('SELECT 1');
  assert.match(String(err && err.message), /closing/i);
});

test('DB.Get and DB.All surface SQL errors as tuples', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  const [getErr] = await DB.Get('SELECT * FROM TableThatDoesNotExist');
  assert.ok(getErr instanceof Error);
  const [allErr] = await DB.All('SELECT * FROM TableThatDoesNotExist');
  assert.ok(allErr instanceof Error);
  const [runErr] = await DB.Run('NOT VALID SQL');
  assert.ok(runErr instanceof Error);

  await DB.Shutdown();
});

test('DB rejects queries once shutdown has begun', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  await DB.Shutdown();

  const [err] = await DB.Get('SELECT 1');
  assert.ok(err instanceof Error);
  assert.match(String(err.message), /closing/i);

  // Shutdown is idempotent.
  await DB.Shutdown();
});

test('DB applies the WAL pragma and the declared indexes on open', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  // Connection tuning: WAL is set on every open.
  const [modeErr, modeRow] = await DB.Get('PRAGMA journal_mode');
  assert.equal(modeErr, null);
  assert.equal(String(modeRow.journal_mode).toLowerCase(), 'wal');

  // The performance indexes are created by the migrations.
  const [idxErr, indexes] = await DB.All("SELECT name FROM sqlite_master WHERE type = 'index'");
  assert.equal(idxErr, null);
  const idxNames = new Set(indexes.map((r) => r.name));
  for (const expected of [
    'idx_clients_groupid',
    'idx_monitoringchecks_targetid',
    'idx_alerthistory_ruleid',
    'idx_alerthistory_timestamp',
  ]) {
    assert.equal(idxNames.has(expected), true, `expected index ${expected}`);
  }

  await DB.Shutdown();
});

test('AlertHistory repository prunes to the newest N rows', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  const { CreateAlertHistoryRepository } = require('../dist/Modules/DB/repositories/alert-history');
  const repo = CreateAlertHistoryRepository(DB);

  for (let i = 0; i < 5; i++) {
    const [err] = await repo.Insert({
      RuleID: 1,
      TriggerType: 'CLIENT_OFFLINE',
      TriggerSource: 'client',
      Context: JSON.stringify({ n: i }),
      Result: JSON.stringify({ Actions: [] }),
      Timestamp: 1000 + i,
    });
    assert.equal(err, null);
  }

  let countRow;
  [, countRow] = await DB.Get('SELECT COUNT(*) AS N FROM AlertHistory');
  assert.equal(countRow.N, 5);

  const [pruneErr] = await repo.PruneToMaxRows(2);
  assert.equal(pruneErr, null);

  [, countRow] = await DB.Get('SELECT COUNT(*) AS N FROM AlertHistory');
  assert.equal(countRow.N, 2);

  // The survivors are the two newest inserts (highest HistoryID).
  const [, rows] = await DB.All('SELECT Context FROM AlertHistory ORDER BY HistoryID');
  assert.deepEqual(
    rows.map((r) => JSON.parse(r.Context).n),
    [3, 4]
  );

  // Pruning is inert once the table already fits under the cap.
  const [prune2Err] = await repo.PruneToMaxRows(10);
  assert.equal(prune2Err, null);
  [, countRow] = await DB.Get('SELECT COUNT(*) AS N FROM AlertHistory');
  assert.equal(countRow.N, 2);

  await DB.Shutdown();
});
