// The catalog scan against folders that cannot be read in full, and what else can be
// in them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Root = path.join(__dirname, '..', 'dist', 'Modules');

test('one dangling link in one script folder does not take every script away', async () => {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-scan-'));
  for (const ID of ['Good', 'Other']) {
    fs.mkdirSync(path.join(Dir, ID));
    fs.writeFileSync(
      path.join(Dir, ID, 'Script.json'),
      JSON.stringify({ Name: ID, Enabled: true })
    );
  }
  fs.symlinkSync('/nowhere/at/all', path.join(Dir, 'Other', 'link'));
  const Folder = require(path.join(Root, 'ScriptManager', 'folder-scan.js'));
  try {
    const Loaded = [];
    for (const F of await Folder.ListScriptFolders(Dir))
      Loaded.push((await Folder.LoadScriptFolder(Dir, F)).ID);
    assert.deepEqual(Loaded.sort(), ['Good', 'Other']);
  } finally {
    fs.rmSync(Dir, { recursive: true, force: true });
  }
});

test('what Finder leaves in a script folder is not part of the script; other dot files are', async () => {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-scan-'));
  fs.mkdirSync(path.join(Dir, 'A', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(Dir, 'A', 'Script.json'), JSON.stringify({ Name: 'A' }));
  for (const Name of ['.DS_Store', '.env', 'sub/.DS_Store'])
    fs.writeFileSync(path.join(Dir, 'A', Name), 'x');
  const Folder = require(path.join(Root, 'ScriptManager', 'folder-scan.js'));
  try {
    const { Files } = await Folder.LoadScriptFolder(Dir, 'A');
    assert.deepEqual(Files.map((File) => File.Path).sort(), ['.env', 'Script.json', 'sub']);
  } finally {
    fs.rmSync(Dir, { recursive: true, force: true });
  }
});
