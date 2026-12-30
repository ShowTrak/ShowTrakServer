// Incremental telemetry on the client namespace: the delta capability
// handshake, the delta handlers and the ordering they depend on. Split out of
// server.test.js; the loader and fake socket are in
// test-support/server-module-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  loadWithMocks,
  serverPath,
  loggerStub,
  makeSocket,
} = require('../test-support/server-module-harness');

// Incremental telemetry at the namespace boundary: the capability handshake, the
// delta handlers, and the ordering guarantee they depend on.
function setupDeltaNamespace({ applyDelay = 0 } = {}) {
  const applied = [];
  const { SetupClientNamespace } = loadWithMocks(serverPath('client-namespace.js'), {
    '../VariableManager': {
      Manager: {
        GetPayload: async () => ({ Environment: {}, Exported: [] }),
        GetEnvironment: async () => ({}),
      },
    },
    '../Logger': loggerStub,
    '../AdoptionManager': {
      Manager: { AddClientPendingAdoption: async () => {}, RemoveClientPendingAdoption: () => {} },
    },
    '../ClientManager': {
      Manager: {
        Exists: async () => true,
        Get: async (uuid) => [null, { UUID: uuid, Online: true }],
        Heartbeat: async () => [null, 'ok'],
        SetDisplayList: async (_uuid, list) => {
          // A deliberate suspension point, so an unserialised handler would
          // interleave here and let a later event finish first.
          if (applyDelay) await new Promise((resolve) => setTimeout(resolve, applyDelay));
          applied.push(['SetDisplayList', list]);
        },
        ApplyDisplayDelta: async (_uuid, delta) => {
          applied.push(['ApplyDisplayDelta', delta]);
        },
        ApplyNetworkInterfaceDelta: async (_uuid, delta) => {
          applied.push(['ApplyNetworkInterfaceDelta', delta]);
        },
        ApplyApplicationDelta: async (_uuid, delta) => {
          applied.push(['ApplyApplicationDelta', delta]);
        },
        SetAudioDevices: async (_uuid, snapshot) => {
          applied.push(['SetAudioDevices', snapshot]);
        },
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
    query: { UUID: 'client-1', Adopted: 'true' },
    address: '127.0.0.1',
    headers: {},
  });
  return { connectionHandler, socket, applied };
}

test('the server advertises delta support to a client that asks', async () => {
  const H = setupDeltaNamespace();
  await H.connectionHandler(H.socket);

  let capabilities = null;
  await H.socket.trigger('GetServerCapabilities', (caps) => (capabilities = caps));
  // The client treats a missing reply as "no deltas" (and no console output),
  // so this acknowledgement is the entire opt-in mechanism for both. The same
  // goes for the Live Terminal, and for running as administrator: a client
  // only says what it can offer to a server that says it understands.
  assert.deepEqual(capabilities, {
    Deltas: true,
    ExecutionOutput: true,
    Terminal: true,
    Elevation: true,
    FileTransfer: true,
    RemoteDesktop: true,
    Services: true,
  });
});

test('delta events reach their ClientManager appliers', async () => {
  const H = setupDeltaNamespace();
  await H.connectionHandler(H.socket);

  await H.socket.trigger('NetworkInterfaceDelta', {
    Added: [{ name: 'utun0', addresses: [] }],
    Removed: [],
    Changed: [],
  });
  await H.socket.trigger('DisplayDelta', {
    Added: [],
    Removed: ['edid:A'],
    Changed: [],
  });
  await H.socket.trigger('ApplicationDelta', {
    Started: [{ Name: 'QLab', Count: 1 }],
    Stopped: [],
    Changed: [],
    SampledAt: 1,
    TotalCount: 1,
    Truncated: false,
    Status: { State: 'ok' },
  });

  assert.deepEqual(
    H.applied.map(([method]) => method),
    ['ApplyNetworkInterfaceDelta', 'ApplyDisplayDelta', 'ApplyApplicationDelta']
  );
  assert.equal(H.applied[0][1].Added[0].name, 'utun0');
  assert.deepEqual(H.applied[1][1].Removed, ['edid:A']);
  assert.equal(H.applied[2][1].Started[0].Name, 'QLab');
});

test('a malformed delta is dropped rather than applied', async () => {
  const H = setupDeltaNamespace();
  await H.connectionHandler(H.socket);
  await H.socket.trigger('DisplayDelta', 'not an object');
  await H.socket.trigger('NetworkInterfaceDelta', null);
  assert.deepEqual(H.applied, []);
});

test('an audio report reaches ClientManager validated, and a malformed one is dropped', async () => {
  const H = setupDeltaNamespace();
  await H.connectionHandler(H.socket);

  await H.socket.trigger('AudioDevices', {
    SampledAt: 1,
    Endpoints: [{ EndpointID: 'pulse:output:x', Direction: 'output', Name: 'Out', Injected: 1 }],
    Status: { State: 'ok', Platform: 'linux', Backend: 'pulseaudio' },
    Capabilities: { DefaultDevice: true },
  });
  await H.socket.trigger('AudioDevices', 'not an object');
  await H.socket.trigger('AudioDevices', { Endpoints: 'nope' });

  assert.deepEqual(
    H.applied.map(([method]) => method),
    ['SetAudioDevices']
  );
  const [, snapshot] = H.applied[0];
  assert.equal(snapshot.Endpoints[0].EndpointID, 'pulse:output:x');
  assert.equal('Injected' in snapshot.Endpoints[0], false);
  assert.equal(snapshot.Status.Backend, 'pulseaudio');
});

test('a slow full list cannot be overtaken by the delta that followed it', async () => {
  // Socket.IO dispatches in order but does not await the listener, so without
  // the serial chain both handlers start, the fast delta finishes first, and the
  // resync then lands on top and silently undoes the newer change.
  const H = setupDeltaNamespace({ applyDelay: 20 });
  await H.connectionHandler(H.socket);

  const slow = H.socket.trigger('DisplayList', [{ DisplayID: 'edid:A' }]);
  const fast = H.socket.trigger('DisplayDelta', {
    Added: [{ DisplayID: 'edid:B' }],
    Removed: [],
    Changed: [],
  });
  await Promise.all([slow, fast]);

  assert.deepEqual(
    H.applied.map(([method]) => method),
    ['SetDisplayList', 'ApplyDisplayDelta'],
    'the resync must be applied before the delta that was sent after it'
  );
});
