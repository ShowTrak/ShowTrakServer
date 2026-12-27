// The `*` wildcard of the HTTP read API's IP filter: what it matches, and that a
// pattern with many stars costs no more than one with a few.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const DIST = path.join(__dirname, '..', 'dist', 'Modules');

test('IP wildcard filter answers quickly whatever the pattern', () => {
  const code = `const {Glob}=require(${JSON.stringify(path.join(DIST, 'Server', 'http-read-api-query.js'))});
    const t=Date.now();Glob('*'.repeat(30)+'x').test('192.168.100.200');console.log(Date.now()-t)`;
  const r = spawnSync(process.execPath, ['-e', code], {
    timeout: 8000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.equal(r.signal, null, 'still matching after 8 seconds');
  assert.equal(r.status, 0, String(r.stderr));
});

test('the wildcard filter still means what it did', () => {
  const { Glob } = require('../dist/Modules/Server/http-read-api-query.js');
  for (const [p, v, want] of [
    ['10.0.1.*', '10.0.1.20', true],
    ['10.0.1.*', '10.0.10.20', false],
    ['*.20', '10.0.1.20', true],
    ['*', '', true],
    ['10.0.1.20', '10.0.1.20', true],
    ['10.0.1.2', '10.0.1.20', false],
    ['10.*.1.*', '10.0.1.20', true],
    ['a*a', 'a', false],
    ['*FE80*', 'fe80::1', true],
    ['1*2*2', '1.2', false],
  ])
    assert.equal(Glob(p).test(v), want, `${p} ~ ${v}`);
});
