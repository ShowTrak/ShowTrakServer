// Changes anywhere below the scripts directory reload the catalog, on every system.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
