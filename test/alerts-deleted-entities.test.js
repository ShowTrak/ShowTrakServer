// Alerts about a client that was deleted or adopted again.
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const { boot, settle } = require('../test-support/client-alerts-harness');
const { ALERT_BASELINE_SETTLE_MS } = require('../dist/Modules/Config/constants');
const RULES = ['CLIENT_OFFLINE', 'CLIENT_ONLINE', 'APPLICATION_NOT_RESPONDING'];
test.afterEach(() => mock.timers.reset());

test('adopting a client again raises no offline alert', async () => {
  const H = await boot({ rules: RULES });
  await H.Clients.Create('c1');
  await H.beat('c1');
  await settle();
  H.fired.length = 0;
  await H.Clients.Delete('c1');
  await settle();
  await H.Clients.Create('c1');
  await settle();
  assert.deepEqual(
    H.fired.filter((F) => F.startsWith('CLIENT_OFFLINE')),
    []
  );
});

test('a client deleted while its fault is held is not announced', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const H = await boot({ rules: RULES });
  await H.Clients.Create('c1');
  await settle();
  H.fired.length = 0;
  await H.Clients.Delete('c1');
  mock.timers.setTime(Date.now() + ALERT_BASELINE_SETTLE_MS + 1);
  await H.Alerts.FlushSettledBaselineFaults(
    ALERT_BASELINE_SETTLE_MS,
    (await H.Clients.GetAll())[1]
  );
  assert.deepEqual(H.fired, []);
});
