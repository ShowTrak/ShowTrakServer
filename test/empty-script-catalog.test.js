// No script in the Scripts folder: the catalog is empty, and that is an answer. Asking
// for the catalog, or for a script by its ID (which any path the HTTP server does not
// know does), must not walk the folder again each time.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { settled } = require('../test-support/settled-stat');

// The real catalog over a folder of the test. `Watch` is what the folder watcher
// answers (the number of its watch, nothing when it cannot watch) and `Asked` the
// times it was asked; 'real' leaves the real watcher in. `Walks` counts the times
// the folder was read.
function Load(t, Watch) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-empty-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const State = { Dir, Walks: 0, Notes: [], Folder: Dir, Watch, Asked: 0 };
  const Scan = require('../dist/Modules/ScriptManager/folder-scan');
  const Watcher = {
    EnsureScriptDirectoryWatcher: () => {
      State.Asked += 1;
      return State.Watch;
    },
  };
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js'),
    {
      '../Logger': { CreateLogger: () => ({ error() {}, warn() {}, log() {} }) },
      '../AppData': { Manager: { GetScriptsDirectory: () => State.Folder } },
      '../Broadcast': { Manager: { emit: (Event, ...Args) => State.Notes.push([Event, ...Args]) } },
      ...(Watch === 'real' ? {} : { './directory-watcher': Watcher }),
      './folder-scan': {
        ...Scan,
        ListScriptFolders: (Folder) => {
          State.Walks += 1;
          return Scan.ListScriptFolders(Folder);
        },
      },
    }
  );
  State.Manager = Manager;
  State.Write = (ID, Folder = Dir) => {
    fs.mkdirSync(path.join(Folder, ID), { recursive: true });
    fs.writeFileSync(
      path.join(Folder, ID, 'Script.json'),
      JSON.stringify({ Name: ID, Enabled: true, Platforms: { Linux: 'run.sh' } })
    );
    fs.writeFileSync(path.join(Folder, ID, 'run.sh'), 'echo hi');
  };
  return State;
}

test('an empty folder that is watched is walked once, however often it is asked', async (t) => {
  const State = Load(t, true);
  fs.mkdirSync(path.join(State.Dir, 'no-script-here'));
  for (let i = 0; i < 50; i += 1) {
    assert.deepEqual(await State.Manager.GetScripts(), []);
    assert.equal(await State.Manager.Get('Anything'), null);
    await State.Manager.GetDeploymentFingerprint();
    assert.deepEqual(await State.Manager.GetScriptsForClients(), []);
  }
  assert.equal(State.Walks, 1);
  // The folder without a Script.json is reported once, not at every request.
  assert.equal(State.Notes.filter(([Event]) => Event === 'Notify').length, 1);
});

test('a reload still walks it, and finds a script that was added', async (t) => {
  const State = Load(t, true);
  assert.deepEqual(await State.Manager.GetScripts(), []);
  State.Write('Added');
  // Not found by asking: it is the watcher's reload that brings it in.
  assert.equal(await State.Manager.Get('Added'), null);
  await State.Manager.ReloadScripts();
  assert.equal((await State.Manager.Get('Added')).ID, 'Added');
  assert.equal(State.Walks, 2);
});

test('emptied again, the catalog is empty at once and the folder is not walked for it', async (t) => {
  const State = Load(t, true);
  State.Write('Only');
  assert.equal((await State.Manager.GetScripts()).length, 1);
  fs.rmSync(path.join(State.Dir, 'Only'), { recursive: true });
  await State.Manager.ReloadScripts();
  const Walks = State.Walks;
  for (let i = 0; i < 20; i += 1) assert.equal(await State.Manager.Get('Only'), null);
  assert.equal(State.Walks, Walks);
});

// No Scripts folder is not a folder without scripts. What the clients were last
// sent stays what they are held to, so that nothing is taken from them because the
// folder was moved, a drive pulled or a share lost, and once it is back they are
// all owed what is in it.
test('a Scripts folder that is missing is told apart from one without scripts', async (t) => {
  const State = Load(t, true);
  const { Manager } = State;
  State.Write('Kept');
  assert.equal((await Manager.GetScripts()).length, 1);
  const Deployed = await Manager.GetDeploymentFingerprint();
  assert.deepEqual([Manager.IsDirectoryMissing(), Manager.TakeDirectoryReturn()], [false, false]);

  const Away = `${State.Dir}.away`;
  t.after(() => fs.rmSync(Away, { recursive: true, force: true }));
  fs.renameSync(State.Dir, Away);
  assert.deepEqual(await Manager.ReloadScripts(), []);
  assert.equal(Manager.IsDirectoryMissing(), true);
  assert.equal(await Manager.GetDeploymentFingerprint(), Deployed);
  assert.equal(await Manager.IsCurrentDeployment(Deployed), true);
  assert.equal(Manager.TakeDirectoryReturn(), false, 'not back yet');

  fs.renameSync(Away, State.Dir);
  assert.equal((await Manager.ReloadScripts()).length, 1);
  assert.equal(Manager.IsDirectoryMissing(), false);
  assert.equal(await Manager.GetDeploymentFingerprint(), Deployed);
  assert.deepEqual([Manager.TakeDirectoryReturn(), Manager.TakeDirectoryReturn()], [true, false]);

  // A folder that is there and holds no script is a catalog: an empty one, which
  // is what the clients are then held to.
  fs.rmSync(path.join(State.Dir, 'Kept'), { recursive: true });
  assert.deepEqual(await Manager.ReloadScripts(), []);
  assert.equal(Manager.IsDirectoryMissing(), false);
  assert.notEqual(await Manager.GetDeploymentFingerprint(), Deployed);
  assert.equal(await Manager.IsCurrentDeployment(Deployed), false);
  assert.equal(Manager.TakeDirectoryReturn(), false);
});

test('a folder that cannot be watched is looked at again, but not at every request', async (t) => {
  const State = Load(t, false);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  for (let i = 0; i < 50; i += 1) assert.deepEqual(await State.Manager.GetScripts(), []);
  assert.equal(State.Walks, 1);
  State.Write('Added');
  assert.equal(await State.Manager.Get('Added'), null);
  t.mock.timers.setTime(1_000_000 + 5000);
  assert.equal((await State.Manager.Get('Added')).ID, 'Added');
  assert.equal(State.Walks, 2);
});

test('another Scripts folder is read, whatever the last one held', async (t) => {
  const State = Load(t, true);
  assert.deepEqual(await State.Manager.GetScripts(), []);
  const Other = fs.mkdtempSync(path.join(os.tmpdir(), 'st-empty-other-'));
  t.after(() => fs.rmSync(Other, { recursive: true, force: true }));
  fs.mkdirSync(path.join(Other, 'There'));
  fs.writeFileSync(
    path.join(Other, 'There', 'Script.json'),
    JSON.stringify({ Name: 'There', Enabled: true, Platforms: { Linux: 'run.sh' } })
  );
  fs.writeFileSync(path.join(Other, 'There', 'run.sh'), 'echo hi');
  State.Folder = Other;
  assert.equal((await State.Manager.Get('There')).ID, 'There');
});

test('a Scripts folder that is not there yet is found once it is', async (t) => {
  const State = Load(t, true);
  t.mock.timers.enable({ apis: ['Date'], now: 2_000_000 });
  const Later = path.join(State.Dir, 'later');
  State.Folder = Later;
  assert.deepEqual(await State.Manager.GetScripts(), []);
  fs.mkdirSync(path.join(Later, 'New'), { recursive: true });
  fs.writeFileSync(
    path.join(Later, 'New', 'Script.json'),
    JSON.stringify({ Name: 'New', Enabled: true, Platforms: { Linux: 'run.sh' } })
  );
  fs.writeFileSync(path.join(Later, 'New', 'run.sh'), 'echo hi');
  t.mock.timers.setTime(2_000_000 + 5000);
  assert.equal((await State.Manager.Get('New')).ID, 'New');
});

test('the watch is asked again after five seconds, and another watch has the folder read again', async (t) => {
  const State = Load(t, 1);
  t.mock.timers.enable({ apis: ['Date'], now: 3_000_000 });
  assert.deepEqual(await State.Manager.GetScripts(), []);
  const Asked = State.Asked;
  for (let i = 0; i < 50; i += 1) assert.deepEqual(await State.Manager.GetScripts(), []);
  assert.equal(State.Asked, Asked, 'not asked within five seconds');
  // Still the same watch: asked once, and nothing is read.
  t.mock.timers.setTime(3_000_000 + 5000);
  for (let i = 0; i < 50; i += 1) assert.deepEqual(await State.Manager.GetScripts(), []);
  assert.equal(State.Asked, Asked + 1);
  assert.equal(State.Walks, 1);
  // Another watch: what happened in the folder before it began was not heard.
  State.Write('Unheard');
  State.Watch = 2;
  t.mock.timers.setTime(3_000_000 + 10000);
  assert.equal((await State.Manager.Get('Unheard')).ID, 'Unheard');
  assert.equal(State.Walks, 2);
});

// The real watcher, which listens to the folder it was started on and not to the
// path: an empty Scripts folder moved away, and a backup put in its place.
test('an empty Scripts folder that is replaced by another one is read again', async (t) => {
  const State = Load(t, 'real');
  const Scripts = path.join(State.Dir, 'Scripts');
  fs.mkdirSync(Scripts);
  State.Folder = Scripts;
  t.after(async () => {
    // No scripts directory closes the watcher.
    State.Folder = '';
    await State.Manager.GetScripts(true);
  });
  t.mock.timers.enable({ apis: ['Date'], now: 4_000_000 });
  assert.deepEqual(await State.Manager.GetScripts(), []);
  fs.renameSync(Scripts, path.join(State.Dir, 'Scripts.old'));
  State.Write('Restored', Scripts);
  t.mock.timers.setTime(4_000_000 + 5000);
  assert.equal((await State.Manager.Get('Restored')).ID, 'Restored');
  // And the new folder is the one that is watched from here on.
  const Walks = State.Walks;
  t.mock.timers.setTime(4_000_000 + 10000);
  assert.equal((await State.Manager.GetScripts()).length, 1);
  assert.equal(State.Walks, Walks);
});

// Deleted while the server runs, and a backup put there some seconds later: nothing
// watches a folder that is not there, and the window and the clients must hear of
// what is in it without anybody asking the server first.
test('a Scripts folder that comes back after being away is read again, and everyone is told', async (t) => {
  const State = Load(t, 'real');
  const Scripts = path.join(State.Dir, 'Scripts');
  State.Folder = Scripts;
  State.Write('One', Scripts);
  // The watcher module is the real one. What the system would report is left out,
  // so that only the look at the folder can tell that it has gone or come back.
  t.mock.method(fs, 'watch', () => ({ on() {}, close() {}, unref() {} }));
  t.after(async () => {
    // No scripts directory ends the watch and the looking.
    State.Folder = '';
    await State.Manager.GetScripts(true);
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Told = () => State.Notes.filter(([Event]) => Event === 'ScriptsUpdated').length;
  // The look asks the file system, which answers in its own time: the clock of the
  // test stands still until it has (see settled). So does the reload that follows,
  // which is waited for until everyone has been told.
  const tick = async (Ms) => {
    t.mock.timers.tick(Ms);
    await settled();
  };
  const told = async (Times) => {
    const Start = performance.now();
    while (Told() < Times && performance.now() - Start < 10_000) await settled();
  };
  const IDs = async () => (await State.Manager.GetScripts()).map((Script) => Script.ID);
  assert.deepEqual(await IDs(), ['One']);

  fs.rmSync(Scripts, { recursive: true });
  await tick(4999);
  assert.deepEqual([Told(), await IDs()], [0, ['One']], 'not before the folder is looked at');
  await tick(1);
  await tick(350);
  await told(1);
  assert.deepEqual([Told(), await IDs()], [1, []], 'gone');

  State.Write('Two', Scripts);
  await tick(4649);
  assert.equal(Told(), 1, 'not before the next look');
  await tick(1);
  await tick(350);
  await told(2);
  assert.deepEqual([Told(), await IDs()], [2, ['Two']], 'back');
  // The same folder at every look from here on: nothing more to tell.
  for (let i = 0; i < 3; i += 1) await tick(5000);
  assert.equal(Told(), 2);
});
