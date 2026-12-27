// The start-up period of a client while the clock is corrected.
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const { boot } = require('../test-support/client-alerts-harness');
test.afterEach(() => mock.timers.reset());
const apps = (Items) => ({
  SampledAt: Date.now(),
  TotalCount: Items.length,
  Truncated: false,
  Items,
  Status: { State: 'ok', Message: null, Platform: 'win32' },
  Capabilities: { Responding: true, Foreground: true },
});

test('a clock corrected backwards during start-up does not hold the fault past the window', async () => {
  const H = await boot({ rules: ['CLIENT_DEGRADED'] });
  await H.Clients.Create('c1');
  await H.Clients.MarkApplicationCritical('c1', { Name: 'QLab' });
  // Real timers are monotonic and do not move with the wall clock, but Node's
  // mocked Date drags its mocked timers along, so the wall clock is kept by hand.
  const RealNow = Date.now;
  let Wall = 1_800_000_000_000;
  mock.timers.enable({ apis: ['setTimeout'] });
  const advance = (Seconds) => {
    for (let i = 0; i < Seconds; i++) {
      Wall += 1000;
      mock.timers.tick(1000);
    }
  };
  Date.now = () => Wall;
  try {
    const [, C] = await H.Clients.Get('c1');
    C.SetOnline(true);
    await H.Clients.SetRunningApplications('c1', apps([{ Name: 'Other', Count: 1 }]));
    assert.equal(C.Initialising, true);
    advance(5);
    Wall -= 3_600_000; // NTP corrects a clock that ran an hour fast
    advance(80);
    assert.equal(C.Degraded, true, 'still "starting up" 85 s after connecting');
  } finally {
    Date.now = RealNow;
  }
});
