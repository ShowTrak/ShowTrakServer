const test = require('node:test');
const assert = require('node:assert/strict');

const {
  OFFER,
  load,
  makeSink,
  makeSocket,
  opened,
  settle,
} = require('../test-support/terminal-harness');
const Namespace = require('../test-support/client-namespace-harness');

// The Live Terminal and a second connection under the same client ID that is not
// the client proven: a plain one, or an encrypted one whose key differs from the
// one on record (see client-namespace-proven.test.js for how that is judged).
// What a client offers was kept per client ID, last one to speak wins, so such a
// connection took the offer over just by making one, and the operator's next
// session opened on it. It can now neither offer a terminal, nor take one over,
// nor withdraw one, nor end a session.

/** The other machine: encrypted, but not with the key on record for the client. */
const stranger = (Options = {}) => makeSocket({ encrypted: true, proven: false, ...Options });
const NO_OFFER = { Available: false, Reason: 'disabled', Shells: [] };
const AVAILABLE = { Available: true, Reason: null, Shells: OFFER.Shells, Active: false };
const open = (H, Sink = makeSink()) =>
  H.Manager.Open('client-1', { Shell: null, Cols: 80, Rows: 24 }, 'desktop:1', Sink);

test('a connection that is not the client proven cannot offer a terminal', async () => {
  const H = load();
  const Stranger = stranger();
  H.Manager.SetAvailability(Stranger, OFFER);
  // Shown as the other apps know it; this server's own wording tells a
  // different key apart (below).
  assert.deepEqual(H.lastView(), {
    Available: false,
    Reason: 'unencrypted',
    Shells: [],
    Active: false,
  });
  const [Err, Session] = await open(H);
  assert.ok(Err);
  assert.equal(Session, null);
  assert.deepEqual(Stranger.opens, [], 'it is never asked to open one');
});

test('nor take the offer of the client proven over: a session opens on the proven connection', async () => {
  const H = load();
  const Client = makeSocket();
  const Stranger = stranger();
  H.Manager.SetAvailability(Client, OFFER);
  H.Manager.SetAvailability(Stranger, OFFER);
  assert.deepEqual(H.lastView(), AVAILABLE);

  const [Err, Session] = await open(H);
  assert.equal(Err, null);
  assert.equal(Client.opens.length, 1);
  assert.deepEqual(Stranger.opens, []);
  // And everything typed goes there, nowhere else.
  H.Manager.Input(Session.SessionID, 'whoami\r', 'desktop:1');
  assert.deepEqual(Client.sent, [['TerminalInput', Session.SessionID, 'whoami\r']]);
  assert.deepEqual(Stranger.sent, []);
});

test('the order they speak in makes no difference', async () => {
  const H = load();
  const Client = makeSocket();
  const Stranger = stranger();
  H.Manager.SetAvailability(Stranger, OFFER);
  H.Manager.SetAvailability(Client, OFFER);
  H.Manager.SetAvailability(Stranger, { ...OFFER, Shells: [{ ID: 'evil', Label: 'evil' }] });
  assert.deepEqual(H.lastView(), AVAILABLE, 'with the shells of the proven connection');

  const [Err] = await open(H);
  assert.equal(Err, null);
  assert.equal(Client.opens.length, 1);
  assert.deepEqual(Stranger.opens, []);
});

test('nor withdraw it', async () => {
  const H = load();
  const Client = makeSocket();
  const Stranger = stranger();
  H.Manager.SetAvailability(Client, OFFER);
  H.Manager.SetAvailability(Stranger, NO_OFFER);
  // A plain connection speaking last changes nothing either, as it did (the
  // terminal then read "needs an encrypted connection").
  H.Manager.SetAvailability(makeSocket({ encrypted: false }), OFFER);
  assert.deepEqual(H.lastView(), AVAILABLE);

  const [Err] = await open(H);
  assert.equal(Err, null);
  assert.equal(Client.opens.length, 1);
});

test('nor end a session, by anything it says or by going away', async () => {
  const H = await opened();
  const Stranger = stranger();
  const { SessionID } = H.Session;

  H.Manager.SetAvailability(Stranger, OFFER);
  H.Manager.SetAvailability(Stranger, NO_OFFER);
  H.Manager.HandleOutput(Stranger, SessionID, 'not from the client');
  H.Manager.HandleExit(Stranger, SessionID, { ExitCode: 0 });
  H.Manager.HandleDisconnect(Stranger);
  await settle();

  assert.equal(H.Manager._sessionCount(), 1);
  assert.deepEqual(H.Sink.exits, []);
  assert.deepEqual(H.Sink.output, []);
  assert.deepEqual(H.lastView(), { ...AVAILABLE, Active: true });
  assert.ok(!H.Socket.sent.some((Sent) => Sent[0] === 'TerminalClose'));
  // The session is still the client's: its output arrives, and it can end it.
  H.Manager.HandleOutput(H.Socket, SessionID, 'ok');
  assert.deepEqual(H.Sink.output, [[SessionID, 'ok']]);
  H.Manager.HandleExit(H.Socket, SessionID, { ExitCode: 0 });
  assert.equal(H.Manager._sessionCount(), 0);
});

test('what it said is shown only while no proven connection has spoken, and goes with it', async () => {
  const H = load();
  const Client = makeSocket();
  const Stranger = stranger();
  H.Manager.SetAvailability(Stranger, OFFER);
  H.Manager.SetAvailability(Client, OFFER);
  assert.equal(H.lastView().Available, true);

  // The client proven leaves: what is left offers nothing.
  H.Manager.HandleDisconnect(Client);
  assert.deepEqual(H.lastView(), {
    Available: false,
    Reason: 'unencrypted',
    Shells: [],
    Active: false,
  });
  const [Err] = await open(H);
  assert.ok(Err);
  assert.deepEqual(Stranger.opens, []);

  H.Manager.HandleDisconnect(Stranger);
  assert.equal(H.lastView(), null);

  // Both are shown again when the client list is loaded again.
  H.Manager.SetAvailability(stranger({ uuid: 'client-2' }), OFFER);
  H.state.views.length = 0;
  H.broadcast.emit('ClientConnectionsRestored');
  assert.deepEqual(
    H.state.views.map((Entry) => Entry[0]),
    ['client-2']
  );
});

test('a client whose only connection has a different key is told so, and what to do', async () => {
  const Clients = new Map([
    [
      'client-1',
      {
        UUID: 'client-1',
        Online: true,
        Nickname: 'FOH',
        EncryptionKeyChange: { Addresses: ['10.0.0.9'], Alone: true },
      },
    ],
  ]);
  const H = load({ clients: Clients });
  const Stranger = stranger();
  H.Manager.SetAvailability(Stranger, OFFER);
  const [Err] = await open(H);
  assert.match(Err, /different encryption key from the one on record/);
  assert.match(Err, /Reset Encryption Key on its Info tab\.$/);
  assert.deepEqual(Stranger.opens, []);

  // Said even before that connection has spoken of a terminal at all.
  const Silent = load({ clients: Clients });
  assert.match((await open(Silent))[0], /different encryption key/);

  // With the client proven here as well, the session is simply opened on it.
  Clients.get('client-1').EncryptionKeyChange = { Addresses: ['10.0.0.9'], Alone: false };
  const Client = makeSocket();
  H.Manager.SetAvailability(Client, OFFER);
  assert.equal((await open(H))[0], null);
  assert.equal(Client.opens.length, 1);
  assert.deepEqual(Stranger.opens, []);
});

// --- From the connection to the session ------------------------------------------
//
// The same through the client namespace, which is where each connection is
// judged: the real relay behind the real admission.

test('a second machine using a client ID with a key of its own gets no part of its terminal', async () => {
  const { KEY_A, KEY_B } = Namespace;
  const T = load();
  const H = await Namespace.setup({ terminal: T.Manager, keys: { 'client-1': KEY_A } });
  const Client = await H.connect({ encrypted: true, key: KEY_A });
  const Twin = await H.connect({ encrypted: true, key: KEY_B, address: '10.0.0.9' });
  for (const socket of [Client, Twin]) {
    socket.connected = true;
    socket.opens = [];
    socket.timeout = () => ({
      emit(_Event, Request, Reply) {
        socket.opens.push(Request);
        Reply(null, { Ok: true, Shell: { ID: 'sh', Label: 'sh' } });
      },
    });
  }
  const Offer = { Available: true, Shells: [{ ID: 'sh', Label: 'sh' }] };
  await Client.trigger('TerminalAvailability', Offer);
  // The last one to speak used to be the one the next session opened on.
  await Twin.trigger('TerminalAvailability', Offer);

  const Sink = makeSink();
  const [Err, Session] = await open(T, Sink);
  assert.equal(Err, null);
  assert.equal(Client.opens.length, 1);
  assert.deepEqual(Twin.opens, []);
  T.Manager.Input(Session.SessionID, 'whoami\r', 'desktop:1');
  assert.deepEqual(Client.sent('TerminalInput'), [[Session.SessionID, 'whoami\r']]);
  assert.deepEqual(Twin.sent('TerminalInput'), []);

  // Nor can it take the terminal away again, whatever it says and when it goes.
  await Twin.trigger('TerminalAvailability', { Available: false, Reason: 'disabled', Shells: [] });
  await Twin.trigger('TerminalExit', Session.SessionID, { ExitCode: 0 });
  H.sockets.delete(Twin.id);
  H.rooms.set('client-1', new Set([Client.id]));
  await Twin.trigger('disconnect', 'transport close');
  await settle();
  assert.equal(T.Manager._sessionCount(), 1);
  assert.deepEqual(Sink.exits, []);
  assert.equal(T.lastView().Available, true);
});
