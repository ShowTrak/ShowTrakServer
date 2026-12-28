// One script deployment at a time: a change made during one goes out after it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { installModuleMocks, matchesModule } = require('./helpers/main-mocks');
const { setTimeout: sleep } = require('node:timers/promises');
const Clients = new Map();
const add = (UUID, o = {}) =>
  Clients.set(UUID, {
    UUID,
    Hostname: UUID,
    OperatingSystem: 'Linux',
    Online: true,
    ScriptsFingerprint: 'old',
    ...o,
  });
let Fingerprint = 'fp1';
const Sent = [];
const Alerts = [];
const Log = { CreateLogger: () => ({ error() {}, warn() {}, log() {}, debug() {}, success() {} }) };
const Handlers = [];
const Broadcast = {
  on: (e, f) => Handlers.push([e, f]),
  emit: (e, ...a) => Handlers.filter(([n]) => n === e).forEach(([, f]) => f(...a)),
};
const M = (Manager) => ({ Manager });
installModuleMocks([
  { match: matchesModule('/Logger'), value: Log },
  { match: matchesModule('/Broadcast'), value: M(Broadcast) },
  {
    match: matchesModule('/ClientManager'),
    value: M({
      Get: async (U) => (Clients.has(U) ? [null, Clients.get(U)] : ['no', null]),
      GetAll: async () => [null, [...Clients.values()]],
    }),
  },
  {
    match: matchesModule('/ScriptManager'),
    value: M({
      Get: async (ID) => ({
        ID,
        Name: ID,
        isValid: true,
        Timeout: ID === 'Long' ? 60000 : 5000,
        Platforms: { Linux: 'r.sh' },
        CompatiblePlatforms: ['Linux'],
      }),
      GetScripts: async () => [{ ID: 'a', isValid: true }],
      GetDeploymentFingerprint: async () => Fingerprint,
      IsCurrentDeployment: async (Reported) => Reported === Fingerprint,
      IsDirectoryMissing: () => false,
      TakeDirectoryReturn: () => false,
    }),
  },
  {
    match: matchesModule('/ScriptWhitelistManager'),
    value: M({ DecorateCatalog: async (x) => x }),
  },
  {
    match: matchesModule('/AlertsManager'),
    value: M({
      HandleScriptExecutionUpdated: async (E) => {
        for (const X of E) if (X.Status === 'Failed') Alerts.push(X.Script.Name);
      },
    }),
  },
  { match: matchesModule('/renderer-bus'), value: { PushToRenderers() {} } },
  { match: matchesModule('/app-window'), value: { hasMainWindow: () => true } },
  // The same steps as the real ExecuteBulkRequest.
  {
    match: matchesModule('/Modules/Server'),
    value: M({
      ExecuteBulkRequest: async (Action, Targets, Name, Options) => {
        if (Options.resetQueue) await SEM.ClearSettled();
        for (const UUID of Targets) {
          await sleep(5);
          const ID = await SEM.AddInternalTaskToQueue(UUID, Name);
          Sent.push([UUID, ID, Fingerprint]);
        }
      },
    }),
  },
]);
const Exec = require('../dist/Modules/ScriptExecutionManager/index.js');
const SEM = Exec.Manager;
const Bridge = require('../dist/main/broadcast-bridge-scripts.js');
const Deploy = require('../dist/main/deployment.js');
Broadcast.on('ScriptExecutionUpdated', Bridge.OnScriptExecutionUpdated);

test('a second deploy waits for the one a client is still busy with', async () => {
  add('c1');
  await Deploy.TriggerScriptDeployment(['c1'], 'one');
  assert.equal(Sent.length, 1);
  await sleep(400);
  Fingerprint = 'fp2'; // a script was changed while c1 is still downloading
  await Deploy.TriggerScriptDeployment(['c1'], 'two');
  await sleep(50);
  assert.equal(Sent.length, 1, 'the second deploy went out while the first was still running');
  await SEM.Complete(Sent[0][1], null);
  await sleep(400);
  assert.equal(Sent.length, 2);
  await SEM.Complete(Sent[1][1], null);
  await sleep(200);
  await SEM.ClearSettled();
});

test('scripts changed and changed back during a deployment still end up on the client', async () => {
  Clients.clear();
  Sent.length = 0;
  Fingerprint = 'was';
  add('c2', { ScriptsFingerprint: 'was' });
  Fingerprint = 'changed';
  await Deploy.TriggerScriptDeployment(['c2'], 'scripts-changed');
  Fingerprint = 'was';
  await Deploy.TriggerScriptDeployment(['c2'], 'scripts-changed');
  assert.equal(Sent.length, 1);
  // It has the changed ones now; its last heartbeat was before that.
  await SEM.Complete(Sent[0][1], null);
  await sleep(400);
  assert.deepEqual(
    Sent.map(([, , Print]) => Print),
    ['changed', 'was']
  );
  await SEM.Complete(Sent[1][1], null);
  await sleep(200);
  await SEM.ClearSettled();
});

test('a deployment every client answered before the last request went out is over', async () => {
  Clients.clear();
  Sent.length = 0;
  add('c3');
  const Going = Deploy.TriggerScriptDeployment(['c3', 'c4'], 'scripts-changed');
  await sleep(20);
  await SEM.Complete(Sent[0][1], null);
  await Going;
  await sleep(200);
  await Deploy.TriggerScriptDeployment(['c3'], 'scripts-changed');
  assert.equal(Sent.length, 2, 'the next one was held back by a deployment that had ended');
  await SEM.Complete(Sent[1][1], null);
  await sleep(200);
  await SEM.ClearSettled();
});
