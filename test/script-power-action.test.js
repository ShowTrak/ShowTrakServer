// The PowerAction a script can carry (it restarts or shuts down the computer): how it is
// stored in Script.json, and how the Script Manager reads and saves it. What it does to a
// client that then goes offline is in expected-restart.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { NormalizeScriptConfig } = require('../dist/Modules/ScriptManager/schema');

const Plain = {
  Name: 'Restart Client',
  Description: '',
  Colour: 0,
  Icon: 'arrow-repeat',
  Weight: 20,
  Confirmation: true,
  Enabled: true,
  Platforms: { Windows: 'win.bat', macOS: '', Linux: '' },
  Arguments: { Windows: '', macOS: '', Linux: '' },
  Timeout: 15000,
  ConsoleFilter: { Mode: 'none', Pattern: '', Strip: false },
};

test('Script.json carries PowerAction only when the script restarts or shuts down', () => {
  // A script without it stays byte for byte as it is: no new checksum, no deployment.
  assert.equal(NormalizeScriptConfig({ ...Plain }, 'Restart').changed, false);
  for (const PowerAction of ['Restart', 'Shutdown']) {
    const Kept = NormalizeScriptConfig({ ...Plain, PowerAction }, 'Restart');
    assert.equal(Kept.changed, false);
    assert.deepEqual(Kept.errors, []);
    assert.equal(Kept.config.PowerAction, PowerAction);
  }
  const None = NormalizeScriptConfig({ ...Plain, PowerAction: 'None' }, 'Restart');
  assert.equal('PowerAction' in None.config, false);
  assert.deepEqual(None.errors, []);
  for (const Bad of ['restart', true, 1, null, {}]) {
    const Result = NormalizeScriptConfig({ ...Plain, PowerAction: Bad }, 'Restart');
    assert.equal('PowerAction' in Result.config, false);
    assert.match(Result.errors.join(' '), /"PowerAction"/);
  }
});

function manager(t, Config) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-power-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const File = path.join(Dir, 'Restart', 'Script.json');
  fs.mkdirSync(path.dirname(File));
  fs.writeFileSync(File, JSON.stringify(Config));
  fs.writeFileSync(path.join(Dir, 'Restart', 'win.bat'), 'shutdown -r');
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js'),
    {
      '../Logger': { CreateLogger: () => new Proxy({}, { get: () => () => {} }) },
      '../AppData': { Manager: { GetScriptsDirectory: () => Dir } },
      '@showtrak/protocol/runtime': { ChecksumFile: async () => 'sum' },
      '../Broadcast': { Manager: { emit: () => {} } },
      './directory-watcher': { EnsureScriptDirectoryWatcher: () => {} },
    }
  );
  return { Manager, Stored: () => JSON.parse(fs.readFileSync(File, 'utf8')).PowerAction };
}

test('the editor reads and saves it', async (t) => {
  const { Manager, Stored } = manager(t, Plain);
  let [, Editable] = await Manager.GetEditable('Restart');
  assert.equal(Editable.powerAction, 'None');
  await Manager.SaveFields('Restart', { ...Editable, powerAction: 'Restart' });
  assert.equal(Stored(), 'Restart');
  [, Editable] = await Manager.GetEditable('Restart');
  assert.equal(Editable.powerAction, 'Restart');
  await Manager.SaveFields('Restart', { ...Editable, powerAction: 'None' });
  assert.equal(Stored(), undefined);
});

test('an editor that does not know it leaves it as it is', async (t) => {
  const { Manager, Stored } = manager(t, { ...Plain, PowerAction: 'Shutdown' });
  const [, { powerAction, ...Older }] = await Manager.GetEditable('Restart');
  assert.equal(powerAction, 'Shutdown');
  await Manager.SaveFields('Restart', { ...Older, description: 'Edited elsewhere' });
  assert.equal(Stored(), 'Shutdown');
});
