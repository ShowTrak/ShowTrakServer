// A login reply split at any point.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
async function listen(t, onSocket) {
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
// TASCAM: what the unit is asked for.

// Every place a TCP segment boundary can fall in a grandMA2 login + Version exchange.
test('grandMA2: any split of the login reply', async (t) => {
  const Login = 'Logged in as User admin\r\n\r\n\x1b[32m[Fixture]>\x1b[0m';
  const Bad = [];
  for (let i = 1; i <= Login.length; i++) {
    const Port = await listen(t, (c) => {
      c.write('grandMA2\r\nPlease login!\r\n[Fixture]>');
      c.on('data', (d) => {
        if (/^login/i.test(d)) {
          c.write(Login.slice(0, i));
          setTimeout(() => c.write(Login.slice(i)), 8);
        } else
          setTimeout(() => c.write('\r\nVersion: 3.9.0.3\r\nShowfile: Panto\r\n[Fixture]>'), 30);
      });
    });
    const R = await loadWithMocks(dist('MonitoringMethods', 'ma2.js'), {}).Run({
      Address: '127.0.0.1',
      Settings: { Port, User: 'admin', Password: 'x', Timeout: 1000, CheckShow: true },
    });
    if (R.Degraded || !R.Success) Bad.push(i);
  }
  assert.deepEqual(Bad, [], `of ${Login.length} split points`);
});
