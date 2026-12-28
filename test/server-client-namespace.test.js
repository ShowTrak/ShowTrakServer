// The client namespace (dist/Modules/Server/client-namespace.js) that ShowTrak
// Clients connect to: admission, and how it wires each socket's events. Split
// out of server.test.js; the loader and fake socket are in
// test-support/server-module-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  loadWithMocks,
  serverPath,
  loggerStub,
  makeSocket,
} = require('../test-support/server-module-harness');

test('makeSocket.on requires its `this` binding (models Socket.IO)', () => {
  // Guards the whole test file: if `on` ever accepts a detached call, an unbound
  // `socket.on` extraction in server code (the bug the `.bind(socket)` fix in
  // client-namespace.ts addresses) would slip past every wiring test below.
  const socket = makeSocket({ query: {}, address: '127.0.0.1', headers: {} });
  socket.on('Bound', () => {});
  assert.equal(socket.hasHandler('Bound'), true);

  const detached = socket.on;
  assert.throws(() => detached('Unbound', () => {}));
  assert.equal(socket.hasHandler('Unbound'), false);
});

test('Server client namespace rejects sockets without a UUID', async () => {
  const { SetupClientNamespace } = loadWithMocks(serverPath('client-namespace.js'), {
    '../VariableManager': {
      Manager: {
        GetPayload: async () => ({ Environment: {}, Exported: [] }),
        GetEnvironment: async () => ({}),
      },
    },
    '../Logger': loggerStub,
    '../AdoptionManager': { Manager: {} },
    '../ClientManager': { Manager: {} },
    '../ScriptManager': { Manager: {} },
    '../ScriptExecutionManager': { Manager: {} },
    '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-token-1' } },
  });

  let connectionHandler;
  SetupClientNamespace({ use: () => {}, on: (_e, h) => (connectionHandler = h) });

  const socket = makeSocket({ query: {}, address: '127.0.0.1', headers: {} });
  await connectionHandler(socket);
  assert.equal(socket.disconnected, true);
});

test('a repeated identity-mismatch rejection is held back, and dropped if the socket leaves', async (t) => {
  // Older clients reconnect straight back after `Unadopt`; the server must not
  // answer that loop at full speed. The first answer stays immediate.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { SetupClientNamespace } = loadWithMocks(serverPath('client-namespace.js'), {
    '../VariableManager': { Manager: {} },
    '../Logger': loggerStub,
    '../AdoptionManager': { Manager: {} },
    '../ClientManager': { Manager: { Exists: async () => true } },
    '../ScriptManager': { Manager: {} },
    '../ScriptExecutionManager': { Manager: {} },
    '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-token-1' } },
  });
  let connectionHandler;
  SetupClientNamespace({ use: () => {}, on: (_e, h) => (connectionHandler = h) });

  const Claim = () => {
    const S = makeSocket({
      query: { UUID: 'client-a', Adopted: 'true', ExpectedServerIdentity: 'other-server' },
      address: '127.0.0.1',
      headers: {},
    });
    S.connected = true;
    return S;
  };
  const Unadopts = (S) => S.emitted.filter((E) => E.event === 'Unadopt');

  const First = Claim();
  await connectionHandler(First);
  assert.equal(Unadopts(First).length, 1, 'first rejection is immediate');
  assert.equal(Unadopts(First)[0].args[0].Reason, 'server_identity_mismatch');
  assert.equal(First.hasHandler('Heartbeat'), false, 'a rejected client gets no handlers');

  const Second = Claim();
  await connectionHandler(Second);
  assert.equal(Unadopts(Second).length, 0, 'the repeat is held back');
  t.mock.timers.tick(999);
  assert.equal(Unadopts(Second).length, 0);
  t.mock.timers.tick(1);
  assert.equal(Unadopts(Second).length, 1, 'and sent once the delay passes');

  const Third = Claim();
  await connectionHandler(Third);
  await Third.trigger('disconnect');
  Third.connected = false;
  t.mock.timers.tick(60000);
  assert.equal(Unadopts(Third).length, 0, 'nothing is sent to a socket that has gone');
});

test('Server client namespace wires telemetry handlers and disconnect cleanup', async () => {
  const calls = {
    heartbeat: 0,
    systemInfo: 0,
    usbList: 0,
    usbAdd: 0,
    usbRemove: 0,
    nics: 0,
    timeout: 0,
    removeAdopt: 0,
    complete: 0,
    adopt: 0,
    // Which connection each heartbeat came on (two machines as one client).
    sources: [],
  };

  const { SetupClientNamespace } = loadWithMocks(serverPath('client-namespace.js'), {
    '../VariableManager': {
      Manager: {
        GetPayload: async () => ({ Environment: {}, Exported: [] }),
        GetEnvironment: async () => ({}),
      },
    },
    '../Logger': loggerStub,
    '../AdoptionManager': {
      Manager: {
        AddClientPendingAdoption: async () => (calls.adopt += 1),
        RemoveClientPendingAdoption: () => (calls.removeAdopt += 1),
      },
    },
    '../ClientManager': {
      Manager: {
        Exists: async () => false, // adopted client missing -> triggers Unadopt
        Heartbeat: async () => {
          calls.heartbeat += 1;
          return [null, 'ok'];
        },
        SystemInfo: async () => {
          calls.systemInfo += 1;
          return [null];
        },
        Get: async (uuid) => [null, { UUID: uuid, Online: true, USBDeviceList: [] }],
        SetUSBDeviceList: async () => (calls.usbList += 1),
        USBDeviceAdded: async () => (calls.usbAdd += 1),
        USBDeviceRemoved: async () => (calls.usbRemove += 1),
        SetNetworkInterfaces: async () => (calls.nics += 1),
        NoteHeartbeatSource: (...args) => calls.sources.push(['note', ...args]),
        ForgetHeartbeatSource: (...args) => calls.sources.push(['forget', ...args]),
        Disconnected: async () => (calls.timeout += 1),
      },
    },
    '../ScriptManager': { Manager: { GetScriptsForClients: async () => [{ ID: 's1' }] } },
    '../ScriptExecutionManager': {
      Manager: {
        GetExecution: async () => ({ Client: { UUID: 'client-1' } }),
        Complete: async () => (calls.complete += 1),
      },
    },
    '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-token-1' } },
  });

  let connectionHandler;
  SetupClientNamespace({ use: () => {}, on: (_e, h) => (connectionHandler = h) });

  const socket = makeSocket({
    query: { UUID: 'client-1', Adopted: 'true' },
    address: '::ffff:10.0.0.9',
    headers: {},
  });
  await connectionHandler(socket);

  // Joined a room keyed by UUID and stripped the IPv6 prefix.
  assert.deepEqual(socket.joined, ['client-1']);
  assert.equal(socket.IP, '10.0.0.9');
  // Adopted but not in DB -> server asked it to unadopt.
  assert.ok(socket.emitted.some((e) => e.event === 'Unadopt'));

  await socket.trigger('AdoptionHeartbeat', { Hostname: 'h' });
  await socket.trigger('Heartbeat', { Vitals: {} });
  await socket.trigger('SystemInfo', { Hostname: 'h' });
  await socket.trigger('USBDeviceList', [{}, {}]);
  await socket.trigger('USBDeviceConnected', { ManufacturerName: 'M', ProductName: 'P' });
  await socket.trigger('USBDeviceDisconnected', { ManufacturerName: 'M', ProductName: 'P' });
  await socket.trigger('NetworkInterfaces', [{ name: 'eth0' }]);

  let captured = null;
  await socket.trigger('GetScripts', (scripts) => (captured = scripts));
  assert.deepEqual(captured, [{ ID: 's1' }]);

  await socket.trigger('ScriptExecutionResponse', 'req-1', null, {});
  await socket.trigger('disconnect', 'transport close');

  assert.equal(calls.adopt, 0);
  assert.equal(calls.heartbeat, 1);
  // Each accepted heartbeat is noted against its connection and address, and
  // the connection is forgotten when it closes.
  assert.deepEqual(calls.sources, [
    ['note', 'client-1', socket.id, '10.0.0.9'],
    ['forget', 'client-1', socket.id],
  ]);
  assert.equal(calls.systemInfo, 1);
  assert.equal(calls.usbList, 1);
  assert.equal(calls.usbAdd, 1);
  assert.equal(calls.usbRemove, 1);
  assert.equal(calls.nics, 1);
  assert.equal(calls.complete, 1);
  assert.equal(calls.removeAdopt, 2);
  assert.equal(calls.timeout, 1);
});

test('a stale socket closing leaves a reconnected client alone', async () => {
  // The client reconnected before the server noticed its old socket was dead.
  // When that old socket finally closes, a newer one for the same UUID is still
  // in the room, so it must not be timed out, un-identified or un-adopted.
  const calls = { timeout: 0, removeAdopt: 0, identifyDisconnect: 0 };

  const { SetupClientNamespace } = loadWithMocks(serverPath('client-namespace.js'), {
    '../VariableManager': {
      Manager: {
        GetPayload: async () => ({ Environment: {}, Exported: [] }),
        GetEnvironment: async () => ({}),
      },
    },
    '../Logger': loggerStub,
    '../AdoptionManager': {
      Manager: {
        AddClientPendingAdoption: async () => {},
        RemoveClientPendingAdoption: () => (calls.removeAdopt += 1),
      },
    },
    '../ClientManager': {
      Manager: {
        Exists: async () => true,
        Get: async (uuid) => [null, { UUID: uuid, Online: true, USBDeviceList: [] }],
        SetTransport: async (...args) => (calls.transport || (calls.transport = [])).push(args),
        NoteHeartbeatSource: () => {},
        ForgetHeartbeatSource: () => {},
        Disconnected: async () => (calls.timeout += 1),
      },
    },
    '../IdentifyManager': {
      Manager: { HandleDisconnect: async () => (calls.identifyDisconnect += 1) },
    },
    '../ScriptManager': { Manager: { GetScripts: async () => [] } },
    '../ScriptExecutionManager': { Manager: {} },
    '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-token-1' } },
  });

  const rooms = new Map();
  const live = new Map();
  let connectionHandler;
  SetupClientNamespace({
    use: () => {},
    on: (_e, h) => (connectionHandler = h),
    sockets: { adapter: { rooms }, sockets: live },
  });

  const socket = makeSocket({
    query: { UUID: 'client-1', Adopted: 'true' },
    address: '10.0.0.9',
    headers: {},
  });
  await connectionHandler(socket);
  const removeAdoptBefore = calls.removeAdopt;

  // Socket.IO has already removed the closing socket; its successor remains.
  rooms.set('client-1', new Set(['sock-2']));
  live.set('sock-2', { UUID: 'client-1', Encrypted: true, Blocked: false });
  live.set('sock-3', { UUID: 'someone-else', Encrypted: false, Blocked: false });
  calls.transport = [];
  await socket.trigger('disconnect', 'ping timeout');
  // The connection still here is the one shown from now on (it may not have
  // been the last one let in: two machines connected as one client).
  assert.deepEqual(calls.transport, [['client-1', { Encrypted: true }]]);
  assert.equal(calls.timeout, 0);
  assert.equal(calls.identifyDisconnect, 0);
  assert.equal(calls.removeAdopt, removeAdoptBefore);

  // With the room empty it is a real disconnect again.
  rooms.delete('client-1');
  await socket.trigger('disconnect', 'transport close');
  assert.equal(calls.timeout, 1);
  assert.equal(calls.identifyDisconnect, 1);
});

test('Server client namespace re-adopts stale unadopted handshake without adding pending entry', async () => {
  const calls = {
    adopt: 0,
    removeAdopt: 0,
  };

  const { SetupClientNamespace } = loadWithMocks(serverPath('client-namespace.js'), {
    '../VariableManager': {
      Manager: {
        GetPayload: async () => ({ Environment: {}, Exported: [] }),
        GetEnvironment: async () => ({}),
      },
    },
    '../Logger': loggerStub,
    '../AdoptionManager': {
      Manager: {
        AddClientPendingAdoption: async () => (calls.adopt += 1),
        RemoveClientPendingAdoption: () => (calls.removeAdopt += 1),
      },
    },
    '../ClientManager': {
      Manager: {
        Exists: async () => true,
        Heartbeat: async () => [null, 'ok'],
        SystemInfo: async () => [null],
        SetUSBDeviceList: async () => {},
        USBDeviceAdded: async () => {},
        USBDeviceRemoved: async () => {},
        SetNetworkInterfaces: async () => {},
        SetRunningApplications: async () => {},
        SetIntegratedActions: async () => [null, []],
        SetIntegratedState: async () => [null, true],
        NoteHeartbeatSource: () => {},
        ForgetHeartbeatSource: () => {},
        Disconnected: async () => {},
      },
    },
    '../ScriptManager': { Manager: { GetScripts: async () => [] } },
    '../ScriptExecutionManager': { Manager: { Complete: async () => {} } },
    '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-token-1' } },
  });

  let connectionHandler;
  SetupClientNamespace({ use: () => {}, on: (_e, h) => (connectionHandler = h) });

  const socket = makeSocket({
    query: { UUID: 'client-2', Adopted: 'false' },
    address: '::ffff:10.0.0.10',
    headers: {},
  });
  await connectionHandler(socket);

  await socket.trigger('AdoptionHeartbeat', { Hostname: 'h' });

  assert.equal(calls.adopt, 0);
  assert.equal(calls.removeAdopt, 1);
  assert.ok(socket.emitted.some((e) => e.event === 'Adopt'));
});

test('Server client namespace keeps unadopted clients visible for pending adoption across server identities', async () => {
  const calls = {
    adopt: 0,
    removeAdopt: 0,
  };

  const { SetupClientNamespace } = loadWithMocks(serverPath('client-namespace.js'), {
    '../VariableManager': {
      Manager: {
        GetPayload: async () => ({ Environment: {}, Exported: [] }),
        GetEnvironment: async () => ({}),
      },
    },
    '../Logger': loggerStub,
    '../AdoptionManager': {
      Manager: {
        AddClientPendingAdoption: async () => (calls.adopt += 1),
        RemoveClientPendingAdoption: () => (calls.removeAdopt += 1),
      },
    },
    '../ClientManager': {
      Manager: {
        Exists: async () => false,
        Heartbeat: async () => [null, 'ok'],
        SystemInfo: async () => [null],
        SetUSBDeviceList: async () => {},
        USBDeviceAdded: async () => {},
        USBDeviceRemoved: async () => {},
        SetNetworkInterfaces: async () => {},
        SetRunningApplications: async () => {},
        SetIntegratedActions: async () => [null, []],
        SetIntegratedState: async () => [null, true],
        NoteHeartbeatSource: () => {},
        ForgetHeartbeatSource: () => {},
        Disconnected: async () => {},
      },
    },
    '../ScriptManager': { Manager: { GetScripts: async () => [] } },
    '../ScriptExecutionManager': { Manager: { Complete: async () => {} } },
    '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-token-1' } },
  });

  let connectionHandler;
  SetupClientNamespace({ use: () => {}, on: (_e, h) => (connectionHandler = h) });

  const socket = makeSocket({
    query: { UUID: 'client-3', Adopted: 'false', ExpectedServerIdentity: 'different-token' },
    address: '::ffff:10.0.0.11',
    headers: {},
  });
  await connectionHandler(socket);

  await socket.trigger('AdoptionHeartbeat', {
    Hostname: 'h',
    ExpectedServerIdentity: 'different-token',
  });

  assert.equal(calls.adopt, 1);
  assert.equal(calls.removeAdopt, 0);
});

test('heartbeats from an unknown client list it for adoption until it is adopted', async () => {
  const listed = [];
  const removed = [];
  let known = false;
  const pending = new Set();

  const { SetupClientNamespace } = loadWithMocks(serverPath('client-namespace.js'), {
    '../VariableManager': {
      Manager: {
        GetPayload: async () => ({ Environment: {}, Exported: [] }),
        GetEnvironment: async () => ({}),
      },
    },
    '../Logger': loggerStub,
    '../AdoptionManager': {
      Manager: {
        AddClientPendingAdoption: async (UUID, IP, Data) => {
          pending.add(UUID);
          listed.push({ UUID, IP, Data });
        },
        IsPendingAdoption: (UUID) => pending.has(UUID),
        RemoveClientPendingAdoption: (UUID) => {
          pending.delete(UUID);
          removed.push(UUID);
        },
      },
    },
    '../ClientManager': {
      Manager: {
        // Present at connect, then gone (e.g. the show file changed).
        Exists: async () => known,
        Heartbeat: async () => (known ? [null, 'ok'] : ['Client Not Valid', null]),
        SystemInfo: async () => (known ? [null, 'ok'] : ['Client Not Found', null]),
        NoteHeartbeatSource: () => {},
        ForgetHeartbeatSource: () => {},
        Disconnected: async () => {},
      },
    },
    '../ScriptManager': { Manager: { GetScripts: async () => [] } },
    '../ScriptExecutionManager': { Manager: {} },
    '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-token-1' } },
  });

  let connectionHandler;
  SetupClientNamespace({ use: () => {}, on: (_e, h) => (connectionHandler = h) });

  known = true;
  const socket = makeSocket({
    query: { UUID: 'client-4', Adopted: 'true' },
    address: '::ffff:10.0.0.12',
    headers: {},
  });
  await connectionHandler(socket);
  known = false;

  await socket.trigger('Heartbeat', { Version: '3.30.0', Vitals: {} });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].UUID, 'client-4');
  assert.equal(listed[0].IP, '10.0.0.12');
  assert.equal(listed[0].Data.Version, '3.30.0');
  assert.equal(listed[0].Data.Hostname, null);

  // SystemInfo fills in the hostname on the existing entry.
  await socket.trigger('SystemInfo', { Hostname: 'stage-pc', OperatingSystem: 'Windows' });
  assert.equal(listed.length, 2);
  assert.equal(listed[1].Data.Hostname, 'stage-pc');
  assert.equal(listed[1].Data.OperatingSystem, 'Windows');

  // Operator adopts it: the next heartbeat succeeds and clears the entry.
  known = true;
  await socket.trigger('Heartbeat', { Version: '3.30.0', Vitals: {} });
  assert.deepEqual(removed, ['client-4']);
  await socket.trigger('Heartbeat', { Version: '3.30.0', Vitals: {} });
  assert.deepEqual(removed, ['client-4']);
});
