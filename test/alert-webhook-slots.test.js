// Webhooks that go wrong must not use up the places for alerts being sent.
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
async function hook(t, onRequest) {
  const Sockets = new Set();
  const S = net.createServer((c) => {
    Sockets.add(c);
    c.on('error', () => {});
    c.once('data', () => onRequest(c));
  });
  await new Promise((r) => S.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const c of Sockets) c.destroy();
    S.close();
  });
  return S.address().port;
}
const actions = () =>
  loadWithMocks(dist('AlertActions', 'index.js'), {
    '../Logger': quiet(),
    '../Broadcast': { Manager: { emit: () => {} } },
    '../AudioAssetManager': { Manager: {} },
  }).Manager;
const post = (Port) => ({
  Type: 'http-api',
  Settings: { Protocol: 'http', TargetIP: '127.0.0.1', Port, Route: '/', Timeout: 400 },
});
const ctx = { TriggerType: 'CLIENT_OFFLINE', EntityType: 'client', EntityName: 'x' };

test('sixteen cut-off replies do not stop every later webhook', async (t) => {
  const Bad = await hook(t, (c) => {
    c.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nhalf');
    setTimeout(() => c.destroy(), 30);
  });
  const Good = await hook(t, (c) => c.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n'));
  const M = actions();
  for (let i = 0; i < 16; i++) void M.Execute(post(Bad), ctx);
  await sleep(600);
  const R = await within(M.Execute(post(Good), ctx), 2500);
  assert.equal(R.Success, true, String(R));
});
