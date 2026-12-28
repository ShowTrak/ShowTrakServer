// Which clients are sent the scripts as they come online: a REAL ClientManager
// (real SQLite) with the real check for "does this client need its scripts?".
// A client is judged on what its new connection reports, never on what an earlier
// connection, or the machine it took the place of, had.
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const { installModuleMocks, matchesModule, recordingManager } = require('./helpers/main-mocks');
const { boot, settle } = require('../test-support/client-alerts-harness');

const CURRENT = 'fp-now';
let Clients; // the ClientManager of the running test
let Sent = []; // the client of every deployment sent

const quiet = { error() {}, warn() {}, log() {}, debug() {}, success() {} };
const M = (Manager) => ({ Manager });
const restore = installModuleMocks([
  { match: matchesModule('/Modules/Logger'), value: { CreateLogger: () => quiet } },
  {
    match: matchesModule('/Modules/ClientManager'),
    value: M(new Proxy({}, { get: (_, Name) => Clients[Name] })),
  },
  {
    match: matchesModule('/Modules/ScriptManager'),
    value: M({
      GetDeploymentFingerprint: async () => CURRENT,
      IsCurrentDeployment: async (Reported) => Reported === CURRENT,
      IsDirectoryMissing: () => false,
    }),
  },
  {
    match: matchesModule('/Modules/Server'),
    value: M({ ExecuteBulkRequest: async (_Action, Targets) => void Sent.push(...Targets) }),
  },
  {
    match: matchesModule('/Modules/ScriptExecutionManager'),
    value: M({ GetAllExecutions: async () => [], RemoveSettled: async () => 0 }),
  },
  {
    match: matchesModule('/Modules/AlertsManager'),
    value: M(recordingManager({ HandleClientUpdated: async () => {} })),
  },
  { match: matchesModule('/Modules/GroupManager'), value: M({}) },
  { match: matchesModule('./renderer-bus'), value: { PushToRenderers() {} } },
  { match: matchesModule('./app-window'), value: { hasMainWindow: () => false } },
  {
    match: matchesModule('./monitoring-history'),
    value: recordingManager({}),
  },
  { match: matchesModule('./client-vitals-history'), value: recordingManager({}) },
]);
const { ClientUpdated } = require('../dist/main/broadcast-bridge-clients');
const Deployment = require('../dist/main/deployment');
test.after(() => restore());
test.afterEach(() => mock.timers.reset());

let Started = 1e12;

// A Server with one client, `old`, that has come online with the current scripts.
async function start() {
  // Only the clock: a client is checked at most once in 10 seconds.
  mock.timers.enable({ apis: ['Date'], now: (Started += 1e6) });
  const H = await boot({ rules: ['CLIENT_OFFLINE'] });
  Clients = H.Clients;
  H.bus.on('ClientUpdated', ClientUpdated);
  H.beat = async (UUID, { Version = '1', Scripts = null, IP = '10.0.0.5' } = {}) => {
    const Data = { Version, ScriptsFingerprint: Scripts, Vitals: {} };
    const [Err] = await Clients.Heartbeat(UUID, Data, IP);
    assert.equal(Err, null);
    await settle();
    Deployment.ReconcileDeploymentQueueAfterExecutions([]); // whatever was sent is done
  };
  H.drop = async (UUID) => {
    await Clients.Disconnected(UUID);
    await settle();
    mock.timers.tick(20_000);
  };
  await Clients.Create('old');
  await H.beat('old', { Scripts: CURRENT });
  Sent = [];
  return H;
}

// What Replace Client does (see the ReplaceClient handler in main/registrars/clients).
async function replace(Old, New) {
  const [Err] = await Clients.ReplaceClient(Old, New);
  assert.equal(Err, null);
  await Deployment.TriggerScriptDeployment([New], 'client-replaced');
  await settle();
}

for (const [What, Spare] of [
  ['another address', { IP: '10.0.0.77' }],
  ['another Client version', { Version: '2' }],
  ['the scripts of an earlier show', { IP: '10.0.0.77', Scripts: 'fp-earlier' }],
]) {
  test(`a spare with ${What} is sent the scripts when it takes a client's place`, async () => {
    const H = await start();
    await H.drop('old');
    await replace('old', 'spare');
    assert.deepEqual(Sent, [], 'it is not connected yet');
    await H.beat('spare', Spare);
    assert.deepEqual(Sent, ['spare']);
    await H.beat('spare', { ...Spare, Scripts: CURRENT });
    assert.deepEqual(Sent, ['spare'], 'once');
  });
}

test('the old machine reporting in while it is being replaced says nothing about the spare', async () => {
  const H = await start();
  await H.drop('old');
  const { WithTransaction } = H.db;
  H.db.WithTransaction = async (...Args) => {
    H.db.WithTransaction = WithTransaction;
    await H.beat('old', { Scripts: CURRENT });
    return WithTransaction.apply(H.db, Args);
  };
  const [Err, Spare] = await Clients.ReplaceClient('old', 'spare');
  assert.equal(Err, null);
  assert.equal(Spare.ScriptsFingerprint, null);
});

test('a spare that already holds the current scripts is sent nothing', async () => {
  const H = await start();
  await H.drop('old');
  await replace('old', 'spare');
  await H.beat('spare', { Version: '2', IP: '10.0.0.77', Scripts: CURRENT });
  assert.deepEqual(Sent, []);
});

test('a client that comes back without its scripts is sent them, also as another version', async () => {
  const H = await start();
  await H.drop('old');
  await H.beat('old', { Version: '2' });
  assert.deepEqual(Sent, ['old']);
});

test('a client that got the scripts elsewhere is not sent them for what it held before', async () => {
  const H = await start();
  await H.drop('old');
  await H.beat('old', { Scripts: 'fp-earlier' });
  await H.drop('old');
  Sent = [];
  await H.beat('old', { Version: '2', IP: '10.0.0.77', Scripts: CURRENT });
  assert.deepEqual(Sent, []);
});

test('a client that comes back with the current scripts is sent nothing', async () => {
  const H = await start();
  for (const Same of [{}, { Version: '2' }, { Version: '2', IP: '10.0.0.77' }]) {
    await H.drop('old');
    await H.beat('old', { ...Same, Scripts: CURRENT });
  }
  assert.deepEqual(Sent, []);
});

test('what a client reported about its scripts is forgotten when it goes offline', async () => {
  const H = await start();
  const [, Old] = await Clients.Get('old');
  assert.equal(Old.ScriptsFingerprint, CURRENT);
  await H.drop('old');
  assert.equal(Old.ScriptsFingerprint, null);
});

test('also when it goes offline while its first heartbeat is still being saved', async () => {
  const H = await start();
  await H.drop('old');
  const Beat = H.beat('old', { Version: '2', Scripts: CURRENT });
  await Clients.Disconnected('old');
  await Beat;
  const [, Old] = await Clients.Get('old');
  assert.equal(Old.Online, false);
  assert.equal(Old.ScriptsFingerprint, null);
});

test('a client is not announced before it is online, whatever its heartbeat brings', async () => {
  const H = await start();
  await H.drop('old');
  const Seen = [];
  H.bus.on('ClientUpdated', (C) => Seen.push([C.Online, C.Version, C.ScriptsFingerprint]));
  await H.beat('old', { Version: '2', Scripts: 'fp-other' });
  assert.deepEqual(Seen[0], [true, '2', 'fp-other']);
});
