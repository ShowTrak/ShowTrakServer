const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

// How the client namespace applies the Client Encryption setting: what a client
// is offered, which connections are let in, and what a refused one can reach.
// The policy module is the real one (only its settings and certificate are
// stubbed), so these tests cover the rules as the server actually combines them.

const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const OFFER = { Certificate: 'PEM', Required: false };

const loggerStub = {
  CreateLogger: () => ({
    log: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    success: () => {},
  }),
};

function makeSocket({ uuid = 'client-1', adopted = true, encrypted = false, key } = {}) {
  const emitted = [];
  return {
    id: `sock-${Math.random().toString(36).slice(2, 8)}`,
    handshake: {
      query: { UUID: uuid, Adopted: adopted ? 'true' : 'false' },
      address: '10.0.0.5',
      headers: {},
      auth: key === undefined ? {} : { ClientKey: key },
    },
    request: { socket: { encrypted } },
    conn: {
      closed: 0,
      close() {
        this.closed += 1;
      },
    },
    rooms: new Set(),
    emitted,
    disconnected: null,
    _handlers: {},
    join(room) {
      this.rooms.add(room);
    },
    leave(room) {
      this.rooms.delete(room);
    },
    emit(event, ...args) {
      emitted.push({ event, args });
    },
    disconnect(flag) {
      this.disconnected = flag;
    },
    on(event, handler) {
      this._handlers[event] = handler;
    },
    async trigger(event, ...args) {
      if (this._handlers[event]) return this._handlers[event](...args);
    },
    handlers() {
      return Object.keys(this._handlers).sort();
    },
    sent(event) {
      return emitted.filter((e) => e.event === event).map((e) => e.args);
    },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function setup({
  mode = 'Preferred',
  known = ['client-1'],
  keys = {},
  terminal,
  elevation,
} = {}) {
  const state = { mode };
  const calls = { transport: [], disconnected: [], trusted: [], pending: [], keyReplaced: [] };
  const store = new Map(Object.entries(keys));
  const broadcast = new EventEmitter();
  const sockets = new Map();

  const SecureTransport = {
    Manager: {
      GetCertificate: () => 'PEM',
      CheckClientKey: (uuid, key) => {
        if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return 'none';
        if (!store.has(uuid)) return 'new';
        return store.get(uuid) === key ? 'match' : 'mismatch';
      },
      TrustClientKey: (uuid, key) => {
        calls.trusted.push([uuid, key]);
        store.set(uuid, key);
        return true;
      },
    },
  };

  const { SetupClientNamespace } = loadWithMocks(
    dist('Server', 'client-namespace.js'),
    {
      '../Logger': loggerStub,
      '../Broadcast': { Manager: broadcast },
      '../SettingsManager': {
        Manager: { GetValue: async (Key) => (Key === 'CLIENT_ENCRYPTION' ? state.mode : null) },
      },
      '../TerminalManager': {
        Manager: terminal || {
          SetAvailability: () => {},
          HandleOutput: () => {},
          HandleExit: () => {},
          HandleDisconnect: () => {},
        },
      },
      '../ElevationManager': {
        Manager: elevation || { SetAvailability: () => {}, HandleDisconnect: () => {} },
      },
      '../SecureTransport': SecureTransport,
      // The policy module's own view of SecureTransport (it asks for the certificate).
      './index': SecureTransport,
      '../VariableManager': {
        Manager: { GetPayload: async () => ({ Environment: {}, Exported: [] }) },
      },
      '../AdoptionManager': {
        Manager: {
          AddClientPendingAdoption: async (uuid) => calls.pending.push(uuid),
          RemoveClientPendingAdoption: () => {},
          IsPendingAdoption: () => false,
        },
      },
      '../ClientManager': {
        Manager: {
          Exists: async (uuid) => known.includes(uuid),
          Get: async (uuid) => [null, known.includes(uuid) ? { UUID: uuid } : null],
          Heartbeat: async () => [null, 'ok'],
          SetTransport: async (uuid, transport) => {
            calls.transport.push([uuid, transport]);
            return [null, true];
          },
          NoteHeartbeatSource: () => {},
          ForgetHeartbeatSource: () => {},
          Disconnected: async (uuid, options) => {
            calls.disconnected.push([uuid, options]);
          },
          NoteEncryptionKeyReplaced: async (uuid) => {
            calls.keyReplaced.push(uuid);
          },
        },
      },
      '../IdentifyManager': { Manager: { HandleDisconnect: async () => {} } },
      '../ScriptManager': { Manager: { GetScripts: async () => [] } },
      '../ScriptExecutionManager': { Manager: {} },
      '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-token-1' } },
    },
    { alsoEvict: [dist('SecureTransport', 'policy.js')] }
  );

  let connectionHandler;
  const rooms = new Map();
  const io = {
    on: (_event, handler) => (connectionHandler = handler),
    sockets: { sockets, adapter: { rooms } },
  };
  SetupClientNamespace(io);
  // The namespace reads the setting once at start-up (and again when it changes).
  await settle();

  const connect = async (options) => {
    const socket = makeSocket(options);
    sockets.set(socket.id, socket);
    await connectionHandler(socket);
    await settle();
    return socket;
  };
  const capabilities = async (socket) => {
    let reply;
    await socket.trigger('GetServerCapabilities', (caps) => (reply = caps));
    return reply;
  };
  const changeMode = async (next) => {
    state.mode = next;
    broadcast.emit('ClientEncryptionChanged');
    await settle();
  };
  return { connect, capabilities, changeMode, calls, store, broadcast, sockets, state, rooms };
}

// --- What a client is offered ----------------------------------------------------

test('Preferred: a plain client is offered the certificate, and is otherwise untouched', async () => {
  const H = await setup();
  const socket = await H.connect();

  assert.deepEqual(await H.capabilities(socket), {
    Deltas: true,
    ExecutionOutput: true,
    Terminal: true,
    Elevation: true,
    Secure: OFFER,
  });
  assert.equal(socket.Blocked, false);
  assert.equal(socket.rooms.has('client-1'), true);
  assert.ok(socket.handlers().includes('Heartbeat'));
  assert.deepEqual(H.calls.transport, [['client-1', { Encrypted: false, Block: null }]]);
  assert.deepEqual(H.calls.trusted, []);
});

test('Off: the capability reply is exactly what it was before encryption existed', async () => {
  const H = await setup({ mode: 'Off' });
  const socket = await H.connect();
  // No `Secure` key at all: an older client would not care, but nothing new is
  // sent that does not need to be.
  assert.deepEqual(await H.capabilities(socket), {
    Deltas: true,
    ExecutionOutput: true,
    Terminal: true,
    Elevation: true,
  });
});

test('Off: a client that is still encrypted is told to step down', async () => {
  const H = await setup({ mode: 'Off', keys: { 'client-1': KEY_A } });
  const socket = await H.connect({ encrypted: true, key: KEY_A });
  assert.deepEqual((await H.capabilities(socket)).Secure, {
    Certificate: 'PEM',
    Required: false,
    Disabled: true,
  });
  assert.equal(socket.Blocked, false, 'it is still let in: only it can be told');
});

// --- Keys ------------------------------------------------------------------------

test('an encrypted client first key is recorded, and its transport noted', async () => {
  const H = await setup();
  const socket = await H.connect({ encrypted: true, key: KEY_A });

  assert.equal(socket.Encrypted, true);
  assert.deepEqual(H.calls.trusted, [['client-1', KEY_A]]);
  assert.deepEqual(H.calls.transport, [['client-1', { Encrypted: true, Block: null }]]);
});

test('Preferred: a changed key replaces the one on record', async () => {
  const H = await setup({ keys: { 'client-1': KEY_A } });
  const socket = await H.connect({ encrypted: true, key: KEY_B });
  assert.equal(socket.Blocked, false);
  assert.equal(H.store.get('client-1'), KEY_B);
  // Said in the audit log: it is either a reset client or somebody else.
  assert.deepEqual(H.calls.keyReplaced, ['client-1']);
});

test('a key that is the first, or the same, is nothing to report', async () => {
  const First = await setup();
  await First.connect({ encrypted: true, key: KEY_A });
  assert.deepEqual(First.calls.keyReplaced, []);
  const Same = await setup({ keys: { 'client-1': KEY_A } });
  await Same.connect({ encrypted: true, key: KEY_A });
  assert.deepEqual(Same.calls.keyReplaced, []);
});

test('a key claimed over plain HTTP is never recorded', async () => {
  const H = await setup();
  await H.connect({ encrypted: false, key: KEY_A });
  assert.deepEqual(H.calls.trusted, []);
  assert.equal(H.store.has('client-1'), false);
});

// --- Required --------------------------------------------------------------------

test('Required: a plain adopted client is refused, and reaches nothing but the offer', async () => {
  const H = await setup({ mode: 'Required' });
  const socket = await H.connect();

  assert.equal(socket.Blocked, true);
  // Out of the room everything for this client is addressed to: no scripts, no
  // show variables, nothing.
  assert.equal(socket.rooms.has('client-1'), false);
  assert.deepEqual(socket.handlers(), ['GetServerCapabilities', 'disconnect']);
  assert.deepEqual(H.calls.transport, [['client-1', { Block: 'required' }]]);
  // What it is told is how to encrypt; none of the features are advertised.
  assert.deepEqual(await H.capabilities(socket), {
    Deltas: false,
    ExecutionOutput: false,
    Secure: { Certificate: 'PEM', Required: true },
  });
  // It is not disconnected: an older client would only reconnect in a loop.
  assert.equal(socket.disconnected, null);
  assert.equal(socket.conn.closed, 0);
});

test('Required: an encrypted client with the key on record is let in', async () => {
  const H = await setup({ mode: 'Required', keys: { 'client-1': KEY_A } });
  const socket = await H.connect({ encrypted: true, key: KEY_A });
  assert.equal(socket.Blocked, false);
  assert.ok(socket.handlers().includes('Heartbeat'));
  assert.deepEqual((await H.capabilities(socket)).Secure, { Certificate: 'PEM', Required: true });
  assert.deepEqual(H.calls.trusted, [], 'a matching key is not rewritten');
});

test('Required: a first key is taken on trust', async () => {
  const H = await setup({ mode: 'Required' });
  const socket = await H.connect({ encrypted: true, key: KEY_A });
  assert.equal(socket.Blocked, false);
  assert.equal(H.store.get('client-1'), KEY_A);
});

test('Required: the wrong key, or none, is refused even over TLS', async () => {
  const H = await setup({ mode: 'Required', keys: { 'client-1': KEY_A } });
  const wrong = await H.connect({ encrypted: true, key: KEY_B });
  assert.equal(wrong.Blocked, true);
  assert.equal(H.store.get('client-1'), KEY_A, 'the key on record is not replaced');
  const none = await H.connect({ encrypted: true });
  assert.equal(none.Blocked, true);
  assert.deepEqual(
    H.calls.transport.map((c) => c[1]),
    [{ Block: 'key' }, { Block: 'key' }]
  );
});

test('Required: a refused connection going away clears the flag, unless another is still refused', async () => {
  const H = await setup({ mode: 'Required' });
  const first = await H.connect();
  const second = await H.connect();
  H.calls.transport.length = 0;

  H.sockets.delete(first.id);
  await first.trigger('disconnect', 'transport close');
  assert.deepEqual(H.calls.transport, [], 'the other refused connection still stands');

  H.sockets.delete(second.id);
  await second.trigger('disconnect', 'transport close');
  assert.deepEqual(H.calls.transport, [['client-1', { Block: null }]]);
  // A refused connection was never the client being online, so there is
  // nothing to time out.
  assert.deepEqual(H.calls.disconnected, []);
});

test('Required: adoption is unaffected, and an unknown client is still told to unadopt', async () => {
  const H = await setup({ mode: 'Required', known: [] });
  // A client this server does not know claims to be adopted: the existing
  // answer, so it can be adopted afresh.
  const stray = await H.connect({ uuid: 'stray-1' });
  assert.equal(stray.Blocked, false);
  assert.equal(stray.sent('Unadopt').length, 1);

  // A machine waiting for adoption is listed as always, over plain HTTP.
  const pending = await H.connect({ uuid: 'new-1', adopted: false });
  assert.equal(pending.Blocked, false);
  await pending.trigger('AdoptionHeartbeat', {
    BootTime: 1,
    Hostname: 'new',
    OperatingSystem: 'Linux',
    Version: '3.32.0',
  });
  assert.deepEqual(H.calls.pending, ['new-1']);
});

test('a known client that reappears unadopted is adopted with the certificate', async () => {
  const H = await setup();
  const socket = await H.connect({ adopted: false });
  await socket.trigger('AdoptionHeartbeat', {
    BootTime: 1,
    Hostname: 'back',
    OperatingSystem: 'Linux',
    Version: '3.32.0',
  });
  assert.deepEqual(socket.sent('Adopt'), [[{ Secure: OFFER }]]);
});

test('Off: the Adopt message carries no payload, as before', async () => {
  const H = await setup({ mode: 'Off' });
  const socket = await H.connect({ adopted: false });
  await socket.trigger('AdoptionHeartbeat', {
    BootTime: 1,
    Hostname: 'back',
    OperatingSystem: 'Linux',
    Version: '3.30.0',
  });
  assert.deepEqual(socket.sent('Adopt'), [[]]);
});

// --- Switching to TLS --------------------------------------------------------------

test('a client that announces its switch to TLS is given a few seconds of grace', async () => {
  const H = await setup();
  const socket = await H.connect();
  let acknowledged = false;
  await socket.trigger('SecureHandoff', () => (acknowledged = true));
  assert.equal(acknowledged, true);

  H.sockets.delete(socket.id);
  await socket.trigger('disconnect', 'client namespace disconnect');
  assert.deepEqual(H.calls.disconnected, [['client-1', { MinGraceSeconds: 8 }]]);
});

test('an ordinary disconnect gets no extra grace', async () => {
  const H = await setup();
  const socket = await H.connect();
  H.sockets.delete(socket.id);
  await socket.trigger('disconnect', 'transport close');
  assert.deepEqual(H.calls.disconnected, [['client-1', {}]]);
});

test('a handoff announcement without a callback is fine (nothing to acknowledge)', async () => {
  const H = await setup();
  const socket = await H.connect();
  await socket.trigger('SecureHandoff');
  assert.ok(socket.SecureHandoffAt > 0);
});

// --- The setting changes -----------------------------------------------------------

test('changing the setting tells every client, and re-judges the refused ones', async () => {
  const H = await setup({ mode: 'Required', keys: { 'client-2': KEY_A } });
  const refused = await H.connect({ uuid: 'client-1' });
  const secure = await H.connect({ uuid: 'client-2', encrypted: true, key: KEY_A });
  assert.equal(refused.Blocked, true);

  await H.changeMode('Preferred');

  assert.deepEqual(refused.sent('SecurePolicy'), [[OFFER]]);
  assert.deepEqual(secure.sent('SecurePolicy'), [[OFFER]]);
  // Bounced at the transport, so that every client version reconnects by
  // itself; a Socket.IO disconnect would be final.
  assert.equal(refused.conn.closed, 1);
  assert.equal(refused.disconnected, null);
  assert.equal(secure.conn.closed, 0);
});

test('switching to Required gives plain clients time to encrypt before dropping them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const H = await setup({ known: ['client-1', 'client-2'], keys: { 'client-2': KEY_A } });
  const plain = await H.connect({ uuid: 'client-1' });
  const secure = await H.connect({ uuid: 'client-2', encrypted: true, key: KEY_A });
  const pending = await H.connect({ uuid: 'new-1', adopted: false });

  await H.changeMode('Required');
  assert.deepEqual(plain.sent('SecurePolicy'), [[{ Certificate: 'PEM', Required: true }]]);
  assert.equal(plain.conn.closed, 0, 'not yet: a client that can encrypt is switching');

  t.mock.timers.tick(14_000);
  assert.equal(plain.conn.closed, 0);
  t.mock.timers.tick(2_000);
  assert.equal(plain.conn.closed, 1, 'still plain after the grace: dropped, to be refused');
  assert.equal(secure.conn.closed, 0);
  assert.equal(pending.conn.closed, 0, 'a machine awaiting adoption is left alone');
});

test('going back from Required before the grace ends drops nobody', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const H = await setup();
  const plain = await H.connect();
  await H.changeMode('Required');
  await H.changeMode('Preferred');
  t.mock.timers.tick(60_000);
  assert.equal(plain.conn.closed, 0);
});

test('Off tells an encrypted client to step down straight away', async () => {
  const H = await setup({ keys: { 'client-1': KEY_A } });
  const socket = await H.connect({ encrypted: true, key: KEY_A });
  await H.changeMode('Off');
  assert.deepEqual(socket.sent('SecurePolicy'), [
    [{ Certificate: 'PEM', Required: false, Disabled: true }],
  ]);
});

test('a setting event that changes nothing sends nothing', async () => {
  const H = await setup();
  const socket = await H.connect();
  await H.changeMode('Preferred');
  assert.deepEqual(socket.sent('SecurePolicy'), []);
});

test('resetting a client key bounces that client only', async () => {
  const H = await setup({ mode: 'Required', known: ['client-1', 'client-2'] });
  const one = await H.connect({ uuid: 'client-1', encrypted: true, key: KEY_A });
  const two = await H.connect({ uuid: 'client-2', encrypted: true, key: KEY_B });

  H.broadcast.emit('ClientEncryptionKeyReset', 'client-1');
  assert.equal(one.conn.closed, 1);
  assert.equal(two.conn.closed, 0);
  // Anything that is not a UUID is ignored.
  H.broadcast.emit('ClientEncryptionKeyReset', undefined);
  assert.equal(two.conn.closed, 0);
});

// --- Live Terminal ---------------------------------------------------------------
// How the namespace feeds Modules/TerminalManager (whose own rules are in
// terminal-manager.test.js): what a client may say, and on which connection.

function recordingTerminal() {
  const Calls = [];
  const record =
    (Name) =>
    (Socket, ...Args) =>
      Calls.push([Name, Socket.id, ...Args]);
  return {
    Calls,
    SetAvailability: record('SetAvailability'),
    HandleOutput: record('HandleOutput'),
    HandleExit: record('HandleExit'),
    HandleDisconnect: record('HandleDisconnect'),
  };
}

const SESSION = 't0123456789abcdef0123456789abcdef';

test('what an adopted client says about its terminal reaches the relay, tidied up', async () => {
  const terminal = recordingTerminal();
  const H = await setup({ terminal });
  const socket = await H.connect({ encrypted: true, key: KEY_A });

  await socket.trigger('TerminalAvailability', {
    Available: true,
    Shells: [
      { ID: 'zsh', Label: '  zsh  ' },
      { ID: '../../bin/sh', Label: 'nope' },
      { ID: 'zsh', Label: 'again' },
    ],
    Extra: 'ignored',
  });
  await socket.trigger('TerminalOutput', SESSION, 'hello');
  await socket.trigger('TerminalExit', SESSION, {
    ExitCode: 3,
    Signal: null,
    Reason: 'Not A Reason',
  });
  assert.deepEqual(terminal.Calls, [
    [
      'SetAvailability',
      socket.id,
      { Available: true, Reason: null, Shells: [{ ID: 'zsh', Label: 'zsh' }] },
    ],
    ['HandleOutput', socket.id, SESSION, 'hello'],
    ['HandleExit', socket.id, SESSION, { ExitCode: 3, Signal: null, Reason: null }],
  ]);
});

test('terminal messages that are not what they should be are dropped', async () => {
  const terminal = recordingTerminal();
  const H = await setup({ terminal });
  const socket = await H.connect({ encrypted: true, key: KEY_A });

  await socket.trigger('TerminalAvailability', 'yes please');
  await socket.trigger('TerminalOutput', SESSION, 'x'.repeat(64 * 1024 + 1));
  await socket.trigger('TerminalOutput', SESSION, { toString: () => 'x' });
  await socket.trigger('TerminalOutput', '<img src=x>', 'x');
  await socket.trigger('TerminalExit', null, { ExitCode: 0 });
  assert.deepEqual(terminal.Calls, []);
});

test('a client waiting to be adopted cannot offer a terminal', async () => {
  const terminal = recordingTerminal();
  const H = await setup({ terminal, known: [] });
  const socket = await H.connect({ adopted: false, encrypted: true });
  await socket.trigger('TerminalAvailability', {
    Available: true,
    Shells: [{ ID: 'sh', Label: 'sh' }],
  });
  assert.deepEqual(terminal.Calls, []);
});

test('a client refused by the encryption policy is not listened to at all', async () => {
  const terminal = recordingTerminal();
  const H = await setup({ terminal, mode: 'Required' });
  const socket = await H.connect(); // plain connection, as an older client makes
  assert.equal(socket.Blocked, true);
  for (const Event of ['TerminalAvailability', 'TerminalOutput', 'TerminalExit']) {
    assert.ok(!socket.handlers().includes(Event), Event);
  }
});

test("a session's connection closing is always passed on, even with a newer one already open", async () => {
  const terminal = recordingTerminal();
  const H = await setup({ terminal });
  const socket = await H.connect({ encrypted: true, key: KEY_A });
  // The client's next connection is already in its room: for everything else
  // this close is stale, but a terminal session lived on this very socket.
  H.rooms.set('client-1', new Set(['sock-next']));
  await socket.trigger('disconnect', 'ping timeout');
  assert.deepEqual(terminal.Calls, [['HandleDisconnect', socket.id]]);
  assert.deepEqual(H.calls.disconnected, [], 'and the client itself stays online');
});

// --- Running as administrator -------------------------------------------------
//
// Same shape as the terminal: a client says what it can do on this connection,
// and the server keeps that only for as long as the connection lasts.

function recordingElevation() {
  const Calls = [];
  return {
    Calls,
    SetAvailability: (socket, availability) =>
      Calls.push(['SetAvailability', socket.id, availability]),
    HandleDisconnect: (socket) => Calls.push(['HandleDisconnect', socket.id]),
  };
}

test('what an adopted client says about administrator rights is kept, tidied up', async () => {
  const elevation = recordingElevation();
  const H = await setup({ elevation });
  const socket = await H.connect({ encrypted: true, key: KEY_A });
  assert.ok(socket.handlers().includes('ElevationAvailability'));

  await socket.trigger('ElevationAvailability', { Available: true, Mode: 'helper', Extra: 1 });
  await socket.trigger('ElevationAvailability', { Available: false, Reason: 'not-installed' });
  // Not an answer at all: dropped.
  await socket.trigger('ElevationAvailability', 'yes please');
  assert.deepEqual(elevation.Calls, [
    ['SetAvailability', socket.id, { Available: true, Reason: null, Mode: 'helper' }],
    ['SetAvailability', socket.id, { Available: false, Reason: 'not-installed', Mode: null }],
  ]);
});

test('a client waiting to be adopted, or refused, is not asked about administrator rights', async () => {
  const elevation = recordingElevation();
  const Waiting = await setup({ elevation, known: [] });
  const socket = await Waiting.connect({ adopted: false, encrypted: true });
  await socket.trigger('ElevationAvailability', { Available: true, Mode: 'native' });
  assert.deepEqual(elevation.Calls, []);

  const Refused = await setup({ elevation, mode: 'Required' });
  const plain = await Refused.connect();
  assert.equal(plain.Blocked, true);
  assert.ok(!plain.handlers().includes('ElevationAvailability'));
});

test("what a connection said goes with it, even with the client's next one already open", async () => {
  const elevation = recordingElevation();
  const H = await setup({ elevation });
  const socket = await H.connect({ encrypted: true, key: KEY_A });
  H.rooms.set('client-1', new Set(['sock-next']));
  await socket.trigger('disconnect', 'ping timeout');
  assert.deepEqual(elevation.Calls, [['HandleDisconnect', socket.id]]);
});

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
