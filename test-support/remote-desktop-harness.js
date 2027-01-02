// Loads Modules/RemoteDesktopManager against stand-ins: a fake client socket, a fake
// window, and a fake stream connection in place of the endpoint (which has tests of
// its own against a real server, remote-desktop-endpoint.test.js).
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const settle = async () => {
  for (let Index = 0; Index < 4; Index++) await new Promise((Done) => setImmediate(Done));
};

const OFFER = {
  Available: true,
  Reason: null,
  Control: true,
  ControlReason: null,
  SecureDesktop: 'available',
};
const CONFIG = {
  type: 'config',
  codec: 'avc1.42E01F',
  width: 1280,
  height: 720,
  screenWidth: 1280,
  screenHeight: 720,
  encoder: null,
  hardware: null,
};

/** A binary stream message carrying `Size` bytes of picture. */
function frame(Seq, { Key = Seq === 1, Time = Seq * 33_000, Size = 100, Kind = 1 } = {}) {
  const Message = Buffer.alloc(16 + Size, 7);
  Message[0] = Kind;
  Message[1] = Key ? 1 : 0;
  Message.writeUInt32BE(Seq, 4);
  Message.writeBigUInt64BE(BigInt(Time), 8);
  return Message;
}

/** The server's end of a stream connection, as `ws` has it. */
class FakeConnection extends EventEmitter {
  OPEN = 1;
  CLOSED = 3;
  readyState = 1;
  bufferedAmount = 0;
  paused = false;
  pings = 0;
  closed = null;
  terminated = false;
  sent = [];

  send(Text) {
    this.sent.push(JSON.parse(Text));
  }
  ping() {
    this.pings += 1;
  }
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
  }
  close(Code) {
    this.closed = Code;
    this.readyState = 2;
  }
  terminate() {
    this.terminated = true;
    this.readyState = 3;
    this.emit('close');
  }
  /** What the client sends. */
  say(Message) {
    this.emit('message', Buffer.from(JSON.stringify(Message)), false);
  }
  show(Seq, Options) {
    this.emit('message', frame(Seq, Options), true);
  }
  /** What was sent to the client of one type. */
  of(Type) {
    return this.sent.filter((Message) => Message.type === Type);
  }
}

const silentLogger = (Lines) => ({
  CreateLogger: () => {
    const Say = (...Args) => Lines.push(Args.map(String).join(' '));
    return { log: Say, info: Say, warn: Say, error: Say, debug: Say, success: Say };
  },
});

function load({ enabled = true, clients } = {}) {
  const state = {
    enabled,
    clients:
      clients ||
      new Map([
        [
          'client-1',
          {
            UUID: 'client-1',
            Online: true,
            Nickname: 'FOH',
            DisplayList: [
              { ScreenNumber: 1, SessionID: '1:0' },
              { ScreenNumber: 2, SessionID: '1:1', Primary: true },
              { ScreenNumber: 3, SessionID: '1:2', Missing: true },
            ],
          },
        ],
      ]),
    views: [],
    audit: [],
    logged: [],
  };
  const broadcast = new EventEmitter();
  const Source = require(dist('AuditLog', 'source.js'));
  const Logger = silentLogger(state.logged);
  const { Manager } = loadWithMocks(dist('RemoteDesktopManager', 'index.js'), {
    '../Logger': Logger,
    '../Broadcast': { Manager: broadcast },
    '../SettingsManager': {
      Manager: {
        GetValue: async (Key) => (Key === 'SYSTEM_ALLOW_REMOTE_DESKTOP' ? state.enabled : null),
      },
    },
    '../ClientManager': {
      Manager: {
        Get: async (UUID) => [null, state.clients.get(UUID) || null],
        SetRemoteDesktop: async (UUID, View, Remember) => {
          state.views.push([UUID, View, Remember]);
        },
      },
    },
    '../AuditLog/edits': {
      RecordAction: (Entry) => state.audit.push({ ...Entry, Source: Source.CurrentAuditSource() }),
    },
    '../AuditLog/status': { ClientDisplayName: (Client) => Client.Nickname || Client.UUID },
    '../Shared/audit-names': {
      // `state.recording`: a promise a test holds the audit log up with.
      AuditStep: async (Fn) => {
        await state.recording;
        return Fn();
      },
    },
  });

  // Both are loaded on first use, after the stand-ins above have been taken away
  // again: put them where that will look.
  const loadedEarly = ['stream.js', 'endpoint.js', 'session-report.js'].filter(
    (File) => require.cache[dist('RemoteDesktopManager', File)]
  );
  const Held = Object.keys(require.cache)
    .filter((File) => File.startsWith(dist('RemoteDesktopManager') + path.sep))
    .map((File) => [File, require.cache[File]]);
  loadWithMocks(dist('RemoteDesktopManager', 'stream.js'), { '../Logger': Logger });
  for (const [File, Module] of Held) require.cache[File] = Module;
  const endpoint = { Claim: null, Attach: null };
  const EndpointPath = dist('RemoteDesktopManager', 'endpoint.js');
  require.cache[EndpointPath] = {
    id: EndpointPath,
    filename: EndpointPath,
    loaded: true,
    exports: {
      CreateStreamEndpoint(Options) {
        Object.assign(endpoint, Options);
        return { Handle() {} };
      },
    },
  };

  /** A client's picture source connects with a token. Null when it is refused. */
  const connect = (Token) => {
    if (!endpoint.Claim) Manager.HandleUpgrade({}, {}, Buffer.alloc(0));
    const SessionID = endpoint.Claim(Token);
    if (!SessionID) return null;
    const Connection = new FakeConnection();
    endpoint.Attach(SessionID, Connection);
    return Connection;
  };
  const lastView = (UUID = 'client-1') =>
    state.views.filter((Entry) => Entry[0] === UUID).at(-1)?.[1];
  const summaries = () => state.audit.map((Entry) => Entry.Summary.map((Part) => Part.T).join(''));
  return { Manager, state, broadcast, connect, endpoint, lastView, summaries, Source, loadedEarly };
}

let SocketCount = 0;
/** A client's main connection. `answer` and `still` decide what it replies. */
function makeSocket({ uuid = 'client-1', proven = true, answer, still } = {}) {
  const Socket = {
    id: `sock-${++SocketCount}`,
    UUID: uuid,
    connected: true,
    Encrypted: proven,
    Proven: proven,
    Blocked: false,
    sent: [],
    opens: [],
    stills: [],
    answer: answer === undefined ? (Request, Reply) => Reply(null, { Ok: true }) : answer,
    still:
      still ||
      ((Request, Reply) =>
        Reply(null, {
          Ok: true,
          Hash: 'h1',
          Image: Buffer.from([0xff, 0xd8, 0xff]),
          Width: 320,
          Height: 180,
        })),
    emit: (Event, ...Args) => Socket.sent.push([Event, ...Args]),
    timeout: (Ms) => ({
      emit(Event, Request, Reply) {
        if (Event === 'RemoteDesktopStill') {
          Socket.stills.push(Request);
          Socket.still(Request, Reply);
          return;
        }
        Socket.opens.push({ Ms, Event, Request, Reply });
        if (Socket.answer) Socket.answer(Request, Reply);
      },
    }),
  };
  return Socket;
}

function makeSink() {
  const Sink = {
    frames: [],
    events: [],
    exits: [],
    gone: false,
    Frame(Frame) {
      if (Sink.gone) throw new Error('Sender destroyed');
      Sink.frames.push(Frame);
    },
    Event: (Event) => Sink.events.push(Event),
    Exit: (Exit) => Sink.exits.push(Exit),
    of: (Type) => Sink.events.filter((Event) => Event.Type === Type),
  };
  return Sink;
}

/** A client that offered its screen, a session on it, and its picture running. */
async function opened(t, Options = {}) {
  const H = load(Options);
  t.after(() => H.Manager.CloseAll());
  const Socket = makeSocket(Options.socket);
  H.Manager.SetAvailability(Socket, Options.offer || OFFER);
  const Sink = makeSink();
  const [Err, Session] = await H.Manager.Open(
    'client-1',
    { ScreenNumber: null, Quality: null, ...Options.open },
    'desktop:1',
    Sink
  );
  assert.equal(Err, null);
  const Connection = H.connect(Socket.opens[0].Request.Token);
  assert.ok(Connection, 'its token was taken');
  await settle();
  Connection.say(CONFIG);
  Connection.show(1);
  return { ...H, Socket, Sink, Session, Connection, ID: Session.SessionID };
}

module.exports = {
  CONFIG,
  FakeConnection,
  OFFER,
  frame,
  load,
  makeSink,
  makeSocket,
  opened,
  settle,
  silentLogger,
};
