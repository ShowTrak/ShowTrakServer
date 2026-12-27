// Counts that arrive just after the version.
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

test('Eos: an empty show is noticed when the counts arrive just after the version', async (t) => {
  const Osc = require(methodPath('_osc-shared.js'));
  const Port = await device(t, (c) =>
    c.once('data', () => {
      c.write(Osc.EncodeOscTcp('/eos/out/ping', ['x'], 'length'));
      c.write(Osc.EncodeOscTcp('/eos/out/get/version', ['3.2.1.4'], 'length'));
      setTimeout(() => {
        c.write(Osc.EncodeOscTcp('/eos/out/get/cuelist/count', [{ Int: 0 }], 'length'));
        c.write(Osc.EncodeOscTcp('/eos/out/get/patch/count', [{ Int: 0 }], 'length'));
      }, 20);
    })
  );
  const R = await loadWithMocks(methodPath('eos.js'), {}).Run({
    Address: '127.0.0.1',
    Settings: { Port, Framing: 'length', Timeout: 1500, CheckShow: true },
  });
  assert.equal(R.Success, true);
  assert.equal(R.Degraded, true, 'an empty show read as healthy');
});
