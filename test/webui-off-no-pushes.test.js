// A browser that connects while the Web UI is off.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWebUi, makeUiIo, connectUiSocket } = require('../test-support/webui-namespace-harness');

test('a browser that connects while the Web UI is off gets no live pushes', async () => {
  const sinks = [];
  const { SetupWebUiNamespace } = loadWebUi(
    { WEBUI_ENABLED: false, WEBUI_PASSWORD_PROTECTION_ENABLED: false },
    { sinks }
  );
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);
  socket.emitted.length = 0;
  sinks[0]('ClientUpdated', { UUID: 'u1', Nickname: 'PC' });
  assert.deepEqual(socket.emitted, []);
});
