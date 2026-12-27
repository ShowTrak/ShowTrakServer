// A fault held at start-up that a restart of the client ended.
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const { boot, settle } = require('../test-support/client-alerts-harness');
const { ALERT_BASELINE_SETTLE_MS } = require('../dist/Modules/Config/constants');
test.afterEach(() => mock.timers.reset());
const apps = (Items) => ({
  SampledAt: Date.now(),
  TotalCount: Items.length,
  Truncated: false,
  Items,
  Status: { State: 'ok', Message: null, Platform: 'win32' },
  Capabilities: { Responding: true, Foreground: true },
});
const app = (Responding) => [{ Name: 'QLab', Count: 1, Responding }];

test('a hang that ended with a reboot is not announced after the settle period', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const H = await boot({
    rules: ['APPLICATION_NOT_RESPONDING', 'CRITICAL_APPLICATION_NOT_RESPONDING'],
  });
  await H.Clients.Create('c1');
  const [, C] = await H.Clients.Get('c1');
  C.SetOnline(true);
  await H.Clients.MarkApplicationCritical('c1', { Name: 'QLab' });
  await H.Clients.SetRunningApplications('c1', apps(app(true)));
  await H.Clients.SetRunningApplications('c1', apps(app(false)));
  await settle();
  // The operator restarts the machine: it comes back healthy.
  C.SetOnline(false);
  C.SetOnline(true);
  await H.Clients.SetRunningApplications('c1', apps(app(true)));
  await H.Clients.SetRunningApplications('c1', apps(app(true)));
  await settle();
  mock.timers.setTime(Date.now() + ALERT_BASELINE_SETTLE_MS + 1);
  await H.Alerts.FlushSettledBaselineFaults(ALERT_BASELINE_SETTLE_MS, []);
  assert.deepEqual(H.fired, []);
});
