// Loads the compiled ClientManager over a real SQLite-backed DB module (in a
// throwaway storage directory) for the client-manager-integration*.test.js
// files. loadClientManager(settings) returns the manager, the DB manager, and
// the Broadcast event names and PlaySound payloads it emitted.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');
const { CLIENT_STARTUP_GRACE_MS } = require('../dist/Modules/Config/constants');

// Bring a client online as a machine that has already finished booting.
//
// A freshly-connected client holds its critical-hardware guards for
// CLIENT_STARTUP_GRACE_MS (the show software is still launching), which is not
// what the guard tests that use this are about; they are about what happens
// once the machine is up. Backdating the connection puts them past that window;
// the window itself has its own tests (client-manager-integration-startup).
function markStarted(client) {
  client.SetOnline(true);
  client.OnlineSince = Date.now() - CLIENT_STARTUP_GRACE_MS - 1;
  client._refreshClientHealthState();
}

function loggerStub() {
  const noop = () => {};
  return {
    CreateLogger: () => ({
      log: noop,
      info: noop,
      warn: noop,
      error: noop,
      debug: noop,
      trace: noop,
      success: noop,
      database: noop,
      databaseError: noop,
      silent: noop,
    }),
  };
}

// Build a real SQLite-backed DB module pointed at a throwaway storage directory
// so ClientManager exercises genuine persistence rather than a hand-rolled stub.
async function buildRealDB() {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-cm-db-'));
  const dbModule = loadWithMocks(path.join(__dirname, '..', 'dist', 'Modules', 'DB', 'index.js'), {
    '../Logger': loggerStub(),
    '../AppData': { Manager: { GetStorageDirectory: () => storageDir } },
  });
  await dbModule.Manager.Ready();
  return dbModule;
}

async function loadClientManager(settings = {}) {
  const dbModule = await buildRealDB();
  const events = [];
  const sounds = [];
  const clientManager = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ClientManager', 'index.js'),
    {
      '../Logger': loggerStub(),
      '../DB': dbModule,
      '../Broadcast': {
        Manager: {
          emit: (event, ...rest) => {
            events.push(event);
            if (event === 'PlaySound') sounds.push(rest[0]);
          },
        },
      },
      '../SettingsManager': { Manager: { GetValue: async (key) => settings[key] } },
    }
  );
  return { Manager: clientManager.Manager, DB: dbModule.Manager, events, sounds };
}

module.exports = { loadClientManager, markStarted };
