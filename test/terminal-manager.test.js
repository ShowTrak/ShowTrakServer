const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

// Modules/TerminalManager: the server half of the Live Terminal. It runs no
// shell itself; what it owns is the decision to open one on a client and the
// promise that a session never outlives its connection, the window that opened
// it, or the setting that allows it. Those are the rules pinned here, against
// fake client sockets.

const settle = () => new Promise((resolve) => setImmediate(resolve));

const SHELLS = [
  { ID: 'zsh', Label: 'zsh' },
  { ID: 'bash', Label: 'bash' },
];
const OFFER = { Available: true, Reason: null, Shells: SHELLS };

function load({ enabled = true, clients } = {}) {
  const state = {
    enabled,
    clients:
      clients || new Map([['client-1', { UUID: 'client-1', Online: true, Nickname: 'FOH' }]]),
    views: [],
    audit: [],
  };
  const broadcast = new EventEmitter();
  const Source = require(path.join(__dirname, '..', 'dist', 'Modules', 'AuditLog', 'source.js'));
  const mocks = {
    '../Logger': {
      CreateLogger: () => ({ log() {}, info() {}, warn() {}, error() {}, debug() {} }),
    },
    '../Broadcast': { Manager: broadcast },
    '../SettingsManager': {
      Manager: {
        GetValue: async (Key) => (Key === 'SYSTEM_ALLOW_TERMINAL' ? state.enabled : null),
      },
    },
    '../ClientManager': {
      Manager: {
        Get: async (UUID) => [null, state.clients.get(UUID) || null],
        SetTerminal: async (UUID, View) => {
          state.views.push([UUID, View]);
        },
      },
    },
    '../AuditLog/edits': {
      RecordAction: (Entry) => state.audit.push({ ...Entry, Source: Source.CurrentAuditSource() }),
    },
    '../AuditLog/status': { ClientDisplayName: (Client) => Client.Nickname || Client.UUID },
    '../Shared/audit-names': { AuditStep: async (Fn) => Fn() },
  };
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'TerminalManager', 'index.js'),
    mocks
  );
  const lastView = (UUID = 'client-1') => {
    const Found = state.views.filter((Entry) => Entry[0] === UUID).at(-1);
    return Found ? Found[1] : undefined;
  };
  const summaries = () => state.audit.map((Entry) => Entry.Summary.map((Part) => Part.T).join(''));
  return { Manager, state, broadcast, lastView, summaries, Source };
}

let SocketCount = 0;
/** A client's socket. `answer` decides how it replies to TerminalOpen. */
function makeSocket({ uuid = 'client-1', encrypted = true, answer } = {}) {
  const Socket = {
    id: `sock-${++SocketCount}`,
    UUID: uuid,
    connected: true,
    Encrypted: encrypted,
    Blocked: false,
    sent: [],
    opens: [],
    answer:
      answer === undefined
        ? (Request, Reply) => Reply(null, { Ok: true, Shell: { ID: 'zsh', Label: 'zsh' } })
        : answer,
    emit(Event, ...Args) {
      Socket.sent.push([Event, ...Args]);
    },
    timeout(Ms) {
      return {
        emit(Event, Request, Reply) {
          Socket.opens.push({ Ms, Event, Request, Reply });
          if (Socket.answer) Socket.answer(Request, Reply);
        },
      };
    },
  };
  return Socket;
}

function makeSink() {
  const Sink = {
    output: [],
    exits: [],
    Output: (SessionID, Data) => Sink.output.push([SessionID, Data]),
    Exit: (Exit) => Sink.exits.push(Exit),
  };
  return Sink;
}

/** A client that offered a terminal, and one session open on it. */
async function opened(Options = {}) {
  const H = load(Options);
  const Socket = makeSocket(Options.socket);
  H.Manager.SetAvailability(Socket, OFFER);
  const Sink = makeSink();
  const [Err, Session] = await H.Manager.Open(
    'client-1',
    { Shell: null, Cols: 120, Rows: 40 },
    'desktop:1',
    Sink
  );
  assert.equal(Err, null);
  return { ...H, Socket, Sink, Session };
}

// --- Who may have a terminal -------------------------------------------------------

test('a client that never said it has a terminal is treated as too old', async () => {
  const H = load();
  const [Err, Session] = await H.Manager.Open(
    'client-1',
    { Cols: 80, Rows: 24 },
    'desktop:1',
    makeSink()
  );
  assert.match(Err, /needs ShowTrak Client 3\.32\.0 or newer/);
  assert.equal(Session, null);
  assert.equal(H.Manager._sessionCount(), 0);
});

test('what a client offers is published on it, shells and all', () => {
  const H = load();
  H.Manager.SetAvailability(makeSocket(), OFFER);
  assert.deepEqual(H.lastView(), { Available: true, Reason: null, Shells: SHELLS, Active: false });
});

test('what connected clients offer is published again when the client list is loaded again', () => {
  const H = load();
  const Socket = makeSocket();
  H.Manager.SetAvailability(Socket, OFFER);
  H.state.views.length = 0;

  H.broadcast.emit('ClientListLoaded');
  assert.deepEqual(H.state.views, [
    ['client-1', { Available: true, Reason: null, Shells: SHELLS, Active: false }],
  ]);

  // Nothing is left to say once it has gone.
  H.Manager.HandleDisconnect(Socket);
  H.state.views.length = 0;
  H.broadcast.emit('ClientListLoaded');
  assert.deepEqual(H.state.views, []);
});

test('an unencrypted connection gets no terminal, whatever the client claims', async () => {
  const H = load();
  const Socket = makeSocket({ encrypted: false });
  H.Manager.SetAvailability(Socket, OFFER);
  assert.deepEqual(H.lastView(), {
    Available: false,
    Reason: 'unencrypted',
    Shells: [],
    Active: false,
  });
  const [Err] = await H.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink());
  assert.match(Err, /needs an encrypted connection/);
  assert.deepEqual(Socket.opens, [], 'the client is never asked');

  // The same goes for a connection the encryption policy has refused.
  const Refused = makeSocket();
  Refused.Blocked = true;
  H.Manager.SetAvailability(Refused, OFFER);
  assert.equal(H.lastView().Reason, 'unencrypted');
});

test("a client's own reasons are passed on to the operator", async () => {
  for (const [Reason, View, Message] of [
    ['disabled', 'client-disabled', /switched off on this client/],
    ['unencrypted', 'unencrypted', /encrypted connection/],
    ['unsupported', 'unsupported', /not available on this client/],
  ]) {
    const H = load();
    H.Manager.SetAvailability(makeSocket(), { Available: false, Reason, Shells: [] });
    assert.equal(H.lastView().Reason, View);
    const [Err] = await H.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink());
    assert.match(Err, Message);
  }
});

test('nothing opens with the feature off, on an offline client, or on one that is not a client', async () => {
  const Off = load({ enabled: false });
  const Socket = makeSocket();
  Off.Manager.SetAvailability(Socket, OFFER);
  assert.match(
    (await Off.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink()))[0],
    /switched off in ShowTrak Preferences/
  );
  assert.deepEqual(Socket.opens, []);

  const Offline = load({
    clients: new Map([['client-1', { UUID: 'client-1', Online: false }]]),
  });
  Offline.Manager.SetAvailability(makeSocket(), OFFER);
  assert.match(
    (await Offline.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink()))[0],
    /offline/
  );

  const Integrated = load({
    clients: new Map([['client-1', { UUID: 'client-1', Online: true, Integrated: true }]]),
  });
  Integrated.Manager.SetAvailability(makeSocket(), OFFER);
  assert.match(
    (await Integrated.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink()))[0],
    /needs ShowTrak Client/
  );

  const Unknown = load();
  assert.equal(
    (await Unknown.Manager.Open('nobody', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink()))[0],
    'Client not found.'
  );
});

test('a setting that cannot be read as "off" leaves the feature on', async () => {
  const H = load({ enabled: undefined });
  H.Manager.SetAvailability(makeSocket(), OFFER);
  const [Err] = await H.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink());
  assert.equal(Err, null);
});

// --- Opening -----------------------------------------------------------------------

test('opening asks the client once, with a size it can use, and reports the shell it started', async () => {
  const H = await opened();
  assert.equal(H.Socket.opens.length, 1);
  const { Ms, Event, Request } = H.Socket.opens[0];
  assert.equal(Event, 'TerminalOpen');
  assert.equal(Ms, 10000, 'the client gets ten seconds to answer');
  assert.match(Request.SessionID, /^t[0-9a-f]{32}$/);
  assert.deepEqual(
    { ...Request, SessionID: 'x' },
    { SessionID: 'x', Shell: null, Cols: 120, Rows: 40 }
  );
  assert.deepEqual(H.Session, {
    SessionID: Request.SessionID,
    UUID: 'client-1',
    Shell: { ID: 'zsh', Label: 'zsh' },
  });
  assert.equal(H.lastView().Active, true);
});

test('a size that makes no sense is replaced by one that does', async () => {
  const H = load();
  const Socket = makeSocket();
  H.Manager.SetAvailability(Socket, OFFER);
  for (const [Cols, Rows, Expected] of [
    [NaN, undefined, [80, 24]],
    [100000, 100000, [500, 300]],
    [0, 0, [2, 1]],
    [132.9, 43.2, [132, 43]],
  ]) {
    await H.Manager.Open('client-1', { Cols, Rows }, 'desktop:1', makeSink());
    const { Request } = Socket.opens.at(-1);
    assert.deepEqual([Request.Cols, Request.Rows], Expected);
  }
});

test('only a shell the client offered can be asked for', async () => {
  const H = load();
  const Socket = makeSocket();
  H.Manager.SetAvailability(Socket, OFFER);
  const [Err] = await H.Manager.Open(
    'client-1',
    { Shell: '/bin/evil', Cols: 80, Rows: 24 },
    'desktop:1',
    makeSink()
  );
  assert.equal(Err, 'That shell is not available on this client.');
  assert.deepEqual(Socket.opens, []);

  await H.Manager.Open('client-1', { Shell: 'bash', Cols: 80, Rows: 24 }, 'desktop:1', makeSink());
  assert.equal(Socket.opens[0].Request.Shell, 'bash');
});

test('opening is written to the audit log as a warning, with the shell and who asked', async () => {
  const H = load();
  H.Manager.SetAvailability(makeSocket(), OFFER);
  await H.Source.RunWithAuditSource('desktop', () =>
    H.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink())
  );
  assert.equal(H.state.audit.length, 1);
  const [Entry] = H.state.audit;
  assert.deepEqual(H.summaries(), ['Opened a terminal on FOH']);
  assert.equal(Entry.Severity, 'warning');
  assert.equal(Entry.EntityType, 'client');
  assert.equal(Entry.EntityID, 'client-1');
  assert.deepEqual(Entry.Details, ['Shell: zsh']);
  assert.equal(Entry.Source, 'desktop');
});

// --- Administrator rights ---------------------------------------------------------

const ROOT = { ID: 'administrator', Label: 'Administrator (sudo)', Elevated: true };
const WITH_ROOT = { Available: true, Reason: null, Shells: [...SHELLS, ROOT] };
const rootAnswer = (Request, Reply) =>
  Reply(null, {
    Ok: true,
    Shell: Request.Shell === 'administrator' ? ROOT : { ID: 'zsh', Label: 'zsh' },
  });

test('a shell with administrator rights is published as one, for the picker to say so', () => {
  const H = load();
  H.Manager.SetAvailability(makeSocket(), WITH_ROOT);
  assert.deepEqual(H.lastView().Shells, [...SHELLS, ROOT]);
});

test('an administrator terminal is only ever opened by name, and is recorded as one', async () => {
  const H = load();
  const Socket = makeSocket({ answer: rootAnswer });
  H.Manager.SetAvailability(Socket, WITH_ROOT);

  // Naming no shell gets the client's default, which is an ordinary one.
  const [, Plain] = await H.Manager.Open(
    'client-1',
    { Cols: 80, Rows: 24 },
    'desktop:1',
    makeSink()
  );
  assert.deepEqual(Plain.Shell, { ID: 'zsh', Label: 'zsh' });
  assert.equal(Socket.opens[0].Request.Shell, null);

  const Sink = makeSink();
  const [Err, Session] = await H.Manager.Open(
    'client-1',
    { Shell: 'administrator', Cols: 80, Rows: 24 },
    'desktop:1',
    Sink
  );
  assert.equal(Err, null);
  assert.deepEqual(Session.Shell, ROOT);
  assert.equal(Socket.opens[1].Request.Shell, 'administrator');

  const Opened = H.state.audit.at(-1);
  assert.equal(H.summaries().at(-1), 'Opened an administrator terminal on FOH');
  assert.equal(Opened.Severity, 'warning');
  assert.deepEqual(Opened.Details, ['Shell: Administrator (sudo)', 'Administrator rights: yes']);

  await H.Manager.Close(Session.SessionID, 'desktop:1');
  await new Promise((Resolve) => setImmediate(Resolve));
  assert.equal(H.summaries().at(-1), 'Administrator terminal session on FOH ended');
});

test('a client cannot talk an administrator session into being recorded as an ordinary one', async () => {
  const H = load();
  // Offered as an administrator shell, answered as if it were not.
  const Socket = makeSocket({
    answer: (Request, Reply) =>
      Reply(null, { Ok: true, Shell: { ID: 'administrator', Label: 'Just a shell' } }),
  });
  H.Manager.SetAvailability(Socket, WITH_ROOT);
  const [, Session] = await H.Manager.Open(
    'client-1',
    { Shell: 'administrator', Cols: 80, Rows: 24 },
    'desktop:1',
    makeSink()
  );
  assert.equal(Session.Shell.Elevated, true);
  assert.equal(H.summaries().at(-1), 'Opened an administrator terminal on FOH');
});

test('a client that says only when it starts the shell that it has administrator rights is believed', async () => {
  const H = load();
  // An older offer (or one made before the client knew it was elevated).
  const Socket = makeSocket({
    answer: (Request, Reply) =>
      Reply(null, { Ok: true, Shell: { ID: 'zsh', Label: 'zsh', Elevated: true } }),
  });
  H.Manager.SetAvailability(Socket, OFFER);
  const [, Session] = await H.Manager.Open(
    'client-1',
    { Cols: 80, Rows: 24 },
    'desktop:1',
    makeSink()
  );
  assert.deepEqual(Session.Shell, { ID: 'zsh', Label: 'zsh', Elevated: true });
  assert.equal(H.summaries().at(-1), 'Opened an administrator terminal on FOH');
  // Anything but a plain true is not a claim to them.
  const Other = load();
  const Loose = makeSocket({
    answer: (Request, Reply) =>
      Reply(null, { Ok: true, Shell: { ID: 'zsh', Label: 'zsh', Elevated: 'no' } }),
  });
  Other.Manager.SetAvailability(Loose, OFFER);
  const [, Plain] = await Other.Manager.Open(
    'client-1',
    { Cols: 80, Rows: 24 },
    'desktop:1',
    makeSink()
  );
  assert.deepEqual(Plain.Shell, { ID: 'zsh', Label: 'zsh' });
  assert.equal(Other.summaries().at(-1), 'Opened a terminal on FOH');
});

test('output that arrives with the answer still finds its session', async () => {
  const H = load();
  const Socket = makeSocket({
    answer: (Request, Reply) => {
      // The shell's first output, sent before the acknowledgement is handled.
      H.Manager.HandleOutput(Socket, Request.SessionID, 'prompt$ ');
      Reply(null, { Ok: true, Shell: { ID: 'zsh', Label: 'zsh' } });
    },
  });
  H.Manager.SetAvailability(Socket, OFFER);
  const Sink = makeSink();
  const [, Session] = await H.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', Sink);
  assert.deepEqual(Sink.output, [[Session.SessionID, 'prompt$ ']]);
});

test('a client that refuses leaves nothing behind, and is told to close anyway', async () => {
  const H = load();
  const Socket = makeSocket({
    answer: (Request, Reply) =>
      Reply(null, { Ok: false, Error: 'The shell could not be started.' }),
  });
  H.Manager.SetAvailability(Socket, OFFER);
  const Sink = makeSink();
  const [Err, Session] = await H.Manager.Open(
    'client-1',
    { Cols: 80, Rows: 24 },
    'desktop:1',
    Sink
  );
  assert.equal(Err, 'The shell could not be started.');
  assert.equal(Session, null);
  assert.equal(H.Manager._sessionCount(), 0);
  // A client that answered late, or badly, may have started the shell.
  assert.deepEqual(Socket.sent, [['TerminalClose', Socket.opens[0].Request.SessionID]]);
  assert.deepEqual(H.state.audit, [], 'nothing opened, nothing recorded');
  assert.deepEqual(Sink.exits, []);
});

test('a client that does not answer, or answers nonsense, is a failed open', async () => {
  const Silent = load();
  const Slow = makeSocket({
    answer: (Request, Reply) => Reply(new Error('operation has timed out')),
  });
  Silent.Manager.SetAvailability(Slow, OFFER);
  assert.equal(
    (await Silent.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink()))[0],
    'The client did not answer in time.'
  );

  const Odd = load();
  Odd.Manager.SetAvailability(
    makeSocket({ answer: (Request, Reply) => Reply(null, 'yes') }),
    OFFER
  );
  assert.equal(
    (await Odd.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink()))[0],
    'The client gave no usable answer.'
  );
  assert.equal(Odd.Manager._sessionCount(), 0);
});

test('a second request while the first is still opening is refused', async () => {
  const H = load();
  const Socket = makeSocket({ answer: null }); // never answers by itself
  H.Manager.SetAvailability(Socket, OFFER);
  const First = H.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink());
  await settle();
  const [Err] = await H.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:2', makeSink());
  assert.equal(Err, 'A terminal is already being opened on this client.');
  Socket.opens[0].Reply(null, { Ok: true, Shell: { ID: 'zsh', Label: 'zsh' } });
  assert.equal((await First)[0], null);
});

test('a client that drops while a session is opening does not leave it half open', async () => {
  const H = load();
  const Socket = makeSocket({ answer: null });
  H.Manager.SetAvailability(Socket, OFFER);
  const Sink = makeSink();
  const Pending = H.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', Sink);
  await settle();
  Socket.connected = false;
  H.Manager.HandleDisconnect(Socket);
  Socket.opens[0].Reply(null, { Ok: true, Shell: { ID: 'zsh', Label: 'zsh' } });
  assert.equal((await Pending)[0], 'The session ended before it could be used.');
  assert.equal(H.Manager._sessionCount(), 0);
  assert.equal(H.lastView(), null, 'and the client no longer offers one');
});

test('one session per client: opening another ends the first', async () => {
  const H = await opened();
  const Second = makeSink();
  const [Err, Session] = await H.Manager.Open(
    'client-1',
    { Cols: 80, Rows: 24 },
    'desktop:2',
    Second
  );
  assert.equal(Err, null);
  assert.notEqual(Session.SessionID, H.Session.SessionID);
  assert.deepEqual(H.Sink.exits, [
    { SessionID: H.Session.SessionID, ExitCode: null, Signal: null, Reason: 'replaced' },
  ]);
  assert.ok(
    H.Socket.sent.some(([Event, ID]) => Event === 'TerminalClose' && ID === H.Session.SessionID)
  );
  assert.equal(H.Manager._sessionCount(), 1);
});

// --- While it is open --------------------------------------------------------------

test('output reaches the window that opened the session, and nobody else', async () => {
  const H = await opened();
  H.Manager.HandleOutput(H.Socket, H.Session.SessionID, 'hello');
  // Another connection (even the same client's next one) cannot speak for it.
  H.Manager.HandleOutput(makeSocket(), H.Session.SessionID, 'forged');
  H.Manager.HandleOutput(H.Socket, 'tunknown', 'stray');
  assert.deepEqual(H.Sink.output, [[H.Session.SessionID, 'hello']]);
});

test('what is typed goes to the client, from the window that opened it only', async () => {
  const H = await opened();
  H.Socket.sent.length = 0;
  H.Manager.Input(H.Session.SessionID, 'ls\r', 'desktop:1');
  H.Manager.Input(H.Session.SessionID, 'rm -rf /\r', 'desktop:2');
  H.Manager.Input('tunknown', 'x', 'desktop:1');
  H.Manager.Input(H.Session.SessionID, '', 'desktop:1');
  H.Manager.Input(H.Session.SessionID, { toString: () => 'x' }, 'desktop:1');
  assert.deepEqual(H.Socket.sent, [['TerminalInput', H.Session.SessionID, 'ls\r']]);
});

test('a large paste goes over in pieces the client accepts, in order', async () => {
  const H = await opened();
  H.Socket.sent.length = 0;
  const Paste = 'a'.repeat(64 * 1024) + 'b'.repeat(64 * 1024) + 'c'.repeat(10);
  H.Manager.Input(H.Session.SessionID, Paste, 'desktop:1');
  assert.deepEqual(
    H.Socket.sent.map(([Event, , Data]) => [Event, Data.length, Data[0]]),
    [
      ['TerminalInput', 65536, 'a'],
      ['TerminalInput', 65536, 'b'],
      ['TerminalInput', 10, 'c'],
    ]
  );
  assert.equal(H.Socket.sent.map(([, , Data]) => Data).join(''), Paste);
});

test('resizes and acknowledgements are passed on once they make sense', async () => {
  const H = await opened();
  H.Socket.sent.length = 0;
  H.Manager.Resize(H.Session.SessionID, 132, 43, 'desktop:1');
  H.Manager.Resize(H.Session.SessionID, 9999, -4, 'desktop:1');
  H.Manager.Resize(H.Session.SessionID, 132, 43, 'desktop:2');
  H.Manager.Ack(H.Session.SessionID, 4096.7, 'desktop:1');
  for (const Bad of [0, -5, NaN, 'lots', null])
    H.Manager.Ack(H.Session.SessionID, Bad, 'desktop:1');
  H.Manager.Ack(H.Session.SessionID, 100, 'desktop:2');
  assert.deepEqual(H.Socket.sent, [
    ['TerminalResize', H.Session.SessionID, 132, 43],
    ['TerminalResize', H.Session.SessionID, 500, 1],
    ['TerminalAck', H.Session.SessionID, 4096],
  ]);
});

// --- How it ends -------------------------------------------------------------------

test('the operator closing it tells the client, the window, and the audit log', async () => {
  const H = await opened();
  H.Socket.sent.length = 0;
  H.state.audit.length = 0;
  H.Manager.Close(H.Session.SessionID, 'desktop:2'); // somebody else's window
  assert.equal(H.Manager._sessionCount(), 1);

  H.Manager.Close(H.Session.SessionID, 'desktop:1');
  await settle();
  assert.deepEqual(H.Socket.sent, [['TerminalClose', H.Session.SessionID]]);
  assert.deepEqual(H.Sink.exits, [
    { SessionID: H.Session.SessionID, ExitCode: null, Signal: null, Reason: 'closed' },
  ]);
  assert.equal(H.lastView().Active, false);
  assert.deepEqual(H.summaries(), ['Terminal session on FOH ended']);
  assert.match(H.state.audit[0].Details[0], /^Duration: \d+s$/);
  assert.equal(H.state.audit[0].Details[1], 'Session closed.');

  // Closing twice is harmless.
  H.Manager.Close(H.Session.SessionID, 'desktop:1');
  await settle();
  assert.equal(H.Sink.exits.length, 1);
  assert.equal(H.state.audit.length, 1);
});

test('the shell exiting is reported with its code, and the client is not told what it told us', async () => {
  const H = await opened();
  H.Socket.sent.length = 0;
  H.state.audit.length = 0;
  // Not from the connection the session is on: ignored.
  H.Manager.HandleExit(makeSocket(), H.Session.SessionID, { ExitCode: 0, Signal: null });
  assert.equal(H.Manager._sessionCount(), 1);

  H.Manager.HandleExit(H.Socket, H.Session.SessionID, { ExitCode: 3, Signal: null, Reason: null });
  await settle();
  assert.deepEqual(H.Sink.exits, [
    { SessionID: H.Session.SessionID, ExitCode: 3, Signal: null, Reason: null },
  ]);
  assert.deepEqual(H.Socket.sent, []);
  assert.equal(H.state.audit[0].Details[1], 'The shell exited with code 3.');
  assert.equal(H.Manager._sessionCount(), 0);
});

test('the end is attributed to whoever opened the session, though it arrives from the client', async () => {
  const H = load();
  const Socket = makeSocket();
  H.Manager.SetAvailability(Socket, OFFER);
  const [, Session] = await H.Source.RunWithAuditSource('desktop', () =>
    H.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink())
  );
  H.Manager.HandleExit(Socket, Session.SessionID, { ExitCode: 0, Signal: null });
  await settle();
  assert.deepEqual(
    H.state.audit.map((Entry) => Entry.Source),
    ['desktop', 'desktop']
  );
});

test("a session ends with its client's connection", async () => {
  const H = await opened();
  H.Socket.sent.length = 0;
  // Some other connection closing changes nothing.
  H.Manager.HandleDisconnect(makeSocket());
  assert.equal(H.Manager._sessionCount(), 1);

  H.Socket.connected = false;
  H.Manager.HandleDisconnect(H.Socket);
  assert.deepEqual(H.Sink.exits, [
    {
      SessionID: H.Session.SessionID,
      ExitCode: null,
      Signal: null,
      Reason: 'client-disconnected',
    },
  ]);
  assert.deepEqual(H.Socket.sent, [], 'there is nobody left to tell');
  assert.equal(H.lastView(), null, 'the offer went with the connection');
  // Typing into what is left goes nowhere.
  H.Manager.Input(H.Session.SessionID, 'x', 'desktop:1');
  assert.deepEqual(H.Socket.sent, []);
});

test("an old connection closing does not take the client's new offer with it", async () => {
  const H = load();
  const Old = makeSocket();
  const New = makeSocket();
  H.Manager.SetAvailability(Old, OFFER);
  H.Manager.SetAvailability(New, OFFER);
  H.Manager.HandleDisconnect(Old);
  assert.equal(H.lastView().Available, true);
  const [Err] = await H.Manager.Open('client-1', { Cols: 80, Rows: 24 }, 'desktop:1', makeSink());
  assert.equal(Err, null);
  assert.equal(New.opens.length, 1);
  assert.equal(Old.opens.length, 0);
});

test('a client that withdraws its offer ends the session it had', async () => {
  const H = await opened();
  H.Manager.SetAvailability(H.Socket, { Available: false, Reason: 'disabled', Shells: [] });
  assert.equal(H.Sink.exits[0].Reason, 'disabled');
  assert.deepEqual(H.lastView(), {
    Available: false,
    Reason: 'client-disabled',
    Shells: [],
    Active: false,
  });
});

test('switching the feature off in Settings ends every open session', async () => {
  const H = await opened();
  // Changed, but still on: nothing happens.
  H.broadcast.emit('TerminalSettingChanged');
  await settle();
  assert.equal(H.Manager._sessionCount(), 1);

  H.state.enabled = false;
  H.broadcast.emit('TerminalSettingChanged');
  await settle();
  assert.equal(H.Sink.exits[0].Reason, 'feature-disabled');
  assert.ok(H.Socket.sent.some(([Event]) => Event === 'TerminalClose'));
  assert.equal(H.Manager._sessionCount(), 0);
});

test('a window that closes or reloads takes its sessions with it', async () => {
  const H = await opened();
  H.Manager.CloseOwnedBy('desktop:2');
  assert.equal(H.Manager._sessionCount(), 1);
  H.Manager.CloseOwnedBy('desktop:1');
  assert.equal(H.Sink.exits[0].Reason, 'window-closed');
  assert.ok(H.Socket.sent.some(([Event]) => Event === 'TerminalClose'));
});

test('output with nowhere to go ends the session rather than piling up', async () => {
  const H = await opened();
  H.Sink.Output = () => {
    throw new Error('Sender destroyed');
  };
  H.Sink.Exit = () => {
    throw new Error('Sender destroyed');
  };
  H.Manager.HandleOutput(H.Socket, H.Session.SessionID, 'x');
  assert.equal(H.Manager._sessionCount(), 0);
  assert.ok(H.Socket.sent.some(([Event]) => Event === 'TerminalClose'));
});

test('shutting the server down ends every session, and waits for the audit log', async () => {
  const H = await opened();
  H.state.audit.length = 0;
  await H.Manager.CloseAll();
  assert.equal(H.Sink.exits[0].Reason, 'server-closed');
  assert.deepEqual(H.summaries(), ['Terminal session on FOH ended']);
  assert.equal(H.state.audit[0].Details[1], 'ShowTrak Server was closed.');
  assert.equal(H.Manager._sessionCount(), 0);
});

test('neither what was typed nor what came back reaches the audit log', async () => {
  const H = await opened();
  H.Manager.Input(H.Session.SessionID, 'export TOKEN=hunter2\r', 'desktop:1');
  H.Manager.HandleOutput(H.Socket, H.Session.SessionID, 'hunter2');
  H.Manager.Close(H.Session.SessionID, 'desktop:1');
  await settle();
  assert.equal(H.state.audit.length, 2);
  assert.doesNotMatch(JSON.stringify(H.state.audit), /hunter2|TOKEN/);
});
