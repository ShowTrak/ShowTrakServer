// The SDK API key and its on/off switch belong to this installation: opening,
// creating or saving a show leaves them alone. Real show files (sqlite), the
// real install settings file and the real settings table; only the app data
// folder is a throwaway one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadDB } = require('../test-support/db-harness');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { CreateInstallSettingsStore } = require('../dist/Modules/SettingsManager/install-settings');

const DIST = path.join(__dirname, '..', 'dist', 'Modules');
const KEY = 'k'.repeat(48);
const OTHER_KEY = 'o'.repeat(48);
const quiet = new Proxy({}, { get: () => () => {} });

// `close` goes first: Windows does not delete a database that is still open.
function tempDir(t, close = async () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-sdk-key-'));
  t.after(async () => {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** An installation: its working database, its install settings, its settings. */
async function install(t, { show = {}, file = null } = {}) {
  const dir = tempDir(t, () => DB.Shutdown());
  const { Manager: DB } = loadDB(dir);
  await DB.Ready();
  await fillShow(DB, show);
  const installFile = path.join(dir, 'install-settings.json');
  if (file) fs.writeFileSync(installFile, JSON.stringify(file));
  const store = CreateInstallSettingsStore(() => installFile);
  const events = [];
  const start = () =>
    loadWithMocks(path.join(DIST, 'SettingsManager', 'index.js'), {
      '../Logger': { CreateLogger: () => quiet },
      '../Broadcast': { Manager: { emit: (event) => events.push(event) } },
      '../DB': { Manager: DB },
      './install-settings': { CreateInstallSettingsStore: () => store },
    }).Manager;
  const stored = () => JSON.parse(fs.readFileSync(installFile, 'utf8'));
  return { dir, DB, start, stored, store, events };
}

async function fillShow(DB, values) {
  for (const [key, value] of Object.entries(values)) {
    const [err] = await DB.Run('INSERT OR REPLACE INTO Settings (Key, Value) VALUES (?, ?)', [
      key,
      value,
    ]);
    assert.equal(err, null);
  }
}

/** A show file as an earlier version saved it, with these settings in it. */
async function oldShowFile(t, values) {
  const dir = tempDir(t);
  const { Manager: DB } = loadDB(dir);
  await DB.Ready();
  await fillShow(DB, values);
  const file = path.join(dir, 'old.ShowTrak');
  const [err] = await DB.SnapshotTo(file);
  assert.equal(err, null);
  await DB.Shutdown();
  return file;
}

async function showSettings(DB) {
  const [err, rows] = await DB.All('SELECT Key, Value FROM Settings');
  assert.equal(err, null);
  return Object.fromEntries(rows.map((row) => [row.Key, row.Value]));
}

test('the first start after the update keeps the key and switch integrations already use', async (t) => {
  const { start, stored } = await install(t, {
    show: { SDK_API_KEY: KEY, SDK_API_ENABLED: 0 },
  });
  const Settings = start();
  assert.equal(await Settings.GetValue('SDK_API_KEY'), KEY);
  assert.equal(await Settings.GetValue('SDK_API_ENABLED'), false);
  assert.equal(stored().SDK_API_KEY, KEY);
  assert.equal(stored().SDK_API_ENABLED, 0);
});

test('an old show with another key and the API off opens without changing either', async (t) => {
  const { DB, start, stored } = await install(t, { show: { SDK_API_KEY: KEY } });
  const Settings = start();
  assert.equal(await Settings.GetValue('SDK_API_KEY'), KEY);

  const file = await oldShowFile(t, {
    SDK_API_KEY: OTHER_KEY,
    SDK_API_ENABLED: 0,
    MONITORING_DEFAULT_INTERVAL_MS: 7000,
  });
  const [err] = await DB.ReplaceWithFile(file);
  assert.equal(err, null);
  await Settings.Reload();

  assert.equal(await Settings.GetValue('MONITORING_DEFAULT_INTERVAL_MS'), 7000, 'show not open');
  assert.equal(await Settings.GetValue('SDK_API_KEY'), KEY);
  assert.equal(await Settings.GetValue('SDK_API_ENABLED'), true);
  assert.equal(stored().SDK_API_KEY, KEY);

  // And after a restart with that show still open.
  const Restarted = start();
  assert.equal(await Restarted.GetValue('SDK_API_KEY'), KEY);
  assert.equal(await Restarted.GetValue('SDK_API_ENABLED'), true);
});

test('a new, empty show keeps the key and is given no copy of it', async (t) => {
  const { DB, start } = await install(t, { show: { SDK_API_KEY: KEY } });
  const Settings = start();
  await Settings.GetValue('SDK_API_KEY');
  const [err] = await DB.ResetToEmpty();
  assert.equal(err, null);
  await Settings.Reload();
  assert.equal(await Settings.GetValue('SDK_API_KEY'), KEY);
  assert.deepEqual(await showSettings(DB), {});
});

test('a changed key goes to the installation, and the show is not marked as edited', async (t) => {
  const { DB, start, stored, events } = await install(t);
  const Settings = start();
  await Settings.Init();
  DB.MarkClean();
  const [err] = await Settings.Set('SDK_API_KEY', OTHER_KEY);
  assert.equal(err, null);
  assert.equal(stored().SDK_API_KEY, OTHER_KEY);
  assert.deepEqual(await showSettings(DB), {});
  assert.equal(await DB.HasUnsavedChanges(), false);
  assert.ok(events.includes('SdkSettingsChanged'));

  events.length = 0;
  await Settings.Set('SDK_API_ENABLED', false);
  assert.ok(events.includes('SdkSettingsChanged'));
});

test('a show saved by this version keeps the layout older versions read, old rows included', async (t) => {
  // An older server reads the key from the show's Settings table. A show that
  // had one keeps it, untouched, so going back to that server still works.
  const { dir, DB, start } = await install(t, {
    show: { SDK_API_KEY: KEY, SDK_API_ENABLED: 1, MONITORING_DEFAULT_INTERVAL_MS: 7000 },
  });
  const Settings = start();
  await Settings.Set('SDK_API_KEY', OTHER_KEY);
  const file = path.join(dir, 'new.ShowTrak');
  const [saveErr] = await DB.SnapshotTo(file);
  assert.equal(saveErr, null);

  const other = await install(t);
  const [openErr] = await other.DB.ReplaceWithFile(file);
  assert.equal(openErr, null);
  const Rows = await showSettings(other.DB);
  assert.equal(Rows.SDK_API_KEY, KEY);
  assert.ok(!Object.values(Rows).includes(OTHER_KEY), 'the new key left with the show');
  assert.equal(String(Rows.MONITORING_DEFAULT_INTERVAL_MS), '7000');
});

test('opening a show keeps the key while the install settings cannot be read', async (t) => {
  // A virus scanner or a backup can hold the file for a moment. Taking the
  // show's key then would cut every integration off.
  const { DB, start, store, stored } = await install(t, { file: { SDK_API_KEY: KEY } });
  const Settings = start();
  assert.equal(await Settings.GetValue('SDK_API_KEY'), KEY);
  await fillShow(DB, { SDK_API_KEY: OTHER_KEY });

  const { GetAll, AddMissing } = store;
  store.GetAll = async () => [null, []];
  store.AddMissing = async () => [new Error('EBUSY'), null];
  await Settings.Reload();
  assert.equal(await Settings.GetValue('SDK_API_KEY'), KEY);

  Object.assign(store, { GetAll, AddMissing });
  await Settings.Reload();
  assert.equal(await Settings.GetValue('SDK_API_KEY'), KEY);
  assert.equal(stored().SDK_API_KEY, KEY);
});

const SHUTDOWN = 'SYSTEM_ALLOW_SHUTDOWN_OVER_OSC_HTTP';

test('shutdown over OSC and HTTP is off in a new installation, and stays off after a restart', async (t) => {
  const { start, stored } = await install(t);
  const Settings = start();
  assert.equal(await Settings.GetValue(SHUTDOWN), false);
  const [err] = await Settings.Set('SDK_API_KEY', KEY);
  assert.equal(err, null);
  assert.equal(await start().GetValue(SHUTDOWN), false);
  assert.equal(stored()[SHUTDOWN], false);
});

test('shutdown over OSC and HTTP goes on working in an installation that was there before', async (t) => {
  const FromShow = await install(t, { show: { SDK_API_KEY: KEY } });
  assert.equal(await FromShow.start().GetValue(SHUTDOWN), true);
  const FromFile = await install(t, { file: { SDK_API_KEY: KEY } });
  const Settings = FromFile.start();
  assert.equal(await Settings.GetValue(SHUTDOWN), true);

  // Turned off there, it is off for good, whichever show is opened.
  const [err] = await Settings.Set(SHUTDOWN, false);
  assert.equal(err, null);
  const [openErr] = await FromFile.DB.ReplaceWithFile(await oldShowFile(t, { [SHUTDOWN]: 1 }));
  assert.equal(openErr, null);
  await Settings.Reload();
  assert.equal(await Settings.GetValue(SHUTDOWN), false);
  assert.equal(await FromFile.start().GetValue(SHUTDOWN), false);
});
