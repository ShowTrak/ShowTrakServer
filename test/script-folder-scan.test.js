// The catalog scan against what else can be in a script folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Root = path.join(__dirname, '..', 'dist', 'Modules');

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
