// A slug made unique, in a real database.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const M = (P) => require(path.join(__dirname, '..', 'dist', P));
let DB, Monitors, Dummies, AppData;
test.before(async () => {
  AppData = M('Modules/AppData').Manager;
  await AppData.Initialize();
  DB = M('Modules/DB').Manager;
  await DB.Ready();
  Monitors = M('Modules/MonitoringTargetManager').Manager;
  Dummies = M('Modules/DummyClientManager').Manager;
});
test.after(async () => {
  await Monitors.Shutdown();
  await Dummies.Shutdown();
  await DB.Shutdown();
});

test('a slug made unique still fits the 64 character limit and can be saved back', async () => {
  const Long = 'L'.repeat(64);
  await Monitors.Create({ Nickname: Long, Checks: [], Interval: 60000 });
  const [, Second] = await Monitors.Create({ Nickname: Long, Checks: [], Interval: 60000 });
  const [Err] = await Monitors.Update(Second.TargetID, { Nickname: Long, Slug: Second.Slug });
  assert.deepEqual({ Length: Second.Slug.length <= 64, Err }, { Length: true, Err: null });
});
