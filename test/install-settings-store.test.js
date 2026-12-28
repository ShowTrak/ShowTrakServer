const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CreateInstallSettingsStore } = require('../dist/Modules/SettingsManager/install-settings');
const { makeUnreadable } = require('../test-support/unreadable-file');

// The install-level store backs settings that belong to this machine rather
// than the open show file. It must start empty, round-trip values, keep other
// keys when one is written, and survive a corrupt file.

function tempStore() {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-install-settings-'));
  const FilePath = path.join(Dir, 'nested', 'install-settings.json');
  test.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  return { FilePath, Store: CreateInstallSettingsStore(() => FilePath) };
}

test('a missing file reads as no stored value', async () => {
  const { Store } = tempStore();
  assert.deepEqual(await Store.GetByKey('ANY'), [null, null]);
});

test('values round-trip and writing one key keeps the others', async () => {
  const { FilePath, Store } = tempStore();
  assert.deepEqual(await Store.Upsert('A', true), [null, true]);
  await Store.Upsert('B', 5);
  await Store.Upsert('A', false);

  assert.deepEqual(await Store.GetByKey('A'), [null, { Key: 'A', Value: false }]);
  assert.deepEqual(await Store.GetByKey('B'), [null, { Key: 'B', Value: 5 }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(FilePath, 'utf8')), { A: false, B: 5 });
  assert.equal(fs.existsSync(`${FilePath}.tmp`), false, 'temp file is renamed away');
});

test('a damaged file is kept aside and the last good copy takes its place, and says so', async () => {
  const { Store, FilePath } = tempStore();
  await Store.Upsert('CLIENT_ENCRYPTION', 'Required');
  await Store.Upsert('SYSTEM_ALLOW_TERMINAL', false);
  assert.equal(Store.TakeNotice(), null);
  fs.writeFileSync(FilePath, '{ "CLIENT_ENCR');

  const Restarted = CreateInstallSettingsStore(() => FilePath);
  assert.deepEqual((await Restarted.GetByKey('CLIENT_ENCRYPTION'))[1].Value, 'Required');
  assert.match(Restarted.TakeNotice(), /damaged\. The last good copy/);
  assert.equal(Restarted.TakeNotice(), null);
  assert.equal(JSON.parse(fs.readFileSync(FilePath, 'utf8')).SYSTEM_ALLOW_TERMINAL, false);
  const Kept = fs.readdirSync(path.dirname(FilePath)).filter((n) => n.includes('.damaged-'));
  assert.equal(Kept.length, 1);
});

test('a file written by something else is copied at the next start', async () => {
  const { Store, FilePath } = tempStore();
  fs.mkdirSync(path.dirname(FilePath), { recursive: true });
  fs.writeFileSync(FilePath, '{"CLIENT_ENCRYPTION":"Required"}');
  await Store.GetAll();
  fs.writeFileSync(FilePath, '');
  const Restarted = CreateInstallSettingsStore(() => FilePath);
  assert.equal((await Restarted.GetByKey('CLIENT_ENCRYPTION'))[1].Value, 'Required');
});

test('a corrupt file reads as empty and is replaced on the next write', async () => {
  // Failing the read would stop the whole SettingsManager from initialising.
  const { FilePath, Store } = tempStore();
  fs.mkdirSync(path.dirname(FilePath), { recursive: true });
  fs.writeFileSync(FilePath, '{not json');
  assert.deepEqual(await Store.GetByKey('A'), [null, null]);

  await Store.Upsert('A', true);
  assert.deepEqual(JSON.parse(fs.readFileSync(FilePath, 'utf8')), { A: true });
});

test('GetAll reads every value at once and AddMissing writes several together', async () => {
  // SettingsManager loads every install setting from one read of the file.
  const { FilePath, Store } = tempStore();
  assert.deepEqual(await Store.GetAll(), [null, []]);

  await Store.Upsert('A', true);
  // Only what is not stored yet: 'A' keeps the value it has.
  assert.deepEqual(await Store.AddMissing({ A: false, B: 5, C: 'x' }), [null, true]);
  assert.deepEqual(await Store.GetAll(), [
    null,
    [
      { Key: 'A', Value: true },
      { Key: 'B', Value: 5 },
      { Key: 'C', Value: 'x' },
    ],
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(FilePath, 'utf8')), { A: true, B: 5, C: 'x' });
});

test('a file that cannot be read just now reads as its last good copy and is never written over', async (t) => {
  // A virus scanner or a backup has it open while the server starts. Taken for
  // empty, every setting of this installation would be reset and saved like that.
  const { FilePath, Store } = tempStore();
  await Store.Upsert('CLIENT_ENCRYPTION', 'Required');
  await Store.Upsert('A', 1);
  const Before = fs.readFileSync(FilePath, 'utf8');
  let Now = Date.now();
  t.mock.method(Date, 'now', () => Now);
  const Busy = makeUnreadable(t, FilePath);

  assert.equal((await Store.GetByKey('CLIENT_ENCRYPTION'))[1].Value, 'Required');
  assert.match(Store.TakeNotice(), /cannot be read just now\. The last good copy/);
  assert.ok((await Store.AddMissing({ CLIENT_ENCRYPTION: 'Preferred', A: 0, B: 0 }))[0]);
  assert.ok((await Store.Upsert('A', 2))[0], 'an operator is told it was not saved');

  Busy.readable();
  assert.equal(fs.readFileSync(FilePath, 'utf8'), Before);
  Now += 10_000;
  assert.deepEqual(await Store.Upsert('A', 2), [null, true]);
  assert.deepEqual(JSON.parse(fs.readFileSync(FilePath, 'utf8')), {
    CLIENT_ENCRYPTION: 'Required',
    A: 2,
  });
});
