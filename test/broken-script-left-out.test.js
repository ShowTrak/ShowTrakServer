// One broken Script.json among the scripts: what the clients are sent, and the
// fingerprint that decides whether a client is deployed to again.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');

const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-broken-'));
test.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
const write = (ID, Text) => {
  fs.mkdirSync(path.join(Dir, ID), { recursive: true });
  fs.writeFileSync(path.join(Dir, ID, 'Script.json'), Text);
  fs.writeFileSync(path.join(Dir, ID, 'run.sh'), 'echo hi');
};
const config = (Name) =>
  JSON.stringify({ Name, Enabled: true, Elevated: true, Platforms: { Linux: 'run.sh' } });

const Notes = [];
const { Manager } = loadWithMocks(
  path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js'),
  {
    '../Logger': { CreateLogger: () => ({ error() {}, warn() {}, log() {} }) },
    '../AppData': { Manager: { GetScriptsDirectory: () => Dir } },
    '../Broadcast': { Manager: { emit: (Event, ...Args) => Notes.push([Event, ...Args]) } },
    './directory-watcher': { EnsureScriptDirectoryWatcher() {} },
  }
);

// The hash of the released clients (3.31.0 and 3.32.1), over what they receive.
function reportedBy(Received) {
  const Wire = JSON.parse(JSON.stringify(Received));
  const Files = (Script) =>
    Script.Files.map(({ Path, Type, Checksum }) => ({
      Path,
      Type,
      Checksum: Checksum || null,
    })).sort((A, B) => A.Path.localeCompare(B.Path));
  const Entries = Wire.map((Script) => ({
    ID: Script.ID,
    Name: Script.Name,
    Description: Script.Description,
    Colour: Script.Colour,
    Weight: Script.Weight,
    Confirmation: Script.Confirmation,
    Timeout: typeof Script.Timeout === 'number' ? Script.Timeout : 15000,
    Enabled: Script.isEnabled,
    Platforms: Script.Platforms,
    Arguments: Script.Arguments,
    ConsoleFilter: {
      Mode: Script.ConsoleFilter.Mode,
      Pattern: Script.ConsoleFilter.Pattern,
      Strip: Script.ConsoleFilter.Strip === true,
    },
    isValid: Script.isValid !== false,
    ParseError: Script.ParseError || '',
    Files: Files(Script),
  })).sort((A, B) => A.ID.localeCompare(B.ID));
  return crypto.createHash('sha256').update(JSON.stringify(Entries)).digest('hex');
}
const sent = async (ID) => (await Manager.GetScriptsForClients()).find((S) => S.ID === ID);

test.beforeEach(async () => {
  write('Good', config('Good'));
  write('Bad', config('Bad'));
  await Manager.ReloadScripts();
  Notes.length = 0;
});

test('the clients are sent the broken script as one with nothing to run and no files', async () => {
  write('Bad', '{ "Name": ');
  await Manager.ReloadScripts();
  const Bad = await sent('Bad');
  // Listed and valid: a client fails the deployment over an invalid entry, and deletes
  // the folder of a script that is not listed.
  assert.equal(Bad.isValid, true);
  // No files: a client takes nothing out of the folder of such a script.
  assert.deepEqual(Bad.Files, []);
  assert.equal(Bad.isEnabled, false);
  assert.equal(Bad.Elevated, false);
  assert.deepEqual(Object.values(Bad.Platforms).filter(Boolean), []);
  assert.deepEqual(Bad.CompatiblePlatforms, []);
  const Good = await sent('Good');
  assert.equal(Good.isEnabled, true);
  assert.equal(Good.Files.length, 2);
  // The operator's list still has the error.
  assert.match((await Manager.Get('Bad')).ParseError, /^Invalid JSON/);
});

test('a client that has everything but the broken script is up to date, and stays so', async () => {
  const Before = await Manager.GetDeploymentFingerprint();
  write('Bad', '{ "Name": ');
  await Manager.ReloadScripts();
  const Reported = reportedBy(await Manager.GetScriptsForClients());
  assert.notEqual(await Manager.GetDeploymentFingerprint(), Before);
  assert.equal(await Manager.IsCurrentDeployment(Reported), true);
  await Manager.ReloadScripts();
  assert.equal(await Manager.IsCurrentDeployment(Reported), true);
  // Broken in another way: still nothing to send.
  write('Bad', '{ "Name": "Bad", ]');
  await Manager.ReloadScripts();
  assert.equal(await Manager.IsCurrentDeployment(Reported), true);
});

test('once the file is mended the script is sent as before', async () => {
  const Before = await Manager.GetDeploymentFingerprint();
  write('Bad', 'nonsense');
  await Manager.ReloadScripts();
  const Reported = reportedBy(await Manager.GetScriptsForClients());
  write(
    'Bad',
    fs.readFileSync(path.join(Dir, 'Good', 'Script.json'), 'utf8').replace('Good', 'Bad')
  );
  await Manager.ReloadScripts();
  assert.equal(await Manager.IsCurrentDeployment(Reported), false);
  assert.equal(await Manager.GetDeploymentFingerprint(), Before);
  assert.equal((await sent('Bad')).Files.length, 2);
});

test('a Script.json that cannot be read is left out in the same way, and said', async () => {
  fs.rmSync(path.join(Dir, 'Bad', 'Script.json'));
  fs.mkdirSync(path.join(Dir, 'Bad', 'Script.json'));
  try {
    await Manager.ReloadScripts();
    assert.deepEqual((await sent('Bad')).Files, []);
    assert.equal((await sent('Good')).Files.length, 2);
    assert.match((await Manager.Get('Bad')).ParseError, /^Failed to read Script\.json/);
    assert.deepEqual(
      Notes.filter(([Event]) => Event === 'Notify').map(([, Text]) => Text),
      ['Script.json for Bad could not be read']
    );
  } finally {
    fs.rmSync(path.join(Dir, 'Bad'), { recursive: true });
  }
});
