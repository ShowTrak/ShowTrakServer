// Changes anywhere below the scripts directory reload the catalog, on every system.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { settled } = require('../test-support/settled-stat');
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

// The test's clock. `to` moves it to a time in milliseconds since it was started,
// and waits each time until the file system has answered the look (see settled).
// The times in the tests are those at which a look (every 5,000) or a reload
// (350 after it was scheduled) is due: a timer that is started while the clock is
// being moved counts from where that move ends.
function Clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let Now = 0;
  return async (...Times) => {
    for (const To of Times) {
      t.mock.timers.tick(To - Now);
      Now = To;
      await settled();
    }
  };
}

test('a folder that is not there is looked for, and the catalog is read once it is back', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  fs.rmSync(State.Dir, { recursive: true });
  assert.equal(State.ensure(), 0);
  // Still away: looked for every five seconds, and nothing to read.
  await to(5000, 10_000, 15_000, 20_000, 20_350);
  assert.equal(State.Reloads, 0);
  // It is back, and nobody asks the server anything: the next look finds it, and
  // the reload that follows is the one that tells the window and the clients.
  fs.mkdirSync(State.Dir);
  await to(24_999);
  assert.equal(State.Reloads, 0);
  await to(25_000, 25_349);
  assert.equal(State.Reloads, 0);
  await to(25_350);
  assert.equal(State.Reloads, 1);
  // It goes on being looked at, and is the same folder each time.
  await to(30_000, 35_000, 40_000, 40_350);
  assert.equal(State.Reloads, 1);
});

test('found back by a question before that look, it is still read for everyone, once', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  fs.rmSync(State.Dir, { recursive: true });
  assert.equal(State.ensure(), 0);
  await to(2000);
  fs.mkdirSync(State.Dir);
  // Whatever asked the server reads the folder for itself, and tells nobody.
  assert.ok(State.ensure() > 0);
  assert.ok(State.ensure() > 0);
  assert.equal(State.Reloads, 0);
  await to(2350);
  assert.equal(State.Reloads, 1);
  // The looks that follow find what the question found.
  await to(5000, 5350, 10_000, 10_350);
  assert.equal(State.Reloads, 1);
});

// What Windows does not report: the watched folder renamed or moved away, and
// another one put in its place. (The watchers of this test report nothing at all.)
test('a watched folder that is moved away or replaced is found by the look', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  const Away = (Name) => fs.renameSync(State.Dir, path.join(State.Outside, Name));
  assert.ok(State.ensure() > 0);
  await to(5000, 5350);
  assert.equal(State.Reloads, 0, 'the folder that is watched');
  Away('Scripts.1');
  await to(10_000, 10_350);
  assert.equal(State.Reloads, 1, 'moved away');
  fs.mkdirSync(State.Dir);
  await to(15_000, 15_350);
  assert.equal(State.Reloads, 2, 'another one in its place');
  Away('Scripts.2');
  fs.mkdirSync(State.Dir);
  await to(20_000, 20_350);
  assert.equal(State.Reloads, 3, 'replaced between two looks');
  // Moved away and back between two looks, it is the folder it was.
  Away('Scripts.3');
  fs.renameSync(path.join(State.Outside, 'Scripts.3'), State.Dir);
  await to(25_000, 25_350);
  assert.equal(State.Reloads, 3);
});

// The reload asks for the watcher before it reads anything, as every reading of the
// catalog does. That it finds the folder gone is no news to anyone: the reload is
// what tells them.
test('the reload that a report of the watcher leads to is not followed by another', async (t) => {
  const State = Rig(t);
  const Fakes = FakeWatchers(t);
  const to = Clock(t);
  let Reloads = 0;
  const reload = async () => {
    Reloads += 1;
    EnsureScriptDirectoryWatcher(State.Dir, reload);
  };
  assert.ok(EnsureScriptDirectoryWatcher(State.Dir, reload) > 0);
  fs.rmSync(State.Dir, { recursive: true });
  Fakes[0].Listener('rename', 'Scripts');
  await to(350, 700, 5000, 5350);
  assert.equal(Reloads, 1);
});

// A folder on a share that does not answer takes twenty seconds to say so. Asked
// in the way that waits for the answer, the whole server stands still that long.
test('the look does not make the server wait for the file system', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  assert.ok(State.ensure() > 0);
  let Waited = 0;
  const Stat = fs.statSync;
  t.mock.method(fs, 'statSync', (Target, ...Rest) => {
    if (Target === State.Dir) Waited += 1;
    return Stat(Target, ...Rest);
  });
  fs.rmSync(State.Dir, { recursive: true });
  await to(5000, 5350, 10_000, 15_000);
  fs.mkdirSync(State.Dir);
  await to(20_000, 20_350);
  assert.deepEqual([State.Reloads, Waited], [2, 0]);
});

// A look that is on its way when a question finds the folder has been overtaken:
// the question's reload is the one, and the look must not ask for a second.
test('a look that a question overtook does not have the catalog read again', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  fs.rmSync(State.Dir, { recursive: true });
  assert.equal(State.ensure(), 0);
  let Answer = null;
  const Stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (...Args) => {
    await new Promise((resolve) => (Answer = resolve));
    return Stat(...Args);
  });
  fs.mkdirSync(State.Dir);
  await to(5000);
  assert.ok(Answer, 'the look is on its way');
  assert.ok(State.ensure() > 0);
  await to(5350);
  assert.equal(State.Reloads, 1);
  Answer();
  await settled();
  await to(5700, 10_350);
  assert.equal(State.Reloads, 1);
});

// A question the file system cannot answer says nothing about the folder: a share
// that is lost, a drive that was pulled, a server that is out of file handles. Taken
// for a folder that somebody deleted, it would empty the catalog.
function FailingQuestions(t, State) {
  const Fails = { stat: null, lstat: null };
  for (const Name of ['stat', 'lstat']) {
    const Ask = fs.promises[Name];
    t.mock.method(fs.promises, Name, async (Target, ...Rest) => {
      if (Fails[Name] && Target === State.Dir) {
        throw Object.assign(new Error(Fails[Name]), { code: Fails[Name] });
      }
      return Ask(Target, ...Rest);
    });
  }
  return Fails;
}

test('a folder that cannot be asked about is not taken for gone', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  const Fails = FailingQuestions(t, State);
  assert.ok(State.ensure() > 0);
  let At = 0;
  const look = async () => {
    At += 5000;
    await to(At, At + 350);
    return State.Reloads;
  };
  for (const Code of ['EIO', 'EACCES', 'EMFILE', 'ETIMEDOUT', 'EPERM', 'UNKNOWN']) {
    Fails.stat = Code;
    assert.equal(await look(), 0, Code);
  }
  // It answers again, and is the folder it was: nothing to read.
  Fails.stat = null;
  assert.equal(await look(), 0);
  // Nor is it gone while the question fails, even when it is.
  Fails.stat = 'EIO';
  fs.rmSync(State.Dir, { recursive: true });
  assert.equal(await look(), 0);
  // "No such file" from the path, and no answer about what the path itself is.
  Fails.stat = null;
  Fails.lstat = 'EIO';
  assert.equal(await look(), 0);
  // Asked and answered: there is no folder.
  Fails.lstat = null;
  assert.equal(await look(), 1);
  assert.equal(await look(), 1);
});

// A link (on Windows a junction) to a folder on a drive or a share: the link is
// there, what it points at is out of reach.
test('a link whose folder is out of reach is not taken for gone', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  const Elsewhere = path.join(State.Outside, 'Elsewhere');
  const Unplugged = path.join(State.Outside, 'Unplugged');
  fs.mkdirSync(path.join(Elsewhere, 'Real'), { recursive: true });
  fs.rmdirSync(State.Dir);
  fs.symlinkSync(path.join(Elsewhere, 'Real'), State.Dir, 'junction');
  assert.ok(State.ensure() > 0);
  fs.renameSync(Elsewhere, Unplugged);
  await to(5000, 5350);
  assert.equal(State.Reloads, 0, 'out of reach');
  fs.renameSync(Unplugged, Elsewhere);
  await to(10_000, 10_350);
  assert.equal(State.Reloads, 0, 'within reach again, and the folder it was');
  fs.unlinkSync(State.Dir);
  await to(15_000, 15_350);
  assert.equal(State.Reloads, 1, 'the link itself is gone');
});

// A drive that was pulled takes the folder's own folder with it.
test('a folder whose own folder is not there is not taken for gone', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  const Drive = path.join(State.Outside, 'Drive');
  const Pulled = path.join(State.Outside, 'Pulled');
  State.Dir = path.join(Drive, 'Scripts');
  fs.mkdirSync(State.Dir, { recursive: true });
  assert.ok(State.ensure() > 0);
  fs.renameSync(Drive, Pulled);
  await to(5000, 5350);
  assert.equal(State.Reloads, 0, 'pulled');
  fs.renameSync(Pulled, Drive);
  await to(10_000, 10_350);
  assert.equal(State.Reloads, 0, 'back, and the folder it was');
  // Where its own folder is, and is no folder, there is no Scripts folder in it.
  fs.rmSync(Drive, { recursive: true });
  fs.writeFileSync(Drive, '');
  await to(15_000, 15_350);
  assert.equal(State.Reloads, 1);
});

// A share that is lost takes its watch with it, and cannot be asked. Once it can,
// it is read: it may have changed while nobody was listening, and it is the reading
// that has it watched again.
test('a watch that is lost with its folder is started again once the folder answers', async (t) => {
  const State = Rig(t);
  const Fakes = FakeWatchers(t);
  const to = Clock(t);
  const Fails = FailingQuestions(t, State);
  let Reloads = 0;
  const reload = async () => {
    Reloads += 1;
    EnsureScriptDirectoryWatcher(State.Dir, reload);
  };
  assert.ok(EnsureScriptDirectoryWatcher(State.Dir, reload) > 0);
  Fails.stat = 'EIO';
  Fakes[0].emit('error', new Error('EIO'));
  assert.equal(Fakes[0].Closed, 1);
  await settled();
  await to(350, 5000, 5350);
  assert.deepEqual([Reloads, Fakes.length], [0, 1], 'not while it cannot be asked about');
  Fails.stat = null;
  await to(10_000, 10_349);
  assert.equal(Reloads, 0);
  await to(10_350);
  assert.deepEqual([Reloads, Fakes.length, Fakes[1].Closed], [1, 2, 0]);
  await to(15_000, 15_350, 20_000, 20_350);
  assert.equal(Reloads, 1);
});

// The reload asks for the watcher on its way in, and that it finds another folder
// then is no news (see above). A question that finds one while the catalog is still
// being read is: what is being read may be the folder before.
test('a folder that is replaced while the catalog is being read is read once more', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  let Reloads = 0;
  let Finish = null;
  const reload = () => {
    Reloads += 1;
    EnsureScriptDirectoryWatcher(State.Dir, reload);
    return new Promise((resolve) => (Finish = resolve));
  };
  assert.ok(EnsureScriptDirectoryWatcher(State.Dir, reload) > 0);
  fs.renameSync(State.Dir, path.join(State.Outside, 'Scripts.1'));
  await to(5000, 5350);
  assert.equal(Reloads, 1, 'being read');
  fs.mkdirSync(State.Dir);
  assert.ok(EnsureScriptDirectoryWatcher(State.Dir, reload) > 0);
  Finish();
  await settled();
  await to(5700);
  assert.equal(Reloads, 2);
  Finish();
  await settled();
  await to(10_000, 10_350);
  assert.equal(Reloads, 2);
});

// Where every folder has its own watcher, a reload first watches the folders there
// are now. Whoever has the catalog read: a look is not a watcher's report, and what
// it has read must not stay unwatched.
test(
  'whoever has the catalog read, the folders there are now are watched first (Linux)',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const State = Rig(t);
    const Fakes = FakeWatchers(t);
    const to = Clock(t);
    const Watched = () => Fakes.filter((Fake) => !Fake.Closed).map((Fake) => Fake.Folder);
    const Replace = (Name, Script) => {
      fs.renameSync(State.Dir, path.join(State.Outside, Name));
      fs.mkdirSync(path.join(State.Dir, Script), { recursive: true });
    };
    assert.ok(State.ensure() > 0);
    assert.deepEqual(Watched(), [State.Dir]);
    // Another folder at the path with a script in it, and no watcher says so.
    Replace('Scripts.1', 'New');
    await to(5000);
    assert.deepEqual(Watched(), [State.Dir]);
    await to(5350);
    assert.equal(State.Reloads, 1);
    assert.deepEqual(Watched(), [State.Dir, path.join(State.Dir, 'New')]);
    // Not once the watch is given up: nothing is watched then.
    Fakes[0].emit('error', new Error('EPERM'));
    await settled();
    assert.deepEqual(Watched(), []);
    Replace('Scripts.2', 'Other');
    await to(10_000, 10_350);
    assert.equal(State.Reloads, 2);
    assert.deepEqual(Watched(), []);
  }
);

// On a share that does not answer a look takes twenty seconds. The next one is not
// begun before it has its answer: they would pile up, each holding a thread.
test('no look is begun while one is still on its way', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  assert.ok(State.ensure() > 0);
  let Asked = 0;
  let Answer = null;
  const Stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (Target, ...Rest) => {
    if (Target === State.Dir) {
      Asked += 1;
      await new Promise((resolve) => (Answer = resolve));
    }
    return Stat(Target, ...Rest);
  });
  await to(5000);
  assert.equal(Asked, 1);
  await to(10_000, 15_000, 30_000);
  assert.equal(Asked, 1, 'still the one');
  Answer();
  await settled();
  // The next is due five seconds after the answer, not one for each that was missed.
  await to(34_999);
  assert.equal(Asked, 1);
  await to(35_000);
  assert.equal(Asked, 2);
  Answer();
  await settled();
  assert.equal(State.Reloads, 0);
});

test('a scripts directory that is no longer the one in use is not looked at', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  const Gone = path.join(State.Outside, 'Elsewhere');
  let Reloads = 0;
  assert.equal(
    EnsureScriptDirectoryWatcher(Gone, async () => void (Reloads += 1)),
    0
  );
  let Looks = 0;
  const Stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', (Target, ...Rest) => {
    if (Target === Gone) Looks += 1;
    return Stat(Target, ...Rest);
  });
  // The server's scripts directory is now another one, which is there.
  assert.ok(State.ensure() > 0);
  fs.mkdirSync(Gone);
  await to(5000, 5350, 10_000, 10_350);
  assert.deepEqual([Reloads, State.Reloads, Looks], [0, 0, 0]);
});

// A look that is on its way when the server takes another scripts directory finds
// that it is no longer wanted: it tells nobody, and does not look again.
test('a look that is on its way when another scripts directory is taken does no more', async (t) => {
  const State = Rig(t);
  FakeWatchers(t);
  const to = Clock(t);
  const Gone = path.join(State.Outside, 'Elsewhere');
  let Reloads = 0;
  assert.equal(
    EnsureScriptDirectoryWatcher(Gone, async () => void (Reloads += 1)),
    0
  );
  let Answer = null;
  let Looks = 0;
  const Stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (Target, ...Rest) => {
    if (Target !== Gone) return Stat(Target, ...Rest);
    Looks += 1;
    await new Promise((resolve) => (Answer = resolve));
    return Stat(Target, ...Rest);
  });
  await to(5000);
  assert.ok(Answer, 'the look is on its way');
  assert.ok(State.ensure() > 0);
  fs.mkdirSync(Gone);
  Answer();
  await settled();
  await to(5350, 10_000, 10_350, 15_000, 15_350);
  assert.deepEqual([Reloads, State.Reloads, Looks], [0, 0, 1]);
});

// With no scripts directory in use nothing is looked at, and a reload that was
// still due is not made: there is nothing to read it from.
test('with no scripts directory in use nothing is looked at or read', async (t) => {
  const State = Rig(t);
  const Fakes = FakeWatchers(t);
  const to = Clock(t);
  assert.ok(State.ensure() > 0);
  fs.rmSync(State.Dir, { recursive: true });
  assert.equal(State.ensure(), 0, 'found gone by a question: a reload is due');
  assert.equal(Fakes[0].Closed, 1, 'and the watch on the folder that is gone is given up');
  EnsureScriptDirectoryWatcher('', State.reload);
  fs.mkdirSync(State.Dir);
  await to(350, 5000, 5350);
  assert.equal(State.Reloads, 0);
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
