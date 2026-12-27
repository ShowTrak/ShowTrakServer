// A connection that is refused beside one of the same client that was let in.
const test = require('node:test');
const assert = require('node:assert/strict');
const { KEY_A, setup } = require('../test-support/client-namespace-harness');

test('a refused connection does not mark the client that is connected and let in', async () => {
  const H = await setup({ mode: 'Required', keys: { 'client-1': KEY_A } });
  const Good = await H.connect({ encrypted: true, key: KEY_A });
  assert.equal(Good.Blocked, false);
  H.calls.transport.length = 0;
  const Copy = await H.connect({ encrypted: false });
  assert.equal(Copy.Blocked, true);
  assert.deepEqual(
    H.calls.transport.filter((c) => c[1].Block),
    []
  );
});
