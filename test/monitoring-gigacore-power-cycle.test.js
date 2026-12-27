// Cycling the power of a port on a switch that answers late.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const methodPath = (n) => path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('GigaCore: a port whose "off" was applied but answered late is not left off', async (t) => {
  const Port = { port_number: 3, enabled: true, protected: false, link_state: '1gbps fdx' };
  const Poe = { port_number: 3, enabled: true, indication: 'sourcing' };
  let Puts = 0;
  const S = http.createServer((q, s) => {
    const send = (v) => s.end(JSON.stringify(v));
    let Body = '';
    q.on('data', (d) => (Body += d));
    q.on('end', () => {
      s.setHeader('content-type', 'application/json');
      if (q.method === 'PUT') {
        Poe.enabled = JSON.parse(Body);
        // Only the first one is slow: applied, but answered after the timeout.
        return void setTimeout(() => send({}), Puts++ ? 0 : 1500);
      }
      if (q.url.startsWith('/api/device')) return send({ name: 'x', model: 'GigaCore 30i' });
      if (q.url.startsWith('/api/poe/capable')) return send(true);
      if (q.url.startsWith('/api/poe/ports')) return send([Poe]);
      return send([Port]);
    });
  });
  await new Promise((r) => S.listen(0, '127.0.0.1', r));
  t.after(() => (S.closeAllConnections(), S.close()));
  const M = require(methodPath('luminex-gigacore.js'));
  M._internal.Timing.PoeCycleOffMs = 20;
  const R = await M.RunAction(
    { Address: '127.0.0.1', Settings: { Port: S.address().port, Timeout: 1000 } },
    'poe.cycle',
    { Port: '3' }
  );
  await sleep(200);
  assert.ok(Puts > 0, JSON.stringify(R));
  assert.ok(
    Poe.enabled || (/off/.test(R.Error || '') && /back on/.test(R.Error || '')),
    `port left off; reported: ${R.Error}`
  );
});
