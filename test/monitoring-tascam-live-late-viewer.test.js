// Live levels when the viewers change while the connection is coming up.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { load, withUnit, target } = require('../test-support/tascam-mx8a-harness');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A relay that delays the unit's replies by delayMs (a slow unit or network).
function slowRelay(port, delayMs) {
  return new Promise((resolve) => {
    const socks = new Set();
    const s = net.createServer((c) => {
      const u = net.connect(port, '127.0.0.1');
      for (const x of [c, u]) {
        socks.add(x);
        x.on('error', () => {});
      }
      c.on('data', (d) => u.write(d));
      u.on('data', (d) => setTimeout(() => c.destroyed || c.write(d), delayMs));
      c.on('close', () => u.destroy());
      u.on('close', () => setTimeout(() => c.destroy(), delayMs));
    });
    s.listen(0, '127.0.0.1', () =>
      resolve({
        port: s.address().port,
        close: () => {
          for (const x of socks) x.destroy();
          return new Promise((r) => s.close(r));
        },
      })
    );
  });
}
const LEVELS = { 1: '80000000', 'ANLGOUT/1/METER': '80000000' };

// Replies 300 ms late: prompt 300, login 600, meter switches read 900, SET answered
// 1200, renew answered 1500. A viewer who arrives at 1000 is after the wanted set
// was worked out and its 200 ms resync timer fires before the connection is up.
test('a view opened while the live connection is coming up gets its levels', async () => {
  const M = load();
  await withUnit({ single: true, levels: LEVELS }, async (unit) => {
    const relay = await slowRelay(unit.port, 300);
    const b = [];
    const stopA = M.StartLiveLevels(target(relay.port, { ReadLevels: true }), () => {});
    await sleep(1000);
    const stopB = M.StartLiveLevels(target(relay.port, { ReadOutputLevels: true }), (f) =>
      b.push(f)
    );
    await sleep(4000);
    const last = b[b.length - 1];
    const out1 = last.Channels.find((c) => /OUT/i.test(c.ID));
    const sets = unit.received.filter((l) => l.startsWith('SET'));
    stopA();
    stopB();
    await relay.close();
    assert.equal(last.State, 'live');
    assert.equal(out1.Db, 0, `output 1 reads ${out1.Db} 4 s later; SETs: ${JSON.stringify(sets)}`);
  });
});
