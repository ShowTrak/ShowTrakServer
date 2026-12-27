// A command that arrives while the first state is still being sent.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../test-support/sdk-namespace-harness');
let state;
const S = H.createSdkNamespaceHarness(() => state);

test('/sdk hears a command that arrives while the first state is being sent', async () => {
  state = S.freshState();
  const { NS } = S.boot();
  const Socket = H.fakeSocket({ apiKey: 'a'.repeat(48) });
  assert.equal(await H.handshake(NS, Socket), null);
  const Connected = NS.connectionHandler(Socket);
  assert.equal(typeof Socket.handlers.command, 'function');
  assert.equal(typeof Socket.handlers.rpc, 'function');
  await Connected;
});
