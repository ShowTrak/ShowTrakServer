// ClientManager against a real SQLite database: ReplaceClient (moving a
// client's settings, critical rows, alert rules, tag scopes, script whitelists
// and FOG link to a new UUID) and unassigned client slots (CreateUnassigned, and
// filling a slot with a real device).
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadClientManager } = require('../test-support/client-manager-harness');

test('ClientManager.ReplaceClient migrates settings and UUID references', async () => {
  const { Manager, DB } = await loadClientManager();

  await Manager.Create('legacy-client');
  const [, legacy] = await Manager.Get('legacy-client');
  await legacy.SetNickname('Front Desk');
  await legacy.SetGroupID(12);
  await legacy.SetWeight(55);
  await legacy.SetHostname('custom-host');

  await Manager.SetUSBDeviceList('legacy-client', [
    {
      SerialNumber: 'ABC123',
      ManufacturerName: 'Test',
      ProductName: 'Drive',
    },
  ]);
  await Manager.MarkUSBDeviceCritical('legacy-client', { SerialNumber: 'ABC123' });
  await Manager.MarkApplicationCritical('legacy-client', { Name: 'Spotify' });

  const scope = {
    Workspace: false,
    Groups: [],
    Clients: ['legacy-client'],
  };
  const actions = [
    {
      Type: 'http-api',
      Settings: {
        Route: '/test',
        UUID: 'legacy-client',
      },
    },
  ];
  const [ruleInsertErr] = await DB.Run(
    'INSERT INTO AlertRules (Title, Scope, TriggerType, TriggerConfig, Actions, Enabled, Timestamp, UpdatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      'Replace Rule',
      JSON.stringify(scope),
      'CLIENT_OFFLINE',
      JSON.stringify({}),
      JSON.stringify(actions),
      1,
      Date.now(),
      Date.now(),
    ]
  );
  assert.equal(ruleInsertErr, null);

  const [replaceErr] = await Manager.ReplaceClient('legacy-client', 'replacement-client');
  assert.equal(replaceErr, null);

  assert.equal(await Manager.Exists('legacy-client'), false);
  assert.equal(await Manager.Exists('replacement-client'), true);

  const [, replacement] = await Manager.Get('replacement-client');
  assert.equal(replacement.Nickname, 'Front Desk');
  assert.equal(replacement.GroupID, 12);
  assert.equal(replacement.Weight, 55);
  assert.equal(replacement.Hostname, 'custom-host');

  assert.deepEqual(await Manager.IsUSBDeviceCritical('replacement-client', 'ABC123'), [null, true]);
  assert.deepEqual(await Manager.IsApplicationCritical('replacement-client', 'Spotify'), [
    null,
    true,
  ]);

  const [, updatedRuleRow] = await DB.Get('SELECT Scope, Actions FROM AlertRules WHERE Title = ?', [
    'Replace Rule',
  ]);
  const updatedScope = JSON.parse(updatedRuleRow.Scope);
  const updatedActions = JSON.parse(updatedRuleRow.Actions);
  assert.ok(updatedScope.Clients.includes('replacement-client'));
  assert.ok(!updatedScope.Clients.includes('legacy-client'));
  assert.equal(updatedActions[0].Settings.UUID, 'replacement-client');
});

test('ClientManager.ReplaceClient carries tag scopes and script whitelists across, and drops the FOG link', async () => {
  const { Manager, DB, events } = await loadClientManager();
  await Manager.Create('slot-client');

  const scopeNaming = (uuids) =>
    JSON.stringify({ Workspace: false, Groups: [3], Clients: uuids, Tags: [] });
  await DB.Run('INSERT INTO Tags (Slug, Scope) VALUES (?, ?)', [
    'stage-left',
    scopeNaming(['slot-client', 'other-client']),
  ]);
  await DB.Run('INSERT INTO Tags (Slug, Scope) VALUES (?, ?)', [
    'untouched',
    scopeNaming(['other-client']),
  ]);
  // An unparseable scope that happens to contain the UUID is left as it was.
  await DB.Run('INSERT INTO Tags (Slug, Scope) VALUES (?, ?)', ['broken', '{slot-client']);
  await DB.Run('INSERT INTO ScriptWhitelists (ScriptID, Scope, UpdatedAt) VALUES (?, ?, ?)', [
    'restart-show',
    scopeNaming(['slot-client']),
    1,
  ]);
  await DB.Run(
    'INSERT INTO FogHosts (UUID, FogHostID, FogHostName, Timestamp) VALUES (?, ?, ?, ?)',
    ['slot-client', 42, 'booth-pc', 1]
  );
  await DB.Run(
    'INSERT INTO FogTasks (UUID, FogHostID, FogHostName, FogTaskID, TaskTypeID, TaskTypeName, StateID, CreatedAt, UpdatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ['slot-client', 42, 'booth-pc', 7, 1, 'Deploy', 4, 1, 1]
  );

  events.length = 0;
  const [replaceErr] = await Manager.ReplaceClient('slot-client', 'real-client');
  assert.equal(replaceErr, null);

  const tagScope = async (slug) =>
    (await DB.Get('SELECT Scope FROM Tags WHERE Slug = ?', [slug]))[1].Scope;
  assert.deepEqual(JSON.parse(await tagScope('stage-left')).Clients, [
    'real-client',
    'other-client',
  ]);
  assert.deepEqual(JSON.parse(await tagScope('stage-left')).Groups, [3]);
  assert.deepEqual(JSON.parse(await tagScope('untouched')).Clients, ['other-client']);
  assert.equal(await tagScope('broken'), '{slot-client');

  const [, whitelist] = await DB.Get(
    'SELECT Scope, UpdatedAt FROM ScriptWhitelists WHERE ScriptID = ?',
    ['restart-show']
  );
  assert.deepEqual(JSON.parse(whitelist.Scope).Clients, ['real-client']);
  assert.ok(whitelist.UpdatedAt > 1);

  const [, oldLink] = await DB.Get('SELECT * FROM FogHosts WHERE UUID = ?', ['slot-client']);
  assert.equal(oldLink, undefined);
  // Host 42 is the old machine: a task scheduled on the new one would image it.
  const [, newLink] = await DB.Get('SELECT FogHostID FROM FogHosts WHERE UUID = ?', [
    'real-client',
  ]);
  assert.equal(newLink, undefined);
  const [, task] = await DB.Get('SELECT UUID FROM FogTasks WHERE FogTaskID = ?', [7]);
  assert.equal(task.UUID, 'real-client');

  // The UIs are told to re-read what changed.
  for (const event of ['TagListChanged', 'ScriptsUpdated', 'FogTasksUpdated']) {
    assert.ok(events.includes(event), `expected ${event}`);
  }
});

test('ClientManager.ReplaceClient rejects replacing an online client', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('online-client');
  const [, online] = await Manager.Get('online-client');
  online.SetOnline(true);

  const [replaceErr] = await Manager.ReplaceClient('online-client', 'replacement-client');
  assert.match(String(replaceErr), /offline/i);
});

test('ClientManager.CreateUnassigned persists reserved slots with filler details', async () => {
  const { Manager, DB, events } = await loadClientManager();

  const [err, created] = await Manager.CreateUnassigned('Stage Left', 3);
  assert.equal(err, null);
  assert.equal(created.length, 3);

  // A batch is numbered so the slots are tellable apart before being renamed.
  assert.deepEqual(
    created.map((c) => c.Nickname),
    ['Stage Left 1', 'Stage Left 2', 'Stage Left 3']
  );
  // Random UUIDs: nothing will ever connect with them.
  assert.equal(new Set(created.map((c) => c.UUID)).size, 3);
  for (const slot of created) {
    assert.equal(slot.Unassigned, true);
    assert.equal(slot.OperatingSystem, 'Windows');
    assert.equal(slot.Online, false);
  }

  const [, rows] = await DB.All('SELECT * FROM Clients ORDER BY Nickname', []);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].Unassigned, 1);
  assert.equal(rows[0].Hostname, 'Stage Left 1');
  assert.equal(rows[0].Version, 'X.X.X');

  assert.ok(events.includes('ClientListChanged'));
});

test('ClientManager.CreateUnassigned keeps the bare name for a single slot', async () => {
  const { Manager } = await loadClientManager();

  const [, created] = await Manager.CreateUnassigned('FOH Mac', 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].Nickname, 'FOH Mac');
});

test('ClientManager.CreateUnassigned rejects a bad name or count', async () => {
  const { Manager } = await loadClientManager();

  assert.match(String((await Manager.CreateUnassigned('', 1))[0]), /name is required/i);
  assert.match(String((await Manager.CreateUnassigned('Rig', 0))[0]), /positive integer/i);
  assert.match(String((await Manager.CreateUnassigned('Rig', 2.5))[0]), /positive integer/i);
});

test('ClientManager re-hydrates the Unassigned flag as a boolean from sqlite', async () => {
  const { Manager } = await loadClientManager();
  await Manager.CreateUnassigned('Slot', 1);
  await Manager.Create('real-client');

  // Force a reload so the entities are rebuilt from the stored 0/1 integers.
  Manager.Initialized = false;
  await Manager.Init();

  const [, all] = await Manager.GetAll();
  const slot = all.find((c) => c.Nickname === 'Slot');
  const real = all.find((c) => c.UUID === 'real-client');
  assert.equal(slot.Unassigned, true);
  assert.equal(real.Unassigned, false);
});

test('ClientManager.ReplaceClient clears the Unassigned flag when a slot is filled', async () => {
  const { Manager, DB } = await loadClientManager();

  const [, created] = await Manager.CreateUnassigned('Spare', 1);
  const slotUUID = created[0].UUID;

  const [replaceErr, filled] = await Manager.ReplaceClient(slotUUID, 'real-device');
  assert.equal(replaceErr, null);
  assert.equal(filled.UUID, 'real-device');
  // Filling the slot promotes it to an ordinary client, in memory...
  assert.equal(filled.Unassigned, false);

  // ...and in the row, within the same transaction that re-keyed it.
  const [, row] = await DB.Get('SELECT * FROM Clients WHERE UUID = ?', ['real-device']);
  assert.equal(row.Unassigned, 0);
  assert.equal(row.Nickname, 'Spare');

  const [, oldRow] = await DB.Get('SELECT * FROM Clients WHERE UUID = ?', [slotUUID]);
  assert.equal(oldRow, undefined);
});

test('ClientManager.ReplaceClient migrates critical USB-name rows in the database', async () => {
  const { Manager, DB } = await loadClientManager();

  await Manager.Create('legacy-names');
  await Manager.MarkUSBNameCritical('legacy-names', {
    ManufacturerName: 'Acme',
    ProductName: 'Widget',
  });

  // The row lands under the old UUID.
  const [, beforeRow] = await DB.Get('SELECT UUID FROM CriticalUSBDeviceNames WHERE UUID = ?', [
    'legacy-names',
  ]);
  assert.ok(beforeRow, 'critical USB-name row should exist under the old UUID');

  const [replaceErr] = await Manager.ReplaceClient('legacy-names', 'replacement-names');
  assert.equal(replaceErr, null);

  // After the rename it must follow the client to the new UUID, not be orphaned
  // under the old one, which was the pre-fix behaviour (in-memory rekey only).
  const [, oldRow] = await DB.Get('SELECT UUID FROM CriticalUSBDeviceNames WHERE UUID = ?', [
    'legacy-names',
  ]);
  assert.equal(oldRow, undefined, 'no critical USB-name row should remain under the old UUID');

  const [, newRow] = await DB.Get('SELECT UUID FROM CriticalUSBDeviceNames WHERE UUID = ?', [
    'replacement-names',
  ]);
  assert.ok(newRow, 'critical USB-name row should be re-keyed to the new UUID');
});
