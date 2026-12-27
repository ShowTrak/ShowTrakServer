// How long a terminal may take to open, and what is left when it does not.
const test = require('node:test');
const assert = require('node:assert/strict');
const { SHELLS, load, makeSink, makeSocket, settle } = require('../test-support/terminal-harness');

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

test('a session that ends while opening has a matching pair, or nothing, in the audit log', async () => {
  const L = load();
  const Socket = makeSocket({ answer: null });
  L.Manager.SetAvailability(Socket, { Available: true, Reason: null, Shells: SHELLS });
  const Opening = L.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink());
  await settle();
  Socket.connected = false;
  L.Manager.HandleDisconnect(Socket);
  Socket.opens[0].Reply(new Error('timeout'));
  await Opening;
  await settle();
  const Said = (Pattern) => L.summaries().filter((Line) => Pattern.test(Line)).length;
  assert.equal(Said(/ended/), Said(/^Opened/));
});

test('a client that drops while opening and comes straight back can be opened again', async () => {
  const L = load();
  const Before = makeSocket({ answer: null });
  const Offer = { Available: true, Reason: null, Shells: SHELLS };
  L.Manager.SetAvailability(Before, Offer);
  const Opening = L.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink());
  await settle();
  Before.connected = false;
  L.Manager.HandleDisconnect(Before);
  L.Manager.SetAvailability(makeSocket(), Offer);
  const [Err] = await L.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink());
  Before.opens[0].Reply(new Error('timeout'));
  await Opening;
  assert.equal(Err, null);
});
