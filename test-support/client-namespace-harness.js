// Shared setup for the client namespace tests (dist/Modules/Server/client-namespace.js),
// used by client-namespace-encryption.test.js and client-namespace-connections.test.js.
//
// The policy module is the real one (only its settings and certificate are
// stubbed), so those tests cover the rules as the server actually combines them.
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { inspect } = require('node:util');

const { loadWithMocks } = require('./load-with-mocks');

const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const OFFER = { Certificate: 'PEM', Required: false };

// A logger that keeps what is written to it, a line each, with everything inside an
// object or an error spelt out: a test that looks for what must not be logged has to
// find it there too.
function recordingLogger(lines) {
  const spelt = (Part) => (typeof Part === 'string' ? Part : inspect(Part, { depth: 8 }));
  const said = (...Parts) => void lines.push(Parts.map(spelt).join(' '));
  return {
    CreateLogger: () => ({
      log: said,
      info: said,
      warn: said,
      error: said,
      debug: said,
      success: said,
    }),
  };
}

function makeSocket({
  uuid = 'client-1',
  adopted = true,
  encrypted = false,
  key,
  issued,
  address = '10.0.0.5',
} = {}) {
  const emitted = [];
  return {
    id: `sock-${Math.random().toString(36).slice(2, 8)}`,
    handshake: {
      query: { UUID: uuid, Adopted: adopted ? 'true' : 'false' },
      address,
      headers: {},
      auth: key === undefined ? {} : { ClientKey: key },
      ...(issued === undefined ? {} : { issued }),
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

// The keys on record are `store`; which first keys are waited for is really kept.
function secureTransportStub({ state, store, calls }) {
  // The real one, made anew for each test: it remembers who is waited for.
  const NewKeys = loadWithMocks(dist('SecureTransport', 'new-client-keys.js'), {});
  const SecureTransport = {
    Manager: {
      GetCertificate: () => 'PEM',
      CheckClientKey: (uuid, key) => {
        if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return 'none';
        if (state.keysUnreadable || !store.has(uuid)) return 'new';
        return store.get(uuid) === key ? 'match' : 'mismatch';
      },
      ForgetClientKey: (uuid) => {
        NewKeys.NewClientKeys.Expect(uuid);
        return store.delete(uuid);
      },
      TrustClientKey: (uuid, key) => {
        calls.trusted.push([uuid, key]);
        if (state.keysUnreadable) return false;
        store.set(uuid, key);
        return true;
      },
    },
  };
  return { NewKeys, SecureTransport };
}

// `state.keysUnreadable`, set by a test: the file of client keys cannot be read,
// as SecureTransport then answers (any key looks like a first one, and none can
// be put on record).
async function setup({
  mode = 'Preferred',
  known = ['client-1'],
  keys = {},
  terminal,
  remoteDesktop,
  fileTransfer,
  elevation,
  executions,
  clients = { IsOutdated: () => false },
  loaded = Promise.resolve(),
} = {}) {
  const state = { mode, lookupFails: false, token: 'server-token-1', keysUnreadable: false };
  const calls = {
    transport: [],
    online: [],
    disconnected: [],
    trusted: [],
    pending: [],
    keyChange: [],
    newKey: [],
    integrated: [],
    logged: [],
  };
  const store = new Map(Object.entries(keys));
  const broadcast = new EventEmitter();
  const sockets = new Map();

  const { NewKeys, SecureTransport } = secureTransportStub({ state, store, calls });

  const { SetupClientNamespace } = loadWithMocks(
    dist('Server', 'client-namespace.js'),
    {
      '../Logger': recordingLogger(calls.logged),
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
      '../RemoteDesktopManager': {
        Manager: remoteDesktop || {
          SetAvailability: () => {},
          HandleExit: () => {},
          HandleDisconnect: () => {},
        },
      },
      '../FileTransferManager': {
        Manager: fileTransfer || { SetAvailability: () => {}, HandleDisconnect: () => {} },
      },
      '../ElevationManager': {
        Manager: elevation || { SetAvailability: () => {}, HandleDisconnect: () => {} },
      },
      '../SecureTransport': SecureTransport,
      '../SecureTransport/new-client-keys': NewKeys,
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
          WhenLoaded: () => loaded,
          Exists: async (uuid) => (state.lookupFails ? null : known.includes(uuid)),
          Get: async (uuid) => [null, known.includes(uuid) ? { UUID: uuid } : null],
          Heartbeat: async () => [null, 'ok'],
          RestoreOnline: async (uuid) => void calls.online.push(uuid),
          SetTransport: async (uuid, transport) => {
            calls.transport.push([uuid, transport]);
            return [null, true];
          },
          SetIntegratedActions: async (...said) => [calls.integrated.push(['actions', ...said])],
          SetIntegratedState: async (...said) => [calls.integrated.push(['state', ...said])],
          NoteHeartbeatSource: () => {},
          ForgetHeartbeatSource: () => {},
          Disconnected: async (...said) => void calls.disconnected.push(said),
          NoteNewEncryptionKey: async (...said) => [null, !!calls.newKey.push(said)],
          SetEncryptionKeyChange: async (...said) => [null, !!calls.keyChange.push(said)],
          ...clients,
        },
      },
      '../IdentifyManager': { Manager: { HandleDisconnect: async () => {} } },
      '../ScriptManager': { Manager: { GetScriptsForClients: async () => [] } },
      '../ScriptExecutionManager': { Manager: executions || {} },
      '../ServerIdentity': { Manager: { GetIdentityToken: () => state.token } },
    },
    { alsoEvict: [dist('SecureTransport', 'policy.js')] }
  );

  let connectionHandler;
  let admit;
  const rooms = new Map();
  const io = {
    use: (middleware) => (admit = middleware),
    on: (_event, handler) => (connectionHandler = handler),
    sockets: { sockets, adapter: { rooms } },
  };
  SetupClientNamespace(io);
  // The namespace reads the setting once at start-up (and again when it changes).
  await settle();

  const connect = async (options) => {
    const socket = makeSocket(options);
    await new Promise((resolve) => admit(socket, resolve));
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
  const accept = async (socket) => {
    await connectionHandler(socket);
    await settle();
  };
  return {
    connect,
    accept,
    capabilities,
    changeMode,
    calls,
    store,
    broadcast,
    sockets,
    state,
    rooms,
    SecureTransport,
  };
}

module.exports = { KEY_A, KEY_B, OFFER, makeSocket, settle, setup };
