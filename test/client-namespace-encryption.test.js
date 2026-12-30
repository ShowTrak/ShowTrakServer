const test = require('node:test');
const assert = require('node:assert/strict');

const { KEY_A, KEY_B, OFFER, setup } = require('../test-support/client-namespace-harness');

// How the client namespace applies the Client Encryption setting: what a client
// is offered, which connections are let in, and what a refused one can reach.
// The policy module is the real one: see the harness.

// --- What a client is offered ----------------------------------------------------

test('Preferred: a plain client is offered the certificate, and is otherwise untouched', async () => {
  const H = await setup();
  const socket = await H.connect();

  assert.deepEqual(await H.capabilities(socket), {
    Deltas: true,
    ExecutionOutput: true,
    Terminal: true,
    Elevation: true,
    FileTransfer: true,
    RemoteDesktop: true,
    Services: true,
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
    FileTransfer: true,
    RemoteDesktop: true,
    Services: true,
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

test('Preferred: a changed key is let in, but the one on record is kept', async () => {
  const H = await setup({ keys: { 'client-1': KEY_A } });
  const socket = await H.connect({ encrypted: true, key: KEY_B });
  assert.equal(socket.Blocked, false);
  assert.equal(H.store.get('client-1'), KEY_A);
  assert.deepEqual(H.calls.trusted, []);
  // Said on the client's entry: it is either a reset client or somebody else.
  // (What such a connection is kept from: client-namespace-proven.test.js.)
  assert.deepEqual(H.calls.keyChange, [['client-1', { Addresses: ['10.0.0.5'], Alone: true }]]);
});

test('a key that is the first, or the same, is nothing to report', async () => {
  const First = await setup();
  await First.connect({ encrypted: true, key: KEY_A });
  assert.deepEqual(First.calls.keyChange, []);
  const Same = await setup({ keys: { 'client-1': KEY_A } });
  await Same.connect({ encrypted: true, key: KEY_A });
  assert.deepEqual(Same.calls.keyChange, []);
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

test('Required: a first key nobody was waiting for is said, and the client keeps everything', async () => {
  const H = await setup({ mode: 'Required' });
  const socket = await H.connect({ encrypted: true, key: KEY_A });
  assert.deepEqual(H.calls.newKey, [['client-1', '10.0.0.5']]);
  // The client proven: Live Terminal and administrator runs are its as before.
  assert.equal(socket.Proven, true);
  assert.deepEqual(H.calls.keyChange, []);
  // Its next connection has the key on record.
  await H.connect({ encrypted: true, key: KEY_A });
  assert.equal(H.calls.newKey.length, 1);
});

test('a first key is no news after an adoption or a key reset, nor under Preferred', async () => {
  const Reset = await setup({ mode: 'Required', keys: { 'client-1': KEY_A } });
  Reset.SecureTransport.Manager.ForgetClientKey('client-1');
  await Reset.connect({ encrypted: true, key: KEY_B });
  assert.equal(Reset.store.get('client-1'), KEY_B);
  assert.deepEqual(Reset.calls.newKey, []);

  const Preferred = await setup();
  await Preferred.connect({ encrypted: true, key: KEY_A });
  assert.deepEqual(Preferred.calls.newKey, []);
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

test('Required: a client released because its show is not open can come back with a new key', async () => {
  const known = [];
  const H = await setup({ mode: 'Required', known, keys: { 'client-1': KEY_A } });
  // Its show is not open yet: told to unadopt, which makes it drop its key.
  const released = await H.connect({ encrypted: true, key: KEY_A });
  assert.equal(released.sent('Unadopt').length, 1);
  assert.equal(H.store.has('client-1'), false);

  known.push('client-1');
  const back = await H.connect({ encrypted: true, key: KEY_B });
  assert.equal(back.Blocked, false);
  assert.equal(H.store.get('client-1'), KEY_B);
});

test('a key on record is only let go of by the client that has it', async () => {
  const H = await setup({ mode: 'Required', known: [], keys: { 'client-1': KEY_A } });
  for (const Claim of [{ encrypted: true, key: KEY_B }, { encrypted: true }, { key: KEY_A }]) {
    const socket = await H.connect(Claim);
    assert.equal(socket.sent('Unadopt').length, 1);
    assert.equal(H.store.get('client-1'), KEY_A);
  }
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

// --- Remote Desktop --------------------------------------------------------------
// The same for Modules/RemoteDesktopManager (remote-desktop-manager.test.js).

function recordingRemoteDesktop() {
  const Calls = [];
  const record =
    (Name) =>
    (Socket, ...Args) =>
      Calls.push([Name, Socket.id, ...Args]);
  return {
    Calls,
    SetAvailability: record('SetAvailability'),
    HandleExit: record('HandleExit'),
    HandleDisconnect: record('HandleDisconnect'),
  };
}

const DESKTOP_SESSION = 'r0123456789abcdef0123456789abcdef';

test('what an adopted client says about its screen reaches the relay, tidied up', async () => {
  const remoteDesktop = recordingRemoteDesktop();
  const H = await setup({ remoteDesktop });
  const socket = await H.connect({ encrypted: true, key: KEY_A });
  await socket.trigger('RemoteDesktopAvailability', {
    Available: true,
    Reason: 'wayland',
    Control: false,
    ControlReason: 'view-only',
    SecureDesktop: 'who knows',
    Extra: 'ignored',
  });
  await socket.trigger('RemoteDesktopExit', DESKTOP_SESSION, { Reason: 'Not A Reason' });
  await socket.trigger('disconnect', 'ping timeout');
  assert.deepEqual(remoteDesktop.Calls, [
    [
      'SetAvailability',
      socket.id,
      {
        Available: true,
        Reason: null,
        Control: false,
        ControlReason: 'view-only',
        SecureDesktop: null,
      },
    ],
    ['HandleExit', socket.id, DESKTOP_SESSION, { Reason: 'failed', Error: null }],
    ['HandleDisconnect', socket.id],
  ]);
});

test('a client that is not adopted, or refused, offers no screen', async () => {
  const remoteDesktop = recordingRemoteDesktop();
  const Pending = await setup({ remoteDesktop, known: [] });
  const socket = await Pending.connect({ adopted: false, encrypted: true });
  await socket.trigger('RemoteDesktopAvailability', { Available: true, Control: true });
  assert.deepEqual(remoteDesktop.Calls, []);
  // Nor is a message that is not what it should be passed on.
  const Known = await setup({ remoteDesktop });
  const adopted = await Known.connect({ encrypted: true, key: KEY_A });
  await adopted.trigger('RemoteDesktopAvailability', 'yes please');
  await adopted.trigger('RemoteDesktopExit', '<img src=x>', { Reason: 'closed' });
  await adopted.trigger('RemoteDesktopExit', null, { Reason: 'closed' });
  assert.deepEqual(remoteDesktop.Calls, []);

  const Refused = await setup({ remoteDesktop, mode: 'Required' });
  const plain = await Refused.connect();
  for (const Event of ['RemoteDesktopAvailability', 'RemoteDesktopExit']) {
    assert.ok(!plain.handlers().includes(Event), Event);
  }
});

// --- File transfers ----------------------------------------------------------------
// The same for Modules/FileTransferManager (file-transfer-manager.test.js).

test('what an adopted client takes part in reaches the file transfers, and nothing odd does', async () => {
  const Calls = [];
  const fileTransfer = {
    SetAvailability: (Socket, Offer) => Calls.push(['SetAvailability', Socket.id, Offer]),
    HandleDisconnect: (Socket) => Calls.push(['HandleDisconnect', Socket.id]),
  };
  const Offer = { Offers: [{ Purpose: 'remote-desktop', Directions: ['to-client'] }] };
  const H = await setup({ fileTransfer });
  const socket = await H.connect({ encrypted: true, key: KEY_A });
  await socket.trigger('FileTransferAvailability', { ...Offer, Extra: 'ignored' });
  await socket.trigger('FileTransferAvailability', 'everything');
  await socket.trigger('disconnect', 'ping timeout');
  assert.deepEqual(Calls, [
    ['SetAvailability', socket.id, Offer],
    ['HandleDisconnect', socket.id],
  ]);

  Calls.length = 0;
  const Pending = await setup({ fileTransfer, known: [] });
  const stranger = await Pending.connect({ adopted: false, encrypted: true });
  await stranger.trigger('FileTransferAvailability', Offer);
  assert.deepEqual(Calls, []);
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

// --- Run on Launch ------------------------------------------------------------

test('a run-on-launch script that could not be started is recorded for an adopted client only', async () => {
  const Recorded = [];
  const executions = { RecordLaunchFailure: async (...Args) => Recorded.push(Args) };
  const H = await setup({ executions });
  const socket = await H.connect({ encrypted: true, key: KEY_A });

  await socket.trigger('LaunchScriptFailed', {
    ScriptID: 'Restart Playback',
    Error: 'The administrator helper is not installed on this client.',
  });
  // Not something a client sends: dropped.
  await socket.trigger('LaunchScriptFailed', { Error: 'no script' });
  await socket.trigger('LaunchScriptFailed', 'no');
  assert.deepEqual(Recorded, [
    ['client-1', 'Restart Playback', 'The administrator helper is not installed on this client.'],
  ]);

  const Waiting = await setup({ executions, known: [] });
  const Unknown = await Waiting.connect({ adopted: false, encrypted: true });
  await Unknown.trigger('LaunchScriptFailed', { ScriptID: 'Restart Playback', Error: 'x' });
  assert.equal(Recorded.length, 1);
});
