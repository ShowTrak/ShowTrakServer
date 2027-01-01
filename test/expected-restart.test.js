// A script that says it restarts or shuts down the computer: its client then goes offline
// without an alert, and one is raised only when a restart takes too long. Real
// ClientManager, ScriptExecutionManager and AlertsManager on one event bus; the clock and
// its timers are the test's.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { boot, settle } = require('../test-support/client-alerts-harness');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { EXPECTED_RESTART_MS, POWER_ACTION_WINDOW_MS } = require('../dist/Modules/Config/constants');
const { DiffClientStatus } = require('../dist/Modules/AuditLog/status');
const { ToPublicClient } = require('../dist/Modules/Server/serializers');

const Quiet = new Proxy({}, { get: () => () => {} });
const SECOND = 1000;
const TIMEOUT = 15 * SECOND;

const SCRIPTS = {
  restart: { Name: 'Restart Client', PowerAction: 'Restart' },
  shutdown: { Name: 'Shutdown Client', PowerAction: 'Shutdown' },
  cleanup: { Name: 'Clear Temp' },
};

async function rig(t, { timeout = TIMEOUT } = {}) {
  const H = await boot({
    rules: ['CLIENT_OFFLINE', 'CLIENT_ONLINE', 'CLIENT_REBOOTED', 'SCRIPT_EXECUTION_FAILED'],
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  let Requests = 0;
  const { Manager: Runs } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ScriptExecutionManager', 'index.js'),
    {
      '../Logger': { CreateLogger: () => Quiet },
      '../ScriptManager': {
        Manager: {
          GetScripts: async () => [],
          Get: async (ID) => ({
            ID,
            Name: SCRIPTS[ID].Name,
            Config: SCRIPTS[ID],
            Timeout: timeout,
            Platforms: { Windows: 'run.bat' },
            CompatiblePlatforms: ['Windows'],
          }),
        },
      },
      '../ClientManager': { Manager: H.Clients },
      '../Broadcast': { Manager: H.bus },
      '../UUID': { Manager: { Generate: () => `run-${++Requests}` } },
    }
  );
  H.Runs = Runs;
  H.bus.on('ScriptExecutionUpdated', (List) => H.Alerts.HandleScriptExecutionUpdated(List));

  const Activity = [];
  const States = new Map();
  H.bus.on('ClientUpdated', (Client) => {
    const { State, Entries } = DiffClientStatus(States.get(Client.UUID), Client);
    States.set(Client.UUID, State);
    for (const Entry of Entries) {
      Activity.push([Entry.Summary.map((Part) => Part.T).join(''), ...Entry.Details].join(' | '));
    }
  });

  let Uptime = 90000;
  H.online = async (UUID = 'c1', Seconds = (Uptime += 60)) => {
    await H.beat(UUID, { Vitals: { Uptime: { Seconds } } });
    await settle();
  };
  H.offline = async (UUID = 'c1') => {
    await H.Clients.Disconnected(UUID);
    await settle();
  };
  H.run = async (Script, UUID = 'c1') => {
    const Run = await Runs.AddToQueue(UUID, Script);
    await settle();
    return Run;
  };
  H.finish = async (Run, Err = null) => {
    await Runs.Complete(Run, Err);
    await settle();
  };
  H.pass = async (Ms) => {
    t.mock.timers.tick(Ms);
    await settle();
  };
  /** What was alerted, and written in Activity, since the last look. */
  H.heard = () => H.said.splice(0);
  H.activity = () => Activity.splice(0);
  H.status = async (Run) => (await Runs.GetExecution(Run)).Status;
  for (const UUID of ['c1', 'c2']) {
    await H.Clients.Create(UUID);
    const [, Client] = await H.Clients.Get(UUID);
    Client.OperatingSystem = 'Windows';
    await H.online(UUID);
  }
  [, H.client] = await H.Clients.Get('c1');
  H.heard();
  H.activity();
  return H;
}

test('a restart from ShowTrak that comes back in time is no offline alert', async (t) => {
  const H = await rig(t);
  const Run = await H.run('restart');
  await H.finish(Run);
  await H.pass(3 * SECOND);
  await H.offline();
  assert.deepEqual(H.heard(), []);
  assert.deepEqual(H.activity(), [], 'said once it is over');
  const Shown = ToPublicClient(H.client).ExpectedOffline;
  assert.equal(Shown.Action, 'Restart');
  assert.equal(Shown.Script, 'Restart Client');
  assert.equal(Shown.Overdue, false);

  await H.pass(48 * SECOND);
  await H.online('c1', 20);
  assert.equal(H.client.ExpectedOffline, null);
  assert.deepEqual(H.heard(), ['c1 came online', 'c1 restarted from ShowTrak (Restart Client)']);
  assert.deepEqual(H.activity(), [
    'c1 Restarted | By the script Restart Client. | Back after 48 seconds.',
  ]);

  await H.pass(EXPECTED_RESTART_MS);
  assert.deepEqual(H.heard(), [], 'the time for it stopped counting');
  await H.offline();
  assert.deepEqual(H.heard(), ['c1 is offline'], 'the next time is a fault again');
  assert.deepEqual(H.activity(), ['c1 Disconnected']);
});

test('a script that is cut off by the restart it makes has worked', async (t) => {
  const H = await rig(t);
  const Run = await H.run('restart');
  await H.offline();
  assert.equal(await H.status(Run), 'Completed');
  await H.pass(TIMEOUT + SECOND);
  assert.deepEqual(H.heard(), []);

  // Any other script that is cut off has not.
  const Other = await H.run('cleanup', 'c2');
  await H.offline('c2');
  assert.equal(await H.status(Other), 'Pending');
  await H.pass(TIMEOUT + SECOND);
  assert.equal(await H.status(Other), 'Failed');
  assert.deepEqual(H.heard(), ['c2 is offline', 'Clear Temp failed on c2']);
});

test('a client that is back before it was missed has restarted as well', async (t) => {
  const H = await rig(t);
  const Run = await H.run('restart');
  const Other = await H.run('cleanup', 'c2');
  await H.pass(SECOND);
  // Its program started anew while the script was running (see client-namespace-admission).
  for (const UUID of ['c1', 'c2']) await H.Runs.FailInterrupted(UUID, Date.now());
  await settle();
  assert.equal(await H.status(Run), 'Completed');
  assert.equal(await H.status(Other), 'Failed');
  assert.deepEqual(H.heard(), ['Clear Temp failed on c2']);
});

test('a computer that does not come back is announced once, five minutes later', async (t) => {
  const H = await rig(t);
  await H.finish(await H.run('restart'));
  await H.offline();
  await H.pass(EXPECTED_RESTART_MS - SECOND);
  assert.deepEqual(H.heard(), []);
  await H.pass(SECOND);
  assert.deepEqual(H.heard(), ['c1 did not come back after a restart from ShowTrak']);
  assert.deepEqual(H.activity(), [
    'c1 Did Not Come Back After a Restart | Restarted by the script Restart Client.',
  ]);
  assert.equal(H.client.ExpectedOffline.Overdue, true);
  H.bus.emit('ClientUpdated', H.client);
  await H.pass(EXPECTED_RESTART_MS * 3);
  assert.deepEqual(H.heard(), []);
  assert.deepEqual(H.activity(), []);

  await H.online('c1', 20);
  assert.deepEqual(H.activity(), ['c1 Reconnected']);
});

test('a computer that was shut down is never an offline alert', async (t) => {
  const H = await rig(t);
  await H.finish(await H.run('shutdown'));
  await H.pass(20 * SECOND);
  await H.offline();
  assert.deepEqual(H.activity(), ['c1 Shut Down | By the script Shutdown Client.']);
  await H.pass(EXPECTED_RESTART_MS * 10);
  assert.deepEqual(H.heard(), []);
  assert.equal(H.client.ExpectedOffline.Overdue, false);

  // Somebody switched it on again: that was not ShowTrak.
  await H.online('c1', 20);
  assert.deepEqual(H.heard(), ['c1 came online', 'c1 restarted']);
  assert.deepEqual(H.activity(), ['c1 Reconnected']);
});

test('only the client the script ran on, only soon after it, and only if it worked', async (t) => {
  const H = await rig(t);
  await H.finish(await H.run('restart'));
  await H.offline('c2');
  assert.deepEqual(H.heard(), ['c2 is offline']);
  await H.online('c2');
  H.heard();

  await H.pass(POWER_ACTION_WINDOW_MS + SECOND);
  await H.offline();
  assert.deepEqual(H.heard(), ['c1 is offline'], 'too long after');
  await H.online();
  H.heard();

  await H.finish(await H.run('restart'), 'Access is denied');
  await H.offline();
  assert.deepEqual(H.heard(), ['Restart Client failed on c1', 'c1 is offline']);
  await H.online();
  H.heard();

  await H.finish(await H.run('cleanup'));
  await H.offline();
  assert.deepEqual(H.heard(), ['c1 is offline'], 'this script leaves the computer on');
});

test('a slow script counts for as long as it runs, and a while after it is cut off', async (t) => {
  const H = await rig(t, { timeout: 10 * 60 * SECOND });
  await H.run('restart');
  await H.pass(9 * 60 * SECOND);
  await H.offline();
  assert.deepEqual(H.heard(), []);
  await H.online('c1', 20);
  H.heard();

  await H.run('restart');
  await H.pass(10 * 60 * SECOND);
  assert.deepEqual(H.heard(), ['Restart Client failed on c1']);
  await H.pass(60 * SECOND);
  await H.offline();
  assert.deepEqual(H.heard(), []);
});

test('a connection that drops for a moment first does not use up the restart', async (t) => {
  const H = await rig(t);
  await H.finish(await H.run('restart'));
  await H.offline();
  await H.pass(2 * SECOND);
  await H.online();
  assert.deepEqual(H.heard(), ['c1 came online']);
  await H.pass(5 * SECOND);
  await H.offline();
  assert.deepEqual(H.heard(), []);
  // The time it has runs from the second drop, not from the first.
  await H.pass(EXPECTED_RESTART_MS - SECOND);
  assert.deepEqual(H.heard(), []);
  await H.pass(SECOND);
  assert.deepEqual(H.heard(), ['c1 did not come back after a restart from ShowTrak']);
});

test('a computer that had only just started is known to have restarted all the same', async (t) => {
  const H = await rig(t);
  await H.online('c1', 45);
  H.heard();
  await H.finish(await H.run('restart'));
  await H.offline();
  await H.pass(32 * SECOND);
  await H.online('c1', 20);
  await H.offline();
  assert.deepEqual(H.heard(), ['c1 came online', 'c1 is offline'], 'the second one is a fault');
});

test('the disconnect grace period is not waited out first', async (t) => {
  const H = await rig(t);
  await H.client.SetOfflineGraceSeconds(10);
  await H.finish(await H.run('restart'));
  await H.offline();
  assert.equal(H.client.Online, false);
  await H.pass(40 * SECOND);
  await H.online('c1', 20);
  await H.offline();
  assert.equal(H.client.Online, true, 'an ordinary drop still has it');
});

test('another show was opened meanwhile: nothing is said of a client that is gone', async (t) => {
  const H = await rig(t);
  await H.finish(await H.run('restart'));
  await H.offline();
  await H.Clients.ClearCache();
  H.activity();
  await H.pass(EXPECTED_RESTART_MS);
  assert.deepEqual(H.heard(), []);
  assert.deepEqual(H.activity(), []);
});
