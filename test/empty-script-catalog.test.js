// No script in the Scripts folder: the catalog is empty, and that is an answer. Asking
// for the catalog, or for a script by its ID (which any path the HTTP server does not
// know does), must not walk the folder again each time.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');

// The real catalog over a folder of the test. `Watched` is what the folder watcher
// answers, `Walks` counts the times the folder was read.
function Load(t, Watched) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-empty-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const State = { Dir, Walks: 0, Notes: [], Folder: Dir };
  const Scan = require('../dist/Modules/ScriptManager/folder-scan');
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js'),
    {
      '../Logger': { CreateLogger: () => ({ error() {}, warn() {}, log() {} }) },
      '../AppData': { Manager: { GetScriptsDirectory: () => State.Folder } },
      '../Broadcast': { Manager: { emit: (Event, ...Args) => State.Notes.push([Event, ...Args]) } },
      './directory-watcher': { EnsureScriptDirectoryWatcher: () => Watched },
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
  State.Write = (ID) => {
    fs.mkdirSync(path.join(Dir, ID), { recursive: true });
    fs.writeFileSync(
      path.join(Dir, ID, 'Script.json'),
      JSON.stringify({ Name: ID, Enabled: true, Platforms: { Linux: 'run.sh' } })
    );
    fs.writeFileSync(path.join(Dir, ID, 'run.sh'), 'echo hi');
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
