// Shared setup for the tests of dist/Modules/Server, split out of the original
// test/server.test.js: the module loader (with client encryption and the Live
// Terminal relay stood in for), the logger stub and the fake Socket.IO socket.
//
// Used by server.test.js, server-webui-*.test.js, server-client-*.test.js and
// server-manager.test.js (and, through webui-namespace-harness.js, by every
// Web UI namespace test).
const path = require('node:path');

const { loadWithMocks: baseLoadWithMocks } = require('./load-with-mocks');

// Client encryption (Modules/SecureTransport) is switched off for these files'
// tests unless one supplies its own mocks: nothing is offered, every connection
// is plain and admitted, and the HTTP server is not given a TLS listener. That
// is exactly how the server behaved before encryption existed, which is what
// the tests here pin. The encryption rules themselves are covered in
// client-namespace-encryption.test.js and the secure-transport-*.test.js files.
const ENCRYPTION_OFF = {
  '../SecureTransport': {
    Manager: {
      CheckClientKey: () => 'none',
      TrustClientKey: () => false,
      GetIdentity: () => ({ Certificate: '', PrivateKey: '' }),
    },
  },
  '../SecureTransport/listener': {
    AttachSecureListener: () => {},
    IsEncryptedSocket: () => false,
  },
  '../SecureTransport/policy': {
    GetClientEncryptionMode: async () => 'off',
    BuildSecureOffer: () => null,
    JudgeClientTransport: () => ({ Admit: true, TrustKey: false, KeyChanged: false }),
  },
};

// The Live Terminal relay (Modules/TerminalManager) is likewise stood in for:
// its own rules are covered in terminal-manager.test.js, and how the client
// namespace feeds it in client-namespace-terminal.test.js.
const NO_TERMINAL = {
  '../TerminalManager': {
    Manager: {
      SetAvailability: () => {},
      HandleOutput: () => {},
      HandleExit: () => {},
      HandleDisconnect: () => {},
    },
  },
  // And Remote Desktop's, the same way (remote-desktop-manager.test.js).
  '../RemoteDesktopManager': {
    Manager: {
      SetAvailability: () => {},
      HandleExit: () => {},
      HandleDisconnect: () => {},
      HandleUpgrade: () => {},
    },
  },
};

function loadWithMocks(modulePath, mocks, options) {
  // The transport a connection came in on is recorded on the client; a mocked
  // ClientManager that predates that gets a no-op.
  const Clients = mocks['../ClientManager'] && mocks['../ClientManager'].Manager;
  if (Clients && typeof Clients.SetTransport !== 'function') {
    Clients.SetTransport = async () => [null, true];
  }
  // Likewise what a connection says about the client's files.
  if (Clients && typeof Clients.SetFiles !== 'function')
    Clients.SetFiles = async () => [null, true];
  return baseLoadWithMocks(modulePath, { ...ENCRYPTION_OFF, ...NO_TERMINAL, ...mocks }, options);
}

// Let a dispatched ExecuteScript emit settle. The dispatch handler resolves the
// target's show variables (async) before emitting, so the emit is one turn of the
// event loop behind the handler call.
function flushDispatch() {
  return new Promise((resolve) => setImmediate(resolve));
}

function serverPath(name) {
  return path.join(__dirname, '..', 'dist', 'Modules', 'Server', name);
}

const loggerStub = {
  CreateLogger: () => ({
    log: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    success: () => {},
    database: () => {},
    databaseError: () => {},
  }),
};

// Minimal fake socket that records emitted events and exposes a trigger() to
// invoke registered handlers, mimicking the Socket.IO socket surface.
//
// IMPORTANT: inbound handlers are stored on `this` (`this._handlers`), NOT in a
// closure. Real Socket.IO's `socket.on` delegates to an EventEmitter that reads
// `this._events`, so calling `on` with `this` detached (e.g. `const register =
// socket.on; register(...)`) throws `Cannot read properties of undefined`. If
// the mock stored handlers in a closure it would silently accept such unbound
// calls and hide that whole class of regression (it did; see the `.bind(socket)`
// fix in client-namespace.ts). Keying off `this` reproduces the real crash so
// any unbound extraction fails the suite here instead of only in production.
// The test pinning that ("makeSocket.on requires its `this` binding") is the
// first one in server-client-namespace.test.js.
function makeSocket(handshake) {
  const emitted = [];
  return {
    id: 'sock-1',
    handshake,
    joined: [],
    emitted,
    disconnected: null,
    _handlers: {},
    join(room) {
      this.joined.push(room);
    },
    leave(room) {
      this.joined = this.joined.filter((Joined) => Joined !== room);
    },
    emit(event, ...args) {
      emitted.push({ event, args });
    },
    disconnect(flag) {
      this.disconnected = flag;
    },
    on(event, handler) {
      // Throws if `this` is undefined/global, matching Socket.IO's `this._events`.
      this._handlers[event] = handler;
    },
    async trigger(event, ...args) {
      if (this._handlers[event]) return this._handlers[event](...args);
    },
    hasHandler(event) {
      return typeof this._handlers[event] === 'function';
    },
  };
}

module.exports = {
  loadWithMocks,
  flushDispatch,
  serverPath,
  loggerStub,
  makeSocket,
};
