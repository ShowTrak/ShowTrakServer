// DB show files: SnapshotTo (including its retry on a busy file and clean-up on
// a hard failure), opening a file with ReplaceWithFile, ResetToEmpty, and
// compacting a fragmented working database.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { loadDB } = require('../test-support/db-harness');

test('DB.SnapshotTo creates a portable file that ReplaceWithFile can open', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  await DB.Run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Saved', 5]);

  const snapshotPath = path.join(storageDir, 'snap', 'Show.ShowTrak');
  const [snapErr, snapTarget] = await DB.SnapshotTo(snapshotPath);
  assert.equal(snapErr, null);
  assert.equal(snapTarget, snapshotPath);
  assert.equal(fs.existsSync(snapshotPath), true);

  // Mutate the working database, then re-open the snapshot to confirm the swap.
  await DB.Run('DELETE FROM Groups');
  assert.equal(await DB.HasData(), false);

  const [replaceErr, replacePath] = await DB.ReplaceWithFile(snapshotPath);
  assert.equal(replaceErr, null);
  assert.ok(String(replacePath).endsWith('DB.sqlite'));
  await DB.Ready();

  const [, rows] = await DB.All('SELECT Title FROM Groups');
  assert.deepEqual(
    rows.map((r) => r.Title),
    ['Saved']
  );

  await DB.Shutdown();
});

test('DB.SnapshotTo retries a save the OS reports as busy (Windows file locks)', async (t) => {
  // Antivirus or a sync client briefly holding the show file open makes the
  // rename over it fail with EBUSY/EPERM on Windows; that must not fail a save.
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();
  const snapshotPath = path.join(storageDir, 'Show.ShowTrak');

  const RealRename = fs.promises.rename;
  let Attempts = 0;
  t.mock.method(fs.promises, 'rename', async (From, To) => {
    Attempts++;
    if (Attempts <= 2) {
      throw Object.assign(new Error('resource busy or locked'), {
        code: Attempts === 1 ? 'EBUSY' : 'EPERM',
      });
    }
    return RealRename.call(fs.promises, From, To);
  });

  const [snapErr] = await DB.SnapshotTo(snapshotPath);
  assert.equal(snapErr, null);
  assert.equal(Attempts, 3);
  assert.equal(fs.existsSync(snapshotPath), true);
  await DB.Shutdown();
});

test('an edit made while a save is being moved into place keeps the show unsaved', async (t) => {
  // The snapshot is taken before the rename, so an edit landing during it is
  // not in the file; MarkClean after the save must not hide it from autosave.
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();
  const snapshotPath = path.join(storageDir, 'Show.ShowTrak');

  const RealRename = fs.promises.rename;
  let EditDuringRename = true;
  t.mock.method(fs.promises, 'rename', async (From, To) => {
    if (EditDuringRename) {
      await DB.Run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Late', 1]);
    }
    return RealRename.call(fs.promises, From, To);
  });

  const [snapErr] = await DB.SnapshotTo(snapshotPath);
  assert.equal(snapErr, null);
  DB.MarkClean();
  assert.equal(await DB.HasUnsavedChanges(), true, 'the late edit still needs saving');

  // A save with no edit during it leaves the show clean.
  EditDuringRename = false;
  const [againErr] = await DB.SnapshotTo(snapshotPath);
  assert.equal(againErr, null);
  DB.MarkClean();
  assert.equal(await DB.HasUnsavedChanges(), false);

  // MarkClean outside a save (Open, New) always clears.
  await DB.Run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Edit', 2]);
  DB.MarkClean();
  assert.equal(await DB.HasUnsavedChanges(), false);
  await DB.Shutdown();
});

test('DB.SnapshotTo fails at once on a non-transient error and removes its temp file', async (t) => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();
  const snapshotPath = path.join(storageDir, 'Show.ShowTrak');

  let Attempts = 0;
  t.mock.method(fs.promises, 'rename', async () => {
    Attempts++;
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  });

  const [snapErr] = await DB.SnapshotTo(snapshotPath);
  assert.ok(snapErr);
  assert.equal(Attempts, 1);
  assert.equal(fs.existsSync(snapshotPath), false);
  assert.deepEqual(
    fs.readdirSync(storageDir).filter((F) => F.includes('.snapshot-')),
    [],
    'temp snapshot cleaned up'
  );
  await DB.Shutdown();
});

test('DB.ReplaceWithFile rejects files that are not ShowTrak databases', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  const bogus = path.join(storageDir, 'not-a-db.ShowTrak');
  fs.writeFileSync(bogus, 'this is plain text, not sqlite');

  const [err] = await DB.ReplaceWithFile(bogus);
  assert.ok(err instanceof Error);
  assert.match(String(err.message), /not a valid ShowTrak file/i);

  // The working database is still usable after a rejected open.
  await DB.Ready();
  const [, rows] = await DB.All('SELECT * FROM Groups');
  assert.deepEqual(rows, []);

  await DB.Shutdown();
});

test('DB.ResetToEmpty wipes the working database', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  await DB.Run('INSERT INTO Groups (Title, Weight) VALUES (?, ?)', ['Temp', 1]);
  assert.equal(await DB.HasData(), true);

  const [resetErr] = await DB.ResetToEmpty();
  assert.equal(resetErr, null);
  await DB.Ready();

  assert.equal(await DB.HasData(), false);
  assert.equal(await DB.HasUnsavedChanges(), false);

  await DB.Shutdown();
});

test('DB.CompactIfFragmented vacuums only a mostly-free working database', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-db-'));
  const { Manager: DB } = loadDB(storageDir);
  await DB.Ready();

  // A fresh database has nothing worth reclaiming.
  assert.deepEqual(await DB.CompactIfFragmented({ MinFreeBytes: 0 }), [null, false]);

  const Payload = 'x'.repeat(4000);
  await DB.WithTransaction(async (run) => {
    for (let i = 0; i < 500; i++) {
      await run(
        'INSERT INTO AlertHistory (RuleID, TriggerType, TriggerSource, Context, Result, Timestamp) VALUES (1, ?, ?, ?, ?, ?)',
        ['CLIENT_OFFLINE', 'client', Payload, '{}', i]
      );
    }
  });
  await DB.RunWithoutDirtyTracking('DELETE FROM AlertHistory');
  DB.MarkClean();
  const PageCount = async () => (await DB.Get('PRAGMA page_count'))[1].page_count;
  const Before = await PageCount();

  // Below the byte floor it is left alone, whatever the ratio.
  assert.deepEqual(await DB.CompactIfFragmented({ MinFreeBytes: 1024 * 1024 * 1024 }), [
    null,
    false,
  ]);

  // A statement issued while the VACUUM holds the connection waits for it.
  const Compacting = DB.CompactIfFragmented({ MinFreeBytes: 0 });
  const Reading = DB.Get('SELECT COUNT(*) AS N FROM AlertHistory');
  assert.deepEqual(await Compacting, [null, true]);
  assert.deepEqual(await Reading, [null, { N: 0 }]);
  assert.ok((await PageCount()) < Before / 4, 'the free pages were given back');
  // The working file is not the show: compacting it is not an edit.
  assert.equal(await DB.HasUnsavedChanges(), false);

  await DB.Shutdown();
});
