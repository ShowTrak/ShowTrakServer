// Devices that keep talking and never give the reply asked for.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const methodPath = (n) => path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', n);
const quiet = () => {
  const L = new Proxy({}, { get: (_t, k) => (k === 'child' ? () => L : () => {}) });
  return { CreateLogger: () => L };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => 'NEVER SETTLED')]);
// A TCP device that keeps sending the same bytes and never the reply asked for.
async function chatter(t, bytes) {
  const Open = new Set();
  const S = net.createServer((c) => {
    Open.add(c);
    c.on('error', () => {});
    const T = setInterval(() => c.write(bytes), 100);
    c.on('close', () => clearInterval(T));
  });
  await new Promise((r) => S.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const c of Open) c.destroy();
    S.close();
  });
  return S.address().port;
}

for (const [ID, bytes] of [
  ['qlab4', Buffer.from('c02f757064617465002c000000c0', 'hex')], // SLIP "/update"
  ['watchout-status', 'Busy "Loading"\r\n'],
]) {
  test(`${ID}: a device that talks but never answers fails at the timeout`, async (t) => {
    const Port = await chatter(t, bytes);
    const M = require(methodPath(`${ID}.js`));
    const R = await within(M.Run({ Address: '127.0.0.1', Settings: { Port, Timeout: 600 } }), 5000);
    assert.notEqual(R, 'NEVER SETTLED');
  });
}

test('one check that never ends does not stop the other checks of its monitor', async (t) => {
  const { MonitoringTarget } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringTargetManager', 'target.js'),
    {
      '../DB': {
        Manager: {
          Run: async () => [null, { changes: 1 }],
          RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
          All: async () => [null, []],
          Get: async () => [null, null],
        },
      },
      '../Logger': quiet(),
      '../Broadcast': { Manager: { emit: () => {} } },
    }
  );
  const Talker = await chatter(t, Buffer.from('c02f757064617465002c000000c0', 'hex'));
  const Up = net.createServer((c) => c.on('error', () => {}).end());
  await new Promise((r) => Up.listen(0, '127.0.0.1', r));
  const Base = { TargetID: 1, Interval: 5000, FailureThreshold: 1, Timestamp: 1 };
  const T = new MonitoringTarget({ ...Base, Nickname: 'm' }, [
    {
      ...Base,
      CheckID: 1,
      Method: 'qlab4',
      Address: '127.0.0.1',
      Settings: { Port: Talker, Timeout: 600 },
    },
    {
      ...Base,
      CheckID: 2,
      Method: 'tcp-port',
      Address: '127.0.0.1',
      Settings: { Port: Up.address().port, Timeout: 500 },
    },
  ]);
  assert.equal(T.Checks.length, 2);
  void T.Tick(T._gen);
  t.after(() => T.StopLoop());
  await sleep(2500);
  Up.close();
  assert.equal(T.Checks[1].Online, true, 'control: the port check itself answered');
  assert.equal(T._running, false, 'the monitor is still busy with its first round after 4 s');
});
