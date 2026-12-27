// What happens to `/sdk` sessions that are already connected when the SDK API
// key is changed or the SDK API is switched off, and that opening a show does
// nothing to them. The stubs are in test-support/sdk-namespace-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createSdkNamespaceHarness,
  deviceSocket,
  fakeSocket,
  handshake,
} = require('../test-support/sdk-namespace-harness');

const KEY = 'a'.repeat(48);
const NEW_KEY = 'b'.repeat(48);

let state;
const { freshState, boot } = createSdkNamespaceHarness(() => state);
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

test.beforeEach(() => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
});

async function connect(NS, socket) {
  assert.equal(await handshake(NS, socket), null);
  NS.socketSet.add(socket);
  await NS.connectionHandler(socket);
  return socket;
}

test('changing the key ends every session that came in on the old one', async () => {
  const { NS, broadcast } = boot();
  const Companion = await connect(NS, fakeSocket({ id: 'companion', apiKey: KEY }));
  const Script = await connect(NS, fakeSocket({ id: 'script', apiKey: KEY }));
  const Remote = await connect(NS, deviceSocket({ id: 'remote' }));

  state.settings.SDK_API_KEY = NEW_KEY;
  broadcast.emit('SdkSettingsChanged');
  await settled();

  assert.equal(Companion.disconnected, true);
  assert.equal(Script.disconnected, true);
  // A paired device has a credential of its own and is revoked by itself.
  assert.equal(Remote.disconnected, false);

  // The old key is refused, the new one works and stays.
  assert.match(String(await handshake(NS, fakeSocket({ apiKey: KEY }))), /Unauthorized/);
  const Back = await connect(NS, fakeSocket({ id: 'back', apiKey: NEW_KEY }));
  broadcast.emit('SdkSettingsChanged');
  await settled();
  assert.equal(Back.disconnected, false);
});

test('clearing the key ends the sessions too', async () => {
  const { NS, broadcast } = boot();
  const Companion = await connect(NS, fakeSocket({ apiKey: KEY }));
  state.settings.SDK_API_KEY = '';
  broadcast.emit('SdkSettingsChanged');
  await settled();
  assert.equal(Companion.disconnected, true);
});

test('switching the SDK API off ends every session, paired devices included', async () => {
  const { NS, broadcast } = boot();
  const Dead = await connect(NS, fakeSocket({ id: 'dead', apiKey: KEY }));
  Dead.conn.close = () => {
    throw new Error('socket is dead');
  };
  const Companion = await connect(NS, fakeSocket({ id: 'companion', apiKey: KEY }));
  const Remote = await connect(NS, deviceSocket({ id: 'remote' }));

  state.settings.SDK_API_ENABLED = 0;
  broadcast.emit('SdkSettingsChanged');
  await settled();

  assert.equal(Companion.disconnected, true);
  assert.equal(Remote.disconnected, true);
});

test('opening a show, which announces every setting again, ends no session', async () => {
  const { NS, broadcast } = boot();
  const Companion = await connect(NS, fakeSocket({ apiKey: KEY }));
  const Remote = await connect(NS, deviceSocket());
  broadcast.emit('SdkSettingsChanged');
  await settled();
  assert.equal(Companion.disconnected, false);
  assert.equal(Remote.disconnected, false);
});

test('settings that cannot be read just now end no session', async () => {
  const { NS, broadcast } = boot();
  const Companion = await connect(NS, fakeSocket({ apiKey: KEY }));
  state.settingsGetThrows = true;
  broadcast.emit('SdkSettingsChanged');
  await settled();
  assert.equal(Companion.disconnected, false);
});

test('a session let in just as the key changes does not stay', async () => {
  const { NS, broadcast } = boot();
  const Late = fakeSocket({ apiKey: KEY });
  assert.equal(await handshake(NS, Late), null);
  // Changed after the handshake, before the socket is one of the connected.
  state.settings.SDK_API_KEY = NEW_KEY;
  broadcast.emit('SdkSettingsChanged');
  await settled();
  NS.socketSet.add(Late);
  await NS.connectionHandler(Late);
  assert.equal(Late.disconnected, true);
  assert.deepEqual(Late.emitted, [], 'it was still sent the state of the show');
});
