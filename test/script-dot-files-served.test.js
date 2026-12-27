// Clients fetch the files of a script over HTTP. One the catalog lists and the
// server will not hand out fails the whole deployment.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');

const quiet = new Proxy({}, { get: () => () => {} });

test('a script file whose name starts with a dot is handed out', async (t) => {
  const Scripts = fs.mkdtempSync(path.join(os.tmpdir(), 'st-dot-'));
  t.after(() => fs.rmSync(Scripts, { recursive: true, force: true }));
  fs.mkdirSync(path.join(Scripts, 'show'));
  fs.writeFileSync(path.join(Scripts, 'show', '.env'), 'STAGE=main\n');

  // The server's own request handler, behind a listener of the test.
  let OnRequest = null;
  loadWithMocks(path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'index.js'), {
    '../Logger': { CreateLogger: () => quiet },
    '../Config': { Config: { Application: { Version: '9.9.9' } } },
    '../AppData': { Manager: { GetScriptsDirectory: () => Scripts } },
    '../VariableManager': { Manager: {} },
    '../ScriptExecutionManager': { Manager: {}, SetDispatchHandler: () => {} },
    '../ClientManager': { Manager: {} },
    '../UpdateManager': { Manager: { RegisterRoutes: () => {} } },
    '../ScriptWhitelistManager': { Manager: {} },
    '../FreeKioskManager': { Manager: {} },
    '../DummyClientManager': { Manager: {} },
    '../MonitoringTargetManager': { Manager: {} },
    '../SecureTransport/listener': { AttachSecureListener: () => {} },
    '../DB': { Manager: { on: () => {} } },
    '../AlertsManager': { Manager: {} },
    '../TagManager': { Manager: {} },
    '../Broadcast': { Manager: { on: () => {}, emit: () => {} } },
    '../IdentifyManager': { Manager: { RegisterIO: () => {} } },
    '../OSC': { OSC: { GetRoutes: () => [] } },
    'socket.io': {
      Server: function FakeServer() {
        return { on: () => {}, of: () => ({ use: () => {}, on: () => {} }) };
      },
    },
    './client-namespace': { SetupClientNamespace: () => {} },
    './webui-namespace': { SetupWebUiNamespace: () => {} },
    './sdk-namespace': { SetupSdkNamespace: () => {} },
    '../Utils': require('../dist/Modules/Utils'),
    http: {
      createServer: () => ({
        on: (Event, Handler) => {
          if (Event === 'request') OnRequest = Handler;
        },
        listen: () => {},
        close: () => {},
        address: () => ({ port: 0 }),
      }),
    },
  });
  const Listener = http.createServer(OnRequest).listen(0, '127.0.0.1');
  t.after(() => Listener.close());
  await new Promise((resolve) => Listener.once('listening', resolve));
  const Reply = await fetch(`http://127.0.0.1:${Listener.address().port}/show/.env`);
  assert.equal(Reply.status, 200);
  assert.equal(await Reply.text(), 'STAGE=main\n');
});
