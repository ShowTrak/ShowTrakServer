const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CreateStoredFileReader } = require('../dist/Modules/Shared/stored-file');
const { makeUnreadable } = require('../test-support/unreadable-file');

function setup(t) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-stored-file-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const FilePath = path.join(Dir, 'kept.json');
  const said = [];
  const read = CreateStoredFileReader(
    () => FilePath,
    (...args) => said.push(args)
  );
  return { FilePath, read, said };
}

test('a file is read each time, and one that is not there is null', (t) => {
  const { FilePath, read, said } = setup(t);
  assert.equal(read(), null);
  fs.writeFileSync(FilePath, 'one');
  assert.equal(read(), 'one');
  fs.writeFileSync(FilePath, 'two');
  assert.equal(read(), 'two');
  assert.deepEqual(said, []);
});

test('a file that is only busy for a moment is read when it is free', (t) => {
  const { FilePath, read, said } = setup(t);
  fs.writeFileSync(FilePath, 'kept');
  const Real = fs.readFileSync;
  let Busy = 3;
  t.mock.method(fs, 'readFileSync', (...args) => {
    if (Busy > 0) {
      Busy -= 1;
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    }
    return Real.apply(fs, args);
  });
  assert.equal(read(), 'kept');
  assert.deepEqual(said, []);
});

test('one that stays unreadable throws, is not tried again for ten seconds, and is said once', (t) => {
  const { FilePath, read, said } = setup(t);
  fs.writeFileSync(FilePath, 'kept');
  let Now = Date.now();
  t.mock.method(Date, 'now', () => Now);
  const Busy = makeUnreadable(t, FilePath);

  assert.throws(read, /cannot be read just now/);
  const Tried = Busy.reads();
  assert.ok(Tried > 1);
  assert.throws(read, /cannot be read just now/);
  assert.equal(Busy.reads(), Tried);
  assert.equal(said.length, 1);
  assert.equal(said[0][0], FilePath);
  assert.equal(said[0][1].code, 'EBUSY');

  Busy.readable();
  assert.throws(read, /cannot be read just now/);
  Now += 10_000;
  assert.equal(read(), 'kept');
});
