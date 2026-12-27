// A login reply that arrives in more than one packet.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const methodPath = (n) => path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', n);
async function device(t, onSocket) {
  const Open = new Set();
  const S = net.createServer((c) => {
    Open.add(c);
    c.setNoDelay(true);
    c.on('error', () => {});
    onSocket(c);
  });
  await new Promise((r) => S.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const c of Open) c.destroy();
    S.close();
  });
  return S.address().port;
}

test('grandMA2: a login prompt in its own packet is not taken for the version reply', async (t) => {
  const Port = await device(t, (c) => {
    c.write('grandMA2\r\nPlease login!\r\n[Fixture]>');
    c.on('data', (d) => {
      if (/^login/i.test(d)) {
        c.write('Logged in as User admin\r\n');
        setTimeout(() => c.write('[Fixture]>'), 10);
      } else if (/^version/i.test(d)) {
        setTimeout(() => c.write('\r\nVersion: 3.9.0.3\r\nShowfile: PantoNight\r\n[Fixture]>'), 60);
      }
    });
  });
  const R = await loadWithMocks(methodPath('ma2.js'), {}).Run({
    Address: '127.0.0.1',
    Settings: {
      Port,
      User: 'admin',
      Password: 'x',
      Timeout: 2000,
      CheckShow: true,
      ExpectedShow: 'PantoNight',
    },
  });
  assert.equal(R.Success, true);
  assert.ok(!R.Degraded, R.DegradedReason);
});
