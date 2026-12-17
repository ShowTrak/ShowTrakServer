// DB schema migrations: version bookkeeping on a fresh database, stopping at a
// failed migration so it is retried, one statement per migration, a migration
// and its version record committing together, migrations run while a show file
// is being opened, and the migration that strips RawData from older show files.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { loadDB } = require('../test-support/db-harness');

test('DB records schema migration versions and keeps a fresh database clean', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  // Every declared migration is recorded (columns pre-exist on a fresh schema,
  // so the PRAGMA probe skips the ALTER but still records the version).
  const schema = require('../dist/Modules/DB/schema');
  const declared = (schema.Migrations || []).map((m) => m.Version).sort((a, b) => a - b);
  assert.ok(declared.length > 0, 'expected declared migrations');
  const [err, rows] = await DB.All('SELECT Version FROM SchemaMigrations ORDER BY Version');
  assert.equal(err, null);
  assert.deepEqual(
    rows.map((r) => r.Version),
    declared
  );

  // Migration bookkeeping must not mark a fresh database as having unsaved changes.
  assert.equal(await DB.HasUnsavedChanges(), false);

  // WithTransaction commits on success and rolls back on throw.
  const [txErr, txValue] = await DB.WithTransaction(async (run) => {
    const [insErr] = await run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Tx', 1]);
    if (insErr) throw insErr;
    return 'committed';
  });
  assert.equal(txErr, null);
  assert.equal(txValue, 'committed');
  const [, committedRow] = await DB.Get('SELECT COUNT(*) AS N FROM Groups WHERE Title = ?', ['Tx']);
  assert.equal(committedRow.N, 1);

  const [rollbackErr] = await DB.WithTransaction(async (run) => {
    await run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Doomed', 2]);
    throw new Error('boom');
  });
  assert.ok(rollbackErr instanceof Error);
  const [, doomedRow] = await DB.Get('SELECT COUNT(*) AS N FROM Groups WHERE Title = ?', [
    'Doomed',
  ]);
  assert.equal(doomedRow.N, 0);

  await DB.Shutdown();
});

// Swap the schema module InitializeSchema requires lazily (after the connection
// opens) for one whose migration list is replaced. Must be called synchronously
// right after loadDB, before the open callback fires.
function withMigrations(migrations) {
  const Module = require('node:module');
  const schemaPath = require.resolve('../dist/Modules/DB/schema');
  const real = require(schemaPath);
  const fake = [...real];
  fake.Migrations = migrations(real.Migrations || []);
  const stub = new Module(schemaPath);
  stub.filename = schemaPath;
  stub.exports = fake;
  stub.loaded = true;
  require.cache[schemaPath] = stub;
  return () => {
    delete require.cache[schemaPath];
  };
}

test('DB stops at the first failed migration so it is retried on the next open', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const schema = require('../dist/Modules/DB/schema');
  const top = Math.max(...schema.Migrations.map((m) => m.Version));

  // First open: top+1 fails, so top+2 must neither run nor be recorded.
  let DB = loadDB(storageDir).Manager;
  let restore = withMigrations((real) => [
    ...real,
    { Version: top + 1, SQL: 'NOT VALID SQL' },
    { Version: top + 2, SQL: 'CREATE TABLE IF NOT EXISTS `MigAfter` (X INTEGER)' },
  ]);
  try {
    await DB.Ready();
  } finally {
    restore();
  }
  let [, maxRow] = await DB.Get('SELECT MAX(Version) AS V FROM SchemaMigrations');
  assert.equal(maxRow.V, top);
  let [, afterTable] = await DB.Get("SELECT name FROM sqlite_master WHERE name = 'MigAfter'");
  assert.equal(afterTable, undefined, 'a migration after the failed one ran');
  await DB.Shutdown();

  // Second open with the migration fixed: both now apply, in order.
  DB = loadDB(storageDir).Manager;
  restore = withMigrations((real) => [
    ...real,
    { Version: top + 1, SQL: 'CREATE TABLE IF NOT EXISTS `MigRetried` (X INTEGER)' },
    { Version: top + 2, SQL: 'CREATE TABLE IF NOT EXISTS `MigAfter` (X INTEGER)' },
  ]);
  try {
    await DB.Ready();
  } finally {
    restore();
  }
  [, maxRow] = await DB.Get('SELECT MAX(Version) AS V FROM SchemaMigrations');
  assert.equal(maxRow.V, top + 2);
  const [, retried] = await DB.Get("SELECT name FROM sqlite_master WHERE name = 'MigRetried'");
  assert.equal(retried.name, 'MigRetried');
  [, afterTable] = await DB.Get("SELECT name FROM sqlite_master WHERE name = 'MigAfter'");
  assert.equal(afterTable.name, 'MigAfter');
  await DB.Shutdown();
});

test('every migration is a single SQL statement', () => {
  // Migrations run through sqlite3's Database#run, which executes only the FIRST
  // statement of a multi-statement string and silently drops the rest. A second
  // statement would look applied (the version is recorded) but never have run.
  const schema = require('../dist/Modules/DB/schema');
  const multi = schema.Migrations.filter(
    (m) =>
      String(m.SQL)
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean).length > 1
  ).map((m) => m.Version);
  assert.deepEqual(multi, [], 'split these into one migration per statement');
});

test('a migration and its version record commit or roll back together', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const schema = require('../dist/Modules/DB/schema');
  const top = Math.max(...schema.Migrations.map((m) => m.Version));

  // A migration whose statement succeeds but whose version then cannot be
  // recorded: it drops the very table the record goes into. Applied separately,
  // the drop would stick and the record would fail; atomically, the failed
  // record rolls the drop back with it.
  const DB = loadDB(storageDir).Manager;
  const restore = withMigrations((real) => [
    ...real,
    { Version: top + 1, SQL: 'DROP TABLE SchemaMigrations' },
  ]);
  try {
    await DB.Ready();
  } finally {
    restore();
  }
  const [, table] = await DB.Get("SELECT name FROM sqlite_master WHERE name = 'SchemaMigrations'");
  assert.equal(table && table.name, 'SchemaMigrations', 'the failed migration was not rolled back');
  const [, maxRow] = await DB.Get('SELECT MAX(Version) AS V FROM SchemaMigrations');
  assert.equal(maxRow.V, top);
  await DB.Shutdown();
});

test('a migration triggered by opening a show file does not deadlock the swap', async () => {
  // ReplaceWithFile holds the exclusive section while it reopens the connection,
  // and reopening runs migrations in transactions. Those must not queue for the
  // section the swap already owns.
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const schema = require('../dist/Modules/DB/schema');
  const top = Math.max(...schema.Migrations.map((m) => m.Version));
  const DB = loadDB(storageDir).Manager;
  await DB.Ready();

  const snapshotPath = path.join(storageDir, 'snap', 'Show.ShowTrak');
  const [snapErr] = await DB.SnapshotTo(snapshotPath);
  assert.equal(snapErr, null);

  const restore = withMigrations((real) => [
    ...real,
    { Version: top + 1, SQL: 'CREATE TABLE IF NOT EXISTS `MigOnSwap` (X INTEGER)' },
  ]);
  try {
    const timedOut = Symbol('timed out');
    let timer;
    const outcome = await Promise.race([
      DB.ReplaceWithFile(snapshotPath),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(timedOut), 5000);
      }),
    ]);
    clearTimeout(timer);
    assert.notEqual(outcome, timedOut, 'ReplaceWithFile deadlocked on a pending migration');
    assert.equal(outcome[0], null);
  } finally {
    restore();
  }
  const [, created] = await DB.Get("SELECT name FROM sqlite_master WHERE name = 'MigOnSwap'");
  assert.equal(created.name, 'MigOnSwap');
  const [, maxRow] = await DB.Get('SELECT MAX(Version) AS V FROM SchemaMigrations');
  assert.equal(maxRow.V, top + 1);
  await DB.Shutdown();
});

test('opening an older show file strips RawData from its alert history', async () => {
  // Rows written before the history projection carried the whole live entity
  // under Context.RawData; migration 60 removes it and keeps the rest.
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();
  const Old = {
    TriggerType: 'CLIENT_OFFLINE',
    EntityName: 'Cab 1',
    RawData: { Big: 'x'.repeat(5000) },
  };
  const Insert =
    'INSERT INTO AlertHistory (RuleID, TriggerType, TriggerSource, Context, Result, Timestamp) VALUES (1, ?, ?, ?, ?, ?)';
  await DB.Run(Insert, ['CLIENT_OFFLINE', 'client', JSON.stringify(Old), '{}', Date.now()]);
  await DB.Run(Insert, ['CLIENT_OFFLINE', 'client', 'not json', '{}', Date.now()]);
  // Make the file look like one saved before migration 60.
  await DB.Run('DELETE FROM SchemaMigrations WHERE Version >= 60');
  const showFile = path.join(storageDir, 'older.ShowTrak');
  const [snapErr] = await DB.SnapshotTo(showFile);
  assert.equal(snapErr, null);

  const [openErr] = await DB.ReplaceWithFile(showFile);
  assert.equal(openErr, null);
  const [, rows] = await DB.All('SELECT Context FROM AlertHistory ORDER BY HistoryID');
  assert.deepEqual(JSON.parse(rows[0].Context), {
    TriggerType: 'CLIENT_OFFLINE',
    EntityName: 'Cab 1',
  });
  // A row that is not JSON is left alone rather than failing the migration.
  assert.equal(rows[1].Context, 'not json');
  // Schema maintenance is not an edit.
  assert.equal(await DB.HasUnsavedChanges(), false);

  await DB.Shutdown();
});
