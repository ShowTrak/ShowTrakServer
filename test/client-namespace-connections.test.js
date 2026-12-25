const test = require('node:test');
const assert = require('node:assert/strict');

const { KEY_A, makeSocket, settle, setup } = require('../test-support/client-namespace-harness');

// What the client namespace makes of a connection at the edges: before the server
// knows its clients, when it learns of them again, and when a connection names a
// client without being it. What an ordinary connection is offered and refused is
// in client-namespace-encryption.test.js.

// --- The client list being loaded again ------------------------------------------
//
// It is loaded a moment after the port opens, and again when another show is
// opened. Either way the entries are new while the clients stay connected.

test('what each connection was judged to be is put back when the client list is loaded again', async () => {
  const H = await setup({ known: ['client-1', 'client-2'], keys: { 'client-1': KEY_A } });
  await H.connect({ encrypted: true, key: KEY_A });
  await H.connect({ uuid: 'client-2' });
  await H.connect({ uuid: 'waiting', adopted: false });
  H.calls.transport.length = 0;

  H.broadcast.emit('ClientListLoaded');
  await settle();
  // Nothing for the one waiting to be adopted: it was never judged.
  assert.deepEqual(H.calls.transport, [
    ['client-1', { Encrypted: true, Block: null }],
    ['client-2', { Encrypted: false, Block: null }],
  ]);
});

test('a refused client is still shown as refused after the client list is loaded again', async () => {
  const H = await setup({ mode: 'Required' });
  const socket = await H.connect();
  assert.equal(socket.Blocked, true);
  H.calls.transport.length = 0;

  H.broadcast.emit('ClientListLoaded');
  await settle();
  assert.deepEqual(H.calls.transport, [['client-1', { Block: 'required' }]]);
});

// --- Before the server knows its clients -----------------------------------------

test('a connection waits for the client list and the setting, and is then judged by them', async () => {
  let finish;
  const H = await setup({ mode: 'Required', loaded: new Promise((resolve) => (finish = resolve)) });
  const connecting = H.connect();
  await settle();
  assert.equal(H.sockets.size, 0, 'not let in yet');

  finish();
  const socket = await connecting;
  assert.equal(socket.Blocked, true);
  assert.deepEqual(H.calls.transport, [['client-1', { Block: 'required' }]]);
});

// --- Required, for a connection that says it is not adopted ----------------------
//
// Anybody on the network can learn a client's ID. In Required mode that must
// not be enough to be sent what the client is sent.

test('Required: a connection claiming not to be adopted gets no part of the client it names', async () => {
  const H = await setup({ mode: 'Required', keys: { 'client-1': KEY_A } });
  for (const encrypted of [false, true]) {
    const socket = await H.connect({ adopted: false, encrypted });
    assert.equal(socket.rooms.has('client-1'), false);
    assert.deepEqual(socket.handlers(), ['AdoptionHeartbeat', 'GetServerCapabilities']);
  }
  // It is not the client, so it says nothing about how the client is connected.
  assert.deepEqual(H.calls.transport, []);
  assert.deepEqual(H.calls.pending, []);
});

test('Required: a client that was reset is still told it is adopted, once, with the certificate', async () => {
  const H = await setup({ mode: 'Required', keys: { 'client-1': KEY_A } });
  const socket = await H.connect({ adopted: false });
  assert.deepEqual((await H.capabilities(socket)).Secure, { Certificate: 'PEM', Required: true });
  await socket.trigger('AdoptionHeartbeat', { Hostname: 'foh', Version: '3.32.0' });
  await socket.trigger('AdoptionHeartbeat', { Hostname: 'foh', Version: '3.32.0' });
  assert.deepEqual(socket.sent('Adopt'), [[{ Secure: { Certificate: 'PEM', Required: true } }]]);
});

test('Preferred: a connection claiming not to be adopted is served as it always was', async () => {
  const H = await setup();
  const socket = await H.connect({ adopted: false });
  assert.equal(socket.Blocked, false);
  assert.equal(socket.rooms.has('client-1'), true);
  assert.ok(socket.handlers().includes('Heartbeat'));
});

test('Required: whatever is still connected as a client after its adoption is dropped to be judged', async (t) => {
  const known = [];
  const H = await setup({ mode: 'Required', known });
  const socket = await H.connect({ uuid: 'client-9', adopted: false });
  const other = await H.connect({ uuid: 'client-8', adopted: false });
  assert.equal(socket.rooms.has('client-9'), true, 'waiting to be adopted');

  t.mock.timers.enable({ apis: ['setTimeout'] });
  known.push('client-9');
  H.broadcast.emit('ClientToldAdopted', 'client-9');
  await settle();
  assert.equal(socket.conn.closed, 0, 'given the time to reconnect by itself');
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(socket.conn.closed, 1);
  assert.equal(other.conn.closed, 0, 'still waiting to be adopted');
});

test('Required: opening a show that knows a waiting machine drops it to be judged; Preferred does not', async () => {
  for (const [mode, closed] of [
    ['Required', 1],
    ['Preferred', 0],
  ]) {
    const known = [];
    const H = await setup({ mode, known });
    const socket = await H.connect({ adopted: false });
    known.push('client-1');
    H.broadcast.emit('ClientListLoaded');
    await settle();
    assert.equal(socket.conn.closed, closed, mode);
  }
});

test('a client of another server is not sent what the client of the same ID here is sent', async () => {
  const H = await setup();
  const socket = makeSocket();
  socket.connected = true;
  socket.handshake.query.ExpectedServerIdentity = 'another-server';
  await H.accept(socket);
  assert.equal(socket.sent('Unadopt').length, 1);
  assert.equal(socket.rooms.has('client-1'), false);
});
