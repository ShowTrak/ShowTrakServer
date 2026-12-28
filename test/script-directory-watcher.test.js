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
    // No scripts directory closes the watcher.
    EnsureScriptDirectoryWatcher('', async () => {});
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
    // No scripts directory closes the watcher, and nothing is waited for: a timer
    // of one test's clock must not be left for the next test to clear.
    EnsureScriptDirectoryWatcher('', async () => {});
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

// Turns of the event loop, for what a timer of the test's clock started.
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('a folder that is not there is looked for, and the catalog is read once it is back', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  assert.ok(State.ensure() > 0);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fs.rmSync(State.Dir, { recursive: true });
  assert.equal(State.ensure(), 0);
  // Still away: looked for every five seconds, and nothing to read.
  for (let i = 0; i < 4; i += 1) t.mock.timers.tick(5000);
  await settle();
  assert.equal(State.Reloads, 0);
  // Asked in between, which does not put the next look off. Then it is back, and
  // nobody asks the server anything: that look finds it, and the reload that
  // follows is the one that tells the window and the clients.
  t.mock.timers.tick(4000);
  assert.equal(State.ensure(), 0);
  fs.mkdirSync(State.Dir);
  t.mock.timers.tick(999);
  await settle();
  assert.equal(State.Reloads, 0);
  t.mock.timers.tick(1);
  t.mock.timers.tick(350);
  await settle();
  assert.equal(State.Reloads, 1);
  // Found: it is not looked for any longer.
  fs.rmSync(State.Dir, { recursive: true });
  fs.mkdirSync(State.Dir);
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(State.Reloads, 1);
});

test('found back by a question before that look, it is still read for everyone, once', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fs.rmSync(State.Dir, { recursive: true });
  assert.equal(State.ensure(), 0);
  t.mock.timers.tick(2000);
  fs.mkdirSync(State.Dir);
  // Whatever asked the server reads the folder for itself, and tells nobody.
  assert.ok(State.ensure() > 0);
  assert.equal(State.Reloads, 0);
  t.mock.timers.tick(350);
  await settle();
  assert.equal(State.Reloads, 1);
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(State.Reloads, 1);
});

test('a scripts directory that is no longer the one in use is not waited for', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Gone = path.join(State.Outside, 'Elsewhere');
  let Reloads = 0;
  assert.equal(
    EnsureScriptDirectoryWatcher(Gone, async () => void (Reloads += 1)),
    0
  );
  // The server's scripts directory is now another one, which is there.
  assert.ok(State.ensure() > 0);
  fs.mkdirSync(Gone);
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual([Reloads, State.Reloads], [0, 0]);
});

test('a folder is another one when its number or its time of creation is', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const Stat = fs.statSync;
  let Said = { ino: 7n, birthtimeNs: 100n };
  t.mock.method(fs, 'statSync', (Target, ...Rest) =>
    Target === State.Dir ? Said : Stat(Target, ...Rest)
  );
  const First = State.ensure();
  assert.ok(First > 0);
  assert.equal(State.ensure(), First);
  // Deleted and made again where the number is handed out again at once (ext4).
  Said = { ino: 7n, birthtimeNs: 200n };
  const Second = State.ensure();
  assert.ok(Second > First);
  assert.equal(State.ensure(), Second);
  // And where no time of creation is kept (some network shares, old ext3 and ext4).
  Said = { ino: 8n, birthtimeNs: 200n };
  assert.ok(State.ensure() > Second);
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
