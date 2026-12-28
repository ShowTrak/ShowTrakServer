// Loads Modules/TerminalManager (server half) against stand-ins, with fake client
// sockets and a fake window for its sessions.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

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
/**
 * A client's socket. `answer` decides how it replies to TerminalOpen. `proven`:
 * the server judged it to be the client (encrypted, with the key on record for
 * it), which an encrypted connection is unless a test says otherwise.
 */
function makeSocket({ uuid = 'client-1', encrypted = true, proven = encrypted, answer } = {}) {
  const Socket = {
    id: `sock-${++SocketCount}`,
    UUID: uuid,
    connected: true,
    Encrypted: encrypted,
    Proven: proven,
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

module.exports = { SHELLS, OFFER, load, makeSink, makeSocket, opened, settle };
