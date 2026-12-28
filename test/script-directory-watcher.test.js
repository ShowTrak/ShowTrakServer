// Changes anywhere below the scripts directory reload the catalog, on every system.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const {
  EnsureScriptDirectoryWatcher,
} = require('../dist/Modules/ScriptManager/directory-watcher.js');

test('edits inside a script folder are noticed, also in one that came later', async () => {
  const Outside = fs.mkdtempSync(path.join(os.tmpdir(), 'st-watch-'));
  const Dir = path.join(Outside, 'Scripts');
  const file = (...p) => path.join(Dir, ...p);
  const write = (To, Text) => {
    fs.mkdirSync(path.dirname(To), { recursive: true });
    fs.writeFileSync(To, Text);
  };
  write(file('A', 'run.sh'), '1');
  write(file('A', 'lib', 'x.sh'), '1');
  let Reloads = 0;
  EnsureScriptDirectoryWatcher(Dir, async () => void (Reloads += 1));
  await sleep(100);
  const step = async (What, Change) => {
    Reloads = 0;
    Change();
    for (let i = 0; i < 40 && !Reloads; i += 1) await sleep(50);
    assert.equal(Reloads, 1, What);
    await sleep(50);
  };
  try {
    await step('a file edited in place', () => write(file('A', 'run.sh'), '2'));
    await step('a file in a subfolder', () => write(file('A', 'lib', 'x.sh'), '2'));
    await step('a file saved by replacing it', () => {
      write(file('A', '.new'), '3');
      fs.renameSync(file('A', '.new'), file('A', 'run.sh'));
    });
    await step('a folder moved in', () => {
      write(path.join(Outside, 'B', 'lib', 'y.sh'), '1');
      fs.renameSync(path.join(Outside, 'B'), file('B'));
    });
    await step('a file in the folder moved in', () => write(file('B', 'lib', 'y.sh'), '2'));
    await step('a folder deleted and made again', () => {
      fs.rmSync(file('A', 'lib'), { recursive: true });
      write(file('A', 'lib', 'x.sh'), '3');
    });
    await step('a file in the folder made again', () => write(file('A', 'lib', 'x.sh'), '4'));
  } finally {
    // A scripts directory that is not there closes the watcher.
    EnsureScriptDirectoryWatcher(path.join(Outside, 'none'), async () => {});
    fs.rmSync(Outside, { recursive: true, force: true });
  }
});

// A Scripts folder of the test, and a reload that counts.
function Rig(t) {
  const Outside = fs.mkdtempSync(path.join(os.tmpdir(), 'st-watch-'));
  const State = { Outside, Dir: path.join(Outside, 'Scripts'), Reloads: 0 };
  fs.mkdirSync(State.Dir);
  State.reload = async () => void (State.Reloads += 1);
  State.ensure = () => EnsureScriptDirectoryWatcher(State.Dir, State.reload);
  t.after(() => {
    // A scripts directory that is not there closes the watcher.
    EnsureScriptDirectoryWatcher(path.join(Outside, 'none'), async () => {});
    fs.rmSync(Outside, { recursive: true, force: true });
  });
  return State;
}

// Stand-ins for fs.watch, which the test makes report what it likes.
function FakeWatchers(t) {
  const Fakes = [];
  t.mock.method(fs, 'watch', (Folder, Options, Listener) => {
    const Fake = Object.assign(new EventEmitter(), {
      Folder,
      Listener: typeof Options === 'function' ? Options : Listener,
      Closed: 0,
      close() {
        this.Closed += 1;
      },
      unref() {},
    });
    Fakes.push(Fake);
    return Fake;
  });
  return Fakes;
}

test('one folder keeps its watch, another folder at the same path gets a new one', async (t) => {
  const State = Rig(t);
  const First = State.ensure();
  assert.ok(First > 0);
  assert.equal(State.ensure(), First);
  // Moved away, and another folder put in its place: the first watch hears
  // nothing of that one.
  fs.renameSync(State.Dir, path.join(State.Outside, 'Scripts.old'));
  fs.mkdirSync(State.Dir);
  const Second = State.ensure();
  assert.ok(Second > First);
  assert.equal(State.ensure(), Second);
  await sleep(500);
  State.Reloads = 0;
  fs.mkdirSync(path.join(State.Dir, 'Restored'));
  for (let i = 0; i < 40 && !State.Reloads; i += 1) await sleep(50);
  assert.equal(State.Reloads, 1, 'a change in the new folder is heard');
  // Deleted and made again counts as another folder too, and no folder as no watch.
  fs.rmSync(State.Dir, { recursive: true });
  assert.equal(State.ensure(), 0);
  fs.mkdirSync(State.Dir);
  assert.ok(State.ensure() > Second);
});

test('a watcher that reports its own folder is closed, and the catalog is read once', async (t) => {
  const State = Rig(t);
  const Fakes = FakeWatchers(t);
  const First = State.ensure();
  assert.equal(Fakes.length, 1);
  // What Windows does once the watched folder is deleted: the folder's whole
  // path, over and over, for as long as anyone listens.
  for (let i = 0; i < 1000; i += 1) Fakes[0].Listener('rename', State.Dir);
  assert.equal(Fakes[0].Closed, 1);
  await sleep(600);
  assert.equal(State.Reloads, 1);
  // The next look starts a watch again (the folder of this test is still there).
  assert.ok(State.ensure() > First);
  assert.equal(Fakes.length, 2);
  // A name inside the folder closes nothing.
  Fakes[1].Listener('rename', path.join('Some', 'run.sh'));
  Fakes[1].Listener('change', null);
  assert.equal(Fakes[1].Closed, 0);
});

test('a watcher that fails is closed without stopping the app', async (t) => {
  const State = Rig(t);
  const Fakes = FakeWatchers(t);
  const First = State.ensure();
  // The folder is the one that was watched: nothing new to read, and reading it
  // again each time would never end for a folder that cannot be watched.
  assert.doesNotThrow(() => Fakes[0].emit('error', new Error('EPERM')));
  assert.equal(Fakes[0].Closed, 1);
  await sleep(600);
  assert.equal(State.Reloads, 0);
  const Second = State.ensure();
  assert.ok(Second > First);
  // Another folder is there by the time it fails: that one is read.
  fs.renameSync(State.Dir, path.join(State.Outside, 'Scripts.old'));
  fs.mkdirSync(State.Dir);
  Fakes[1].emit('error', new Error('EPERM'));
  assert.equal(Fakes[1].Closed, 1);
  await sleep(600);
  assert.equal(State.Reloads, 1);
});

test(
  'a deleted Scripts folder is reported a few times and no more (Windows)',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const State = Rig(t);
    let Reports = 0;
    const Watch = fs.watch;
    t.mock.method(fs, 'watch', (Folder, Options, Listener) =>
      Watch(Folder, Options, (...Args) => {
        Reports += 1;
        Listener(...Args);
      })
    );
    assert.ok(State.ensure() > 0);
    await sleep(200);
    fs.rmSync(State.Dir, { recursive: true });
    await sleep(1500);
    assert.ok(Reports > 0 && Reports < 50, `${Reports} reports`);
    assert.equal(State.Reloads, 1);
    assert.equal(State.ensure(), 0);
  }
);
