// Opening a show must leave its clients in the groups its file has them in. The
// same machines are often in several shows, and groups are numbered per show, so
// the check for groups that no longer exist may only look at the clients of the
// show just opened, never at those of the show that was open before.
//
// Real database, show files, client manager and group manager, behind the app's
// own ReinitializeSystem.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { boot } = require('../test-support/client-alerts-harness');
const Bridge = require('../test-support/broadcast-bridge-harness');

const D = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const quiet = { CreateLogger: () => new Proxy({}, { get: () => () => {} }) };
const none = { Manager: {} };

let Shows;
test.before(async () => {
  Shows = await Setup();
});
test.after(() => {
  Bridge.restore();
  if (Shows) fs.rmSync(Shows.Dir, { recursive: true, force: true });
});

async function Setup() {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grp-'));
  const { db: DB, Clients, bus } = await boot({ rules: [] });
  const { Manager: Groups } = loadWithMocks(D('GroupManager', 'index.js'), {
    '../Logger': quiet,
    '../DB': { Manager: DB },
    '../Broadcast': { Manager: bus },
    '../ClientManager': { Manager: Clients },
    '../MonitoringTargetManager': none,
    '../DummyClientManager': none,
    '../FreeKioskManager': none,
  });
  const { Manager: Files } = loadWithMocks(D('BackupManager', 'index.js'), {
    '../Logger': quiet,
    '../DB': { Manager: DB },
    '../Broadcast': { Manager: Bridge.bus },
    '../AppData': {
      Manager: {
        GetStateFilePath: () => path.join(Dir, 'state.json'),
        GetBackupsDirectory: () => path.join(Dir, 'Backups'),
      },
    },
  });
  for (const Name of ['ClearCache', 'GetAll', 'BackfillSlugs']) {
    Bridge.clientMgr[Name] = (...Args) => Clients[Name](...Args);
  }
  for (const Name of ['ReconcileOrphanedGroups', 'GetAll', 'BackfillSlugs']) {
    Bridge.groupMgr[Name] = (...Args) => Groups[Name](...Args);
  }

  // Resolves when the app has loaded the show, which it says last of all.
  const Loaded = async (Work) => {
    const Done = once(Bridge.bus, 'ClientVariablesChanged');
    const [Err] = await Work();
    assert.equal(Err, null);
    await Done;
  };
  const FileOf = (Name) => path.join(Dir, `${Name}.ShowTrak`);
  const InGroups = async () => {
    const [, Rows] = await DB.All('SELECT UUID, GroupID FROM Clients ORDER BY UUID');
    return Object.fromEntries(Rows.map((Row) => [Row.UUID, Row.GroupID]));
  };

  return {
    Dir,
    FileOf,
    InGroups,
    // Make a show file: { GroupID: Title } and { UUID: GroupID }.
    async Make(Name, GroupTitles, ClientGroups) {
      await Loaded(() => Files.New(FileOf(Name)));
      for (const [GroupID, Title] of Object.entries(GroupTitles)) {
        await DB.Run('INSERT INTO Groups (GroupID, Title, Slug, Weight) VALUES (?, ?, ?, 10)', [
          Number(GroupID),
          Title,
          Title.toLowerCase(),
        ]);
      }
      for (const [UUID, GroupID] of Object.entries(ClientGroups)) {
        await DB.Run(
          'INSERT INTO Clients (UUID, Hostname, Slug, GroupID, Timestamp) VALUES (?, ?, ?, ?, 1)',
          [UUID, UUID, UUID, GroupID]
        );
      }
      assert.equal((await Files.Save(FileOf(Name)))[0], null);
    },
    Open: (Name) => Loaded(() => Files.Open(FileOf(Name))),
    Save: (Name) => Files.Save(FileOf(Name)),
    Unsaved: () => Files.HasUnsavedChanges(),
    // What the window is told, which reads the list in memory.
    async Shown() {
      const [, List] = await Clients.GetAll();
      return Object.fromEntries(List.map((C) => [C.UUID, C.GroupID]).sort());
    },
  };
}

// Open Name with nothing else done, and expect it exactly as its file has it.
async function OpensUntouched(Name, Expected) {
  const Before = fs.readFileSync(Shows.FileOf(Name));
  await Shows.Open(Name);
  assert.deepEqual(await Shows.InGroups(), Expected, `${Name}: the working show`);
  assert.deepEqual(await Shows.Shown(), Expected, `${Name}: the list on screen`);
  assert.equal(await Shows.Unsaved(), false, `${Name}: opening is not an edit`);
  assert.ok(Before.equals(fs.readFileSync(Shows.FileOf(Name))), `${Name}: the file`);
}

test('clients keep their groups when a show with other groups was open before', async () => {
  const InA = { foh: 4, media: 1, 'only-a': 4 };
  const InB = { foh: 1, media: 2, 'only-b': 2 };
  await Shows.Make('A', { 1: 'Stage', 4: 'Video' }, InA);
  await Shows.Make('B', { 1: 'Stage', 2: 'FOH' }, InB);

  await OpensUntouched('A', InA);
  await OpensUntouched('B', InB); // B has no group 4, where foh was in A
  await OpensUntouched('A', InA); // A has no group 2, where media was in B

  assert.equal((await Shows.Save('A'))[0], null);
  await OpensUntouched('B', InB);
  await OpensUntouched('A', InA); // and the save wrote them as they were
});

test('a group with the same name and another number keeps its clients', async () => {
  await Shows.Make('C', { 7: 'Stage' }, { foh: 7 });
  await Shows.Make('D', { 3: 'Stage' }, { foh: 3 });
  await OpensUntouched('C', { foh: 7 });
  await OpensUntouched('D', { foh: 3 });
  await OpensUntouched('C', { foh: 7 });
});

test('a client whose group is gone from its own show is still moved to no group', async () => {
  await Shows.Make('F', { 9: 'Video' }, { foh: 9, media: 9 });
  await Shows.Make('G', { 1: 'Stage' }, { foh: 9, media: 1 });
  await Shows.Open('F'); // group 9 exists here, and must not vouch for G's
  await Shows.Open('G');
  assert.deepEqual(await Shows.InGroups(), { foh: null, media: 1 });
  assert.deepEqual(await Shows.Shown(), { foh: null, media: 1 });
  assert.equal(await Shows.Unsaved(), true, 'the repair is there to be saved');
});

test('an orphaned client is moved to no group when the show before did not have it', async () => {
  await Shows.Make('H', { 1: 'Stage' }, { media: 1 });
  await Shows.Make('I', { 1: 'Stage' }, { foh: 9 });
  await Shows.Open('H');
  await Shows.Open('I');
  assert.deepEqual(await Shows.InGroups(), { foh: null });
});
