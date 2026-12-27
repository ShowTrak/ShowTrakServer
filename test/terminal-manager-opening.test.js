// How long a terminal may take to open, and what is left when it does not.
const test = require('node:test');
const assert = require('node:assert/strict');
const { SHELLS, load, makeSink, makeSocket } = require('../test-support/terminal-harness');

test('an administrator shell gets as long as the client gives its helper', async () => {
  const L = load();
  const Socket = makeSocket();
  const Admin = { ID: 'administrator', Label: 'Administrator', Elevated: true };
  L.Manager.SetAvailability(Socket, { Available: true, Reason: null, Shells: [...SHELLS, Admin] });
  await L.Manager.Open(
    'client-1',
    { Shell: 'administrator', Cols: 80, Rows: 24 },
    'desktop:1',
    makeSink()
  );
  assert.ok(Socket.opens[0].Ms >= 30000);
});
