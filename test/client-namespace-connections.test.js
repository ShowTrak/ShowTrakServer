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

test('what an integrated client declared and last reported is put back as well', async () => {
  // It declares its actions when it connects, and is not asked again.
  const H = await setup({ known: ['client-1', 'client-2'] });
  const socket = await H.connect();
  await H.connect({ uuid: 'client-2' });
  const Actions = [{ ID: 'go', Title: 'Go' }];
  await socket.trigger('RegisterActions', Actions);
  await socket.trigger('SetIntegratedState', 'DEGRADED', 'No signal');
  const Said = H.calls.integrated.splice(0);
  assert.deepEqual(
    Said.map(([what, uuid]) => [what, uuid]),
    [
      ['actions', 'client-1'],
      ['state', 'client-1'],
    ]
  );

  H.broadcast.emit('ClientListLoaded');
  await settle();
  assert.deepEqual(H.calls.integrated, Said, 'the same again, and nothing for the other client');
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

// --- A database that does not answer ----------------------------------------------

test('a client is not told it is unknown because the database could not say', async () => {
  // Told so, it would forget this server, and need adopting again.
  for (const mode of ['Preferred', 'Required']) {
    const H = await setup({ mode });
    H.state.lookupFails = true;
    const adopted = await H.connect();
    assert.deepEqual(adopted.emitted, [], mode);
    assert.deepEqual(adopted.handlers(), [], mode);
    assert.equal(adopted.conn.closed, 1, `${mode}: it comes back and asks again`);

    H.state.lookupFails = false;
    const back = await H.connect({ encrypted: true, key: KEY_A });
    assert.equal(back.sent('Unadopt').length, 0, mode);
    assert.ok(back.handlers().includes('Heartbeat'), mode);
  }
});

test('nor while this server cannot read its own identity; the clients it knows are let in', async () => {
  const H = await setup();
  H.state.token = '';
  const connect = async (uuid) => {
    const socket = makeSocket({ uuid });
    socket.connected = true;
    socket.handshake.query.ExpectedServerIdentity = 'some-server';
    await H.accept(socket);
    return socket;
  };
  const stranger = await connect('client-9');
  assert.deepEqual(stranger.emitted, [], 'it may be the client of another server');
  assert.equal(stranger.conn.closed, 1);
  const known = await connect('client-1');
  assert.equal(known.conn.closed, 0);
  assert.ok(known.handlers().includes('Heartbeat'));
});

test('Required: nor is a connection that says it is not adopted let in unjudged because of that', async () => {
  const H = await setup({ mode: 'Required' });
  H.state.lookupFails = true;
  const socket = await H.connect({ adopted: false });
  assert.deepEqual(socket.handlers(), []);
  assert.equal(socket.conn.closed, 1);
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

test('a deployment sent on the last connection is sent again on the next', async () => {
  const Forgotten = [];
  const executions = {
    ForgetLostDeployment: async (...Args) => void Forgotten.push(Args),
    GetUnanswered: (UUID, Task, Before) =>
      UUID === 'client-1' && Task === 'Deploying Scripts' && Before === 5000 ? ['req-1'] : [],
  };
  const H = await setup({ keys: { 'client-1': KEY_A }, executions });
  const socket = await H.connect({ encrypted: true, key: KEY_A, issued: 5000 });
  assert.deepEqual(socket.sent('UpdateScripts'), [['req-1']]);
  // One whose task has timed out is not, and no run waits for it any longer.
  assert.deepEqual(Forgotten, [['client-1', 5000]]);

  // One that is refused hears nothing.
  const R = await setup({ mode: 'Required', executions: { GetUnanswered: () => ['req-1'] } });
  const Refused = await R.connect({ issued: 5000 });
  assert.equal(Refused.Blocked, true);
  assert.deepEqual(Refused.sent('UpdateScripts'), []);
});

test('a new run of the client settles what the last was running, a mere reconnection does not', async () => {
  const Interrupted = [];
  const H = await setup({
    keys: { 'client-1': KEY_A },
    executions: {
      GetUnanswered: () => [],
      ForgetLostDeployment: async () => {},
      FailInterrupted: async (...Args) => void Interrupted.push(Args),
    },
  });
  const socket = await H.connect({ encrypted: true, key: KEY_A, issued: 5000 });
  assert.deepEqual(Interrupted, []);
  await socket.trigger('GetLaunchConfig', () => {});
  assert.deepEqual(Interrupted, [['client-1', 5000]]);
});
