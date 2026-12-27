// Alerts about a monitor that was deleted.
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const { boot, settle } = require('../test-support/client-alerts-harness');
const { ALERT_BASELINE_SETTLE_MS } = require('../dist/Modules/Config/constants');
test.afterEach(() => mock.timers.reset());

test('a monitor that is gone is not announced offline', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const H = await boot({ rules: ['CLIENT_OFFLINE'] });
  // First seen unreachable, then deleted: no further update ever arrives.
  await H.Alerts.HandleMonitoringTargetUpdated({
    TargetID: 7,
    Name: 'Switch',
    Online: false,
    LastChecked: 1,
    Address: '10.0.0.9',
    Checks: [],
  });
  await settle();
  if (H.Alerts.ForgetMonitor) H.Alerts.ForgetMonitor(7, []); // what the bridge does on MonitoringTargetDeleted
  mock.timers.setTime(Date.now() + ALERT_BASELINE_SETTLE_MS + 1);
  const Raised = await H.Alerts.FlushSettledBaselineFaults(ALERT_BASELINE_SETTLE_MS, []);
  assert.equal(Raised, 0);
});
