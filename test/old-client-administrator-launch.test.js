// A client that predates "Run as administrator" (3.31.0 and older) runs whatever
// script it is told to start with, without the rights. It must not be handed one
// that is set to run as administrator (ScriptExecutionManager refuses the same run).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { makeSocket, settle } = require('../test-support/client-namespace-harness');

const silent = { CreateLogger: () => new Proxy({}, { get: () => () => {} }) };

async function connect(Elevated, Version = '3.31.0') {
  const { SetupClientNamespace } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'client-namespace.js'),
    {
      '../Logger': silent,
      '../VariableManager': { Manager: {} },
      '../SettingsManager': { Manager: { GetValue: async () => null } },
      '../AdoptionManager': { Manager: {} },
      '../TerminalManager': { Manager: { SetAvailability() {} } },
      '../ElevationManager': { Manager: { SetAvailability() {} } },
      '../ClientManager': {
        Manager: {
          Initialized: true,
          WhenLoaded: async () => {},
          Exists: async () => true,
          SetTransport: async () => [null, true],
          Get: async () => [
            null,
            { UUID: 'client-1', Version, RunOnLaunchScriptID: 'Admin', RunOnLaunchDelaySeconds: 5 },
          ],
        },
      },
      '../ScriptManager': {
        Manager: {
          Get: async (ID) => ({ ID, Name: 'Admin', Elevated, isValid: true }),
          GetScripts: async () => [{ ID: 'Admin', Elevated, isValid: true }],
        },
      },
      '../ScriptExecutionManager': { Manager: {} },
      '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-token-1' } },
    }
  );
  let handler;
  SetupClientNamespace({ use() {}, on: (_e, h) => (handler = h) });
  const socket = makeSocket();
  await handler(socket);
  await settle();
  return socket;
}

const ask = (socket) =>
  new Promise((resolve) => void socket.trigger('GetLaunchConfig', (Config) => resolve(Config)));

test('a client that never spoke of administrator rights is not told to launch such a script', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const socket = await connect(true);
  const Answer = ask(socket);
  // Ten seconds, a tenth at a time: whoever waits in steps gets every one of them.
  for (let i = 0; i < 100; i += 1) {
    await settle();
    t.mock.timers.tick(100);
  }
  assert.equal((await Answer).ScriptID, null);
});

test('one that did is told, even when it says so just after asking', async () => {
  const socket = await connect(true);
  const Answer = ask(socket);
  await settle();
  await socket.trigger('ElevationAvailability', { Available: false, Reason: 'not-installed' });
  assert.equal((await Answer).ScriptID, 'Admin');
});

test('an ordinary launch script reaches every client at once', async () => {
  assert.equal((await ask(await connect(false))).ScriptID, 'Admin');
});

test('a client new enough that is slow to say so still gets its launch script', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Answer = ask(await connect(true, '3.32.1-beta01'));
  for (let i = 0; i < 100; i += 1) {
    await settle();
    t.mock.timers.tick(100);
  }
  assert.equal((await Answer).ScriptID, 'Admin');
});
