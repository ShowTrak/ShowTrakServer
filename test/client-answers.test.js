// Whose answer counts: what a connection says of a run, an event or a deployment is
// only taken from the client that was sent the request. The IDs of all of them can be
// read over HTTP, so anything on the network could answer. The queue is the real one.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { installModuleMocks, matchesModule } = require('./helpers/main-mocks');

const M = (Manager) => ({ Manager });
const Logger = new Proxy({}, { get: () => () => {} });
const Clients = new Map(
  ['client-1', 'client-2', 'client-3'].map((UUID) => [
    UUID,
    { UUID, Hostname: UUID, OperatingSystem: 'Linux', Online: true },
  ])
);
// One whose failed deployments count for its runs (ShowTrak Client 3.32.1-beta05 on).
Clients.set('client-4', {
  UUID: 'client-4',
  Hostname: 'client-4',
  OperatingSystem: 'Linux',
  Online: true,
  Version: '3.32.1-beta06',
});
installModuleMocks([
  { match: matchesModule('/Logger'), value: { CreateLogger: () => Logger } },
  { match: matchesModule('/Broadcast'), value: M({ on: () => {}, emit: () => {} }) },
  {
    match: matchesModule('/ClientManager'),
    value: M({ Get: async (UUID) => [null, Clients.get(UUID)] }),
  },
  {
    match: matchesModule('/ScriptManager'),
    value: M({
      Get: async (ID) => ({
        ID,
        Name: ID,
        isValid: true,
        Timeout: 60000,
        Platforms: { Linux: 'r.sh' },
        CompatiblePlatforms: ['Linux'],
      }),
      GetScripts: async () => [],
    }),
  },
]);
const Queue = require('../dist/Modules/ScriptExecutionManager/index.js');
const Executions = Queue.Manager;
const Dispatched = [];
Queue.SetDispatchHandler((_UUID, RequestID) => Dispatched.push(RequestID));
const { setup, settle } = require('../test-support/client-namespace-harness');
const { loadWithMocks } = require('../test-support/load-with-mocks');

const Row = async (RequestID) => {
  const { Status, StatusText, Progress, Error } = await Executions.GetExecution(RequestID);
  return { Status, StatusText, Progress, Error: Error ?? null };
};

// Two adopted clients of the show and a device that was never adopted.
async function Connect(OwnerID = 'client-1') {
  const H = await setup({ known: [...Clients.keys()], executions: Executions });
  return {
    Owner: await H.connect({ uuid: OwnerID }),
    Other: await H.connect({ uuid: 'client-2' }),
    Stranger: await H.connect({ uuid: 'stranger', adopted: false }),
  };
}

test('only the client a script was sent to can say how it is going and how it ended', async () => {
  const { Owner, Other, Stranger } = await Connect();
  const Run = await Executions.AddToQueue('client-1', 'Long');
  const Next = await Executions.AddToQueue('client-1', 'Next');
  const Before = await Row(Run);
  for (const Socket of [Stranger, Other]) {
    await Socket.trigger('ScriptExecutionProgress', Run, 99, 'made up');
    await Socket.trigger('ScriptExecutionResponse', Run, null);
    await Socket.trigger('ScriptExecutionResponse', Run, 'made up');
    await Socket.trigger('IntegratedEventResponse', Run, null);
    await settle();
    assert.deepEqual(await Row(Run), Before);
    assert.deepEqual(Dispatched, [Run], 'the next script was sent while this one still runs');
  }

  // Straight after each other, as they can arrive: the progress still comes first.
  const Said = [
    Owner.trigger('ScriptExecutionProgress', Run, 60, 'step 1'),
    Owner.trigger('ScriptExecutionResponse', Run, 'exit code 3', null),
  ];
  await Promise.all(Said);
  await settle();
  assert.deepEqual(await Row(Run), {
    Status: 'Failed',
    StatusText: 'Failed',
    Progress: 60,
    Error: 'exit code 3',
  });
  assert.deepEqual(Dispatched, [Run, Next]);
  await Owner.trigger('ScriptExecutionResponse', Next, null, true);
  assert.equal((await Row(Next)).Status, 'Completed');
});

test('only the client an integrated event was sent to can answer it', async () => {
  const { Owner, Other, Stranger } = await Connect();
  const Event = await Executions.AddInternalTaskToQueue('client-1', 'Event: go');
  await Stranger.trigger('IntegratedEventResponse', Event, 'made up');
  await Other.trigger('IntegratedEventResponse', Event, null);
  assert.equal((await Row(Event)).Status, 'Pending');
  await Owner.trigger('IntegratedEventResponse', Event, null);
  assert.equal((await Row(Event)).Status, 'Completed');
});

test('a deployment is over when its own client says so, also when its row is gone', async () => {
  const { Owner, Other, Stranger } = await Connect('client-3');
  Dispatched.length = 0;
  const Deployment = await Executions.AddInternalTaskToQueue('client-3', 'Deploying Scripts');
  await Executions.AddToQueue('client-3', 'Waiting');
  // It ran into its time limit and its row was cleared. The client is still at it.
  (await Executions.GetExecution(Deployment)).Status = 'Failed';
  for (const Gone of [false, true]) {
    if (Gone) await Executions.ClearSettled();
    assert.equal((await Executions.GetExecution(Deployment)) === null, Gone);
    await Stranger.trigger('ScriptExecutionResponse', Deployment, null);
    await Other.trigger('ScriptExecutionResponse', Deployment, null);
    await settle();
    assert.deepEqual(Dispatched, [], 'the script was sent before the client had the new files');
  }
  await Owner.trigger('ScriptExecutionResponse', Deployment, null);
  await settle();
  assert.equal(Dispatched.length, 1, 'the script still waits for a deployment that has ended');
  await Owner.trigger('ScriptExecutionResponse', Dispatched[0], null);
});

test('a long answer to a deployment is read whole for the scripts it names', async () => {
  const H = await setup({ known: [...Clients.keys()], executions: Executions });
  const Owner = await H.connect({ uuid: 'client-4' });
  Dispatched.length = 0;
  const Deployment = await Executions.AddInternalTaskToQueue('client-4', 'Deploying Scripts');
  const Fine = await Executions.AddToQueue('client-4', 'Other');
  const Held = await Executions.AddToQueue('client-4', 'Player');
  // 20 files of one script in use on a Windows client, as the client words it.
  const Answer = Array.from(
    { length: 20 },
    (_, i) =>
      `Failed to deploy Player/bin/library-${i}.dll: EBUSY: resource busy or locked, open ` +
      `'C:\\Users\\op\\AppData\\Roaming\\ShowTrakClient\\Scripts\\Player\\bin\\library-${i}.dll'`
  ).join('; ');
  await Owner.trigger('ScriptExecutionResponse', Deployment, Answer);
  await settle();
  const Kept = (await Row(Deployment)).Error;
  assert.equal(Kept.length, 2048, 'what is kept and shown of the answer grew with it');
  assert.ok(Answer.startsWith(Kept));
  assert.deepEqual(Dispatched, [Fine], 'a script whose own files arrived was held back');
  await Owner.trigger('ScriptExecutionResponse', Fine, null);
  await settle();
  const Refused = (await Row(Held)).Error;
  assert.match(Refused, /^Not started: the latest version of this script could not be deployed/);
  assert.match(Refused, /; and 1[0-9] more\)$/);
  assert.deepEqual(Dispatched, [Fine]);
});

test('a connection that keeps answering for others does not fill the log', async () => {
  const Logged = [];
  const { IsOwnRequest } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'client-answers.js'),
    {
      '../Logger': { CreateLogger: () => ({ warn: (Text) => Logged.push(Text) }) },
      '../ScriptExecutionManager': M({ GetExecution: async () => null }),
    }
  );
  const Socket = { UUID: 'stranger' };
  for (let i = 0; i < 250; i++) await IsOwnRequest(Socket, 'ScriptExecutionResponse', `x${i}`);
  assert.equal(Logged.length, 5);
  assert.match(Logged[0], /^Dropped 'ScriptExecutionResponse' from stranger: /);
  assert.match(Logged[4], /\(200 total\)$/);
});
