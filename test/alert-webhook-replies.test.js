// Webhook alerts whose receiver does not finish its reply, over real sockets.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const quiet = () => {
  const L = new Proxy({}, { get: (_t, k) => (k === 'child' ? () => L : () => {}) });
  return { CreateLogger: () => L };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => 'NEVER SETTLED')]);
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
const HEAD = 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n';
const MODES = {
  'never answers': () => {},
  'stalls after the headers': (c) => c.write(HEAD),
  'stalls half way through the body': (c) => c.write(HEAD + 'half'),
  'is cut off (FIN) after the headers': (c) => c.end(HEAD),
  'is cut off (FIN) in the body': (c) => c.end(HEAD + 'half'),
  'is reset in the body': (c) => {
    c.write(HEAD + 'half');
    setTimeout(() => c.resetAndDestroy(), 30);
  },
  'drips its body': (c) => {
    c.write(HEAD.replace('100', '100000'));
    const T = setInterval(() => c.write('x'), 200);
    c.on('close', () => clearInterval(T));
  },
};
const actions = () =>
  loadWithMocks(dist('AlertActions', 'index.js'), {
    '../Logger': quiet(),
    '../Broadcast': { Manager: { emit: () => {} } },
    '../AudioAssetManager': { Manager: {} },
  }).Manager;
const http = (Port, Timeout = 1000) => ({
  Type: 'http-api',
  Settings: { Protocol: 'http', TargetIP: '127.0.0.1', Port, Route: '/', Timeout },
});

for (const [Name, Fn] of Object.entries(MODES)) {
  test(`webhook that ${Name} settles within its timeout`, async (t) => {
    const Port = await listen(t, (c) => c.once('data', () => Fn(c)));
    const From = Date.now();
    const R = await within(actions().Execute(http(Port), {}), 3000);
    assert.notEqual(R, 'NEVER SETTLED');
    assert.equal(R.Success, false);
    assert.ok(Date.now() - From < 1700, `took ${Date.now() - From}`);
  });
}
