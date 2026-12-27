// The same against groups in a real database.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const M = (P) => require(path.join(__dirname, '..', 'dist', P));
let DB, Groups, Monitors, Dummies, Helpers, AppData;
test.before(async () => {
  AppData = M('Modules/AppData').Manager;
  await AppData.Initialize();
  DB = M('Modules/DB').Manager;
  await DB.Ready();
  Groups = M('Modules/GroupManager').Manager;
  Monitors = M('Modules/MonitoringTargetManager').Manager;
  Dummies = M('Modules/DummyClientManager').Manager;
  Helpers = M('Modules/OSC/osc-route-helpers.js');
});
test.after(async () => {
  await Monitors.Shutdown();
  await Dummies.Shutdown();
  await DB.Shutdown();
});

test('a group addressed by its slug is that group, not the one whose ID is the same number', async () => {
  for (const T of ['Spare', '3', '1']) await Groups.Create(T); // IDs 1, 2, 3
  const [, All] = await Groups.GetAll();
  const Got = {};
  for (const G of All)
    Got[`${G.Title} (slug ${G.Slug})`] = (await Helpers.resolveGroupByKey(G.Slug)).Title;
  assert.deepEqual(Got, { 'Spare (slug Spare)': 'Spare', '3 (slug 3)': '3', '1 (slug 1)': '1' });
});
