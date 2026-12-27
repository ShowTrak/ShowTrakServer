// A projector whose SNMP reply cannot be read.
const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const path = require('node:path');
const { execFile } = require('node:child_process');
const methodPath = (n) => path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', n);

for (const ID of ['snmp-projector', 'snmp-oid', 'snmp-ups']) {
  test(`${ID}: an unreadable SNMP reply stays inside the check`, async (t) => {
    const S = dgram.createSocket('udp4');
    S.on('message', (_m, r) => S.send(Buffer.from('junk'), r.port, r.address));
    await new Promise((r) => S.bind(0, '127.0.0.1', r));
    t.after(() => S.close());
    const Code = `
      process.on('uncaughtException', (e) => { console.log('UNCAUGHT ' + e.message); process.exit(3); });
      require(${JSON.stringify(methodPath(`${ID}.js`))}).Run({ Address: '127.0.0.1', Settings: {
        Port: ${S.address().port}, Timeout: 500, Retries: 0, Oid: '1.3.6.1.2.1.1.1.0', OID: '1.3.6.1.2.1.1.1.0' } })
        .then((r) => { console.log(JSON.stringify(r)); setTimeout(() => process.exit(0), 300); });`;
    const Out = await new Promise((r) =>
      execFile(process.execPath, ['-e', Code], { timeout: 15000 }, (_e, out) => r(out))
    );
    assert.doesNotMatch(Out, /UNCAUGHT/);
    assert.match(Out, /"Success":false/);
  });
}
