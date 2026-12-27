// The history of a client's devices is drawn against the server's own time: a client
// whose clock is wrong must not decide when its samples were taken.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { makeSocket, settle } = require('../test-support/client-namespace-harness');

const silent = { CreateLogger: () => new Proxy({}, { get: () => () => {} }) };

test('samples are dated by the server, not by the client', async () => {
  const Recorded = [];
  const { SetupClientNamespace } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'client-namespace.js'),
    {
      '../Logger': silent,
      '../VariableManager': { Manager: {} },
      '../AdoptionManager': { Manager: {} },
      '../TerminalManager': { Manager: {} },
      '../ElevationManager': { Manager: {} },
      '../ScriptManager': { Manager: {} },
      '../ScriptExecutionManager': { Manager: {} },
      '../IdentifyManager': { Manager: {} },
      '../SettingsManager': { Manager: { GetValue: async () => null } },
      '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-token-1' } },
      '../../main/monitoring-history': new Proxy(
        {},
        {
          get:
            (_t, Name) =>
            (_Client, ...Rest) =>
              Recorded.push([Name, ...Rest]),
        }
      ),
      '../ClientManager': {
        Manager: {
          Initialized: true,
          WhenLoaded: async () => {},
          Exists: async () => true,
          SetTransport: async () => [null, true],
          SetRunningApplications: async () => [null, true],
          ApplyApplicationDelta: async () => [null, true],
          Get: async () => [null, { UUID: 'client-1' }],
        },
      },
    }
  );
  let handler;
  SetupClientNamespace({ use() {}, on: (_e, h) => (handler = h) });
  const socket = makeSocket();
  await handler(socket);
  await settle();
  const SampledAt = Date.now() + 10 * 365 * 24 * 3600 * 1000;
  await socket.trigger('RunningApplications', { SampledAt, TotalCount: 0, Items: [] });
  await socket.trigger('ApplicationDelta', { SampledAt, Started: [], Stopped: [], Changed: [] });
  await settle();
  assert.equal(Recorded.length, 6);
  for (const [Name, ...Rest] of Recorded) assert.deepEqual(Rest, [], Name);
});
