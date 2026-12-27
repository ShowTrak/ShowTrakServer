// A terminal that is pointed at another address.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const tick = () => new Promise((r) => setImmediate(r));
const OLD = '10.9.9.1',
  NEW = '10.9.9.2';
function rig() {
  const polled = [],
    sent = [];
  let release;
  const M = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'FreeKioskManager', 'terminal.js'),
    {
      '../Logger': { CreateLogger: () => new Proxy({}, { get: () => () => {} }) },
      '../Broadcast': { Manager: { emit: (_e, v) => sent.push(v) } },
      '../FreeKiosk/client': {
        GetStatus: (c) => {
          polled.push(c.Address);
          return c.Address === OLD
            ? new Promise((r) => {
                release = () => r([null, { Status: {}, LatencyMs: 5 }]);
              })
            : Promise.resolve(['No response from device', null]);
        },
      },
    }
  );
  const T = new M.FreeKioskTerminal({
    UUID: 'k',
    Nickname: 'K',
    Address: OLD,
    Port: 8080,
    Interval: 30000,
    TimeoutMs: 5000,
    Settings: '{}',
    Timestamp: 1,
  });
  return { T, polled, sent, release: () => release() };
}

test('a reply from the old address does not mark the new address online', async () => {
  const { T, release } = rig();
  T._stopped = false;
  const run = T.RunNow();
  await tick();
  T.Address = NEW;
  release();
  await run;
  T.StopLoop();
  assert.notEqual(T.Online, true, 'nothing at the new address has answered');
});
