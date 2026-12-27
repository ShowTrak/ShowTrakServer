// One probe that answers both a scheduled check and Run Now.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const DIST = path.join(__dirname, '..', 'dist');
const noop = () => {};
const logger = { CreateLogger: () => new Proxy({}, { get: () => noop }) };

test('one failed probe shared by a tick and Run Now counts once', async () => {
  // The REAL method registry with its run cache; the probe itself is real ping
  // to a reserved TEST-NET address replaced by a fake method.
  const RC = require(path.join(DIST, 'Modules', 'MonitoringMethods', 'index.js')).Manager;
  await RC.Init?.();
  let probes = 0;
  const net = require('node:net');
  const srv = net.createServer((s) => {
    probes++;
    s.destroy();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const { MonitoringTarget } = loadWithMocks(
    path.join(DIST, 'Modules', 'MonitoringTargetManager', 'target.js'),
    {
      '../Logger': logger,
      '../DB': {
        Manager: { Run: async () => [null, {}], RunWithoutDirtyTracking: async () => [null, {}] },
      },
      '../Broadcast': { Manager: { emit: noop } },
      '../MonitoringMethods': { Manager: RC },
    }
  );
  const t = new MonitoringTarget(
    { TargetID: 1, Nickname: 'x', Interval: 5000, FailureThreshold: 2, Timestamp: 1 },
    [
      {
        CheckID: 1,
        TargetID: 1,
        Method: 'http',
        Address: '127.0.0.1',
        Settings: JSON.stringify({ Protocol: 'http', Port: port }),
        Timestamp: 1,
      },
    ]
  );
  await Promise.all([t.RunChecks(), t.RunChecks()]);
  srv.close();
  const c = t.Checks[0];
  assert.equal(probes, 1, `connections ${probes}`);
  assert.equal(
    c.ConsecutiveFailures,
    1,
    `one probe, counted ${c.ConsecutiveFailures}; offline=${c.LastChecked != null}`
  );
});
