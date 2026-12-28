// A run asked for while a newer version of the scripts is still on its way to the
// client waits for it: the client would run the copy it holds, with the old settings.
// It waits until that deployment has ended, and after one that failed only the scripts
// whose own files did not arrive are held back.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { installModuleMocks, matchesModule } = require('./helpers/main-mocks');

const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const quiet = { error() {}, warn() {}, log() {}, debug() {}, success() {} };
const M = (Manager) => ({ Manager });

const Clients = new Map();
const Handlers = [];
const Broadcast = {
  on: (e, f) => Handlers.push([e, f]),
  emit: (e, ...a) => Handlers.filter(([n]) => n === e).forEach(([, f]) => f(...a)),
};
let Fingerprint;
let Script;
let Broken = false; // the script itself
let Others; // the other scripts in the catalog
let Deploys; // [UUID, RequestID] of every deployment sent
let Runs; // [UUID, script timeout at that moment, Elevated] of every run sent
let SEM;
let Bridge;
let Deployment;

const restore = installModuleMocks([
  { match: matchesModule('/Logger'), value: { CreateLogger: () => quiet } },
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
      Get: async (ID) => Others.find((Other) => Other.ID === ID) || current(),
      GetScripts: async () => [current(), ...Others],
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
    value: M({ HandleScriptExecutionUpdated: async () => {} }),
  },
  { match: matchesModule('/renderer-bus'), value: { PushToRenderers() {} } },
  { match: matchesModule('/app-window'), value: { hasMainWindow: () => true } },
  {
    match: matchesModule('/Modules/Server'),
    value: M({
      ExecuteBulkRequest: async (Action, Targets, Name, Options) => {
        if (Options.resetQueue) await SEM.ClearSettled();
        for (const UUID of Targets) {
          const ID = await SEM.AddInternalTaskToQueue(UUID, Name);
          Deploys.push([UUID, ID]);
        }
      },
    }),
  },
]);
test.after(() => restore());

const brokenScript = (ID) => ({ ID, Name: ID, isValid: false, ParseError: 'Invalid JSON: x' });
const current = () => (Broken ? brokenScript('s') : Script);
const script = (o = {}) => ({
  ID: 's',
  Name: 's',
  isValid: true,
  Timeout: 60000,
  Platforms: { Linux: 'r.sh' },
  CompatiblePlatforms: ['Linux'],
  ...o,
});

// A save, as the script manager reports it. The new version goes out 450 ms later.
function save(o) {
  Script = script(o);
  Fingerprint += '+';
  Broadcast.emit('ScriptsUpdated');
}
async function afterDebounce(t) {
  await flush();
  t.mock.timers.tick(450);
  await flush();
}
const answer = async (i, Err = null) => {
  await SEM.Complete(Deploys[i][1], Err);
  await flush();
};
const row = (ID) => SEM.GetExecution(ID);
const WAITING = 'Queued: waiting for script deployment';
// The Server marks a client offline or online, as ClientManager does.
function setOnline(UUID, Online) {
  Clients.get(UUID).Online = Online;
  Broadcast.emit('ClientUpdated', Clients.get(UUID));
}
const ranOn = () => Runs.map(([UUID]) => UUID);

// The Server's own part, as after a start: nothing remembered. The first look at the
// catalog deploys it to whoever is online.
function startServer() {
  Handlers.length = 0;
  // By path from dist/, with the separators of this system: Windows has backslashes.
  const Dist = path.join(__dirname, '..', 'dist');
  const Fresh = [
    path.join('main', 'deployment.js'),
    path.join('main', 'broadcast-bridge-scripts.js'),
    path.join('Modules', 'ScriptExecutionManager') + path.sep,
  ].map((Name) => path.join(Dist, Name));
  for (const K of Object.keys(require.cache)) {
    if (Fresh.some((Name) => K.startsWith(Name))) delete require.cache[K];
  }
  const Exec = require('../dist/Modules/ScriptExecutionManager/index.js');
  SEM = Exec.Manager;
  Exec.SetDispatchHandler((UUID, _RequestID, _ScriptID, Options) =>
    Runs.push([UUID, Script.Timeout, Options.Elevated])
  );
  Deployment = require('../dist/main/deployment.js');
  Bridge = require('../dist/main/broadcast-bridge-scripts.js');
  Broadcast.on('ScriptExecutionUpdated', Bridge.OnScriptExecutionUpdated);
  Broadcast.on('ScriptsUpdated', Bridge.OnScriptsUpdated);
}

test.beforeEach(async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1e12 });
  Clients.clear();
  for (const UUID of ['a', 'b']) {
    Clients.set(UUID, {
      UUID,
      OperatingSystem: 'Linux',
      Version: '3.32.1-beta06',
      Online: true,
      ScriptsFingerprint: 'fp',
      Elevation: { Available: true, Mode: 'native' },
    });
  }
  Fingerprint = 'fp';
  Broken = false;
  Others = [];
  Script = script();
  Deploys = [];
  Runs = [];
  startServer();
  // The catalog as it was at startup, already on both clients.
  Broadcast.emit('ScriptsUpdated');
  await afterDebounce(t);
  for (const [, ID] of Deploys) await SEM.Complete(ID, null);
  t.mock.timers.tick(1000);
  await flush();
  Deploys.length = 0;
});

test('a run with no deployment due starts at once', async () => {
  await SEM.AddToQueue('a', 's');
  assert.deepEqual(ranOn(), ['a']);
});

test('a run right after a save starts once the new version is on the client', async (t) => {
  save({ Timeout: 5000 });
  const ID = await SEM.AddToQueue('a', 's');
  assert.deepEqual(Runs, [], 'before anything was sent');
  await afterDebounce(t);
  assert.deepEqual(
    Deploys.map(([UUID]) => UUID),
    ['a', 'b']
  );
  assert.deepEqual(Runs, [], 'while the client is getting it');
  const Waiting = await row(ID);
  assert.equal(Waiting.Status, 'Pending');
  assert.equal(Waiting.StatusText, WAITING, 'the row says what it waits for');
  await answer(0);
  assert.deepEqual(ranOn(), ['a']);
  assert.equal((await row(ID)).Status, 'Pending');
  assert.equal((await row(ID)).StatusText, 'Pending', 'sent: it no longer says it waits');
  // Its own time limit counts from here, not from when it was asked for.
  t.mock.timers.tick(4999);
  assert.equal((await row(ID)).Status, 'Pending');
  t.mock.timers.tick(1);
  assert.match((await row(ID)).Error, /timed out after 5000ms/);
});

test('one slow client does not hold a run on another, not even after a second save', async (t) => {
  save();
  await SEM.AddToQueue('a', 's');
  await SEM.AddToQueue('b', 's');
  await afterDebounce(t);
  await answer(1);
  assert.deepEqual(ranOn(), ['b']);
  await SEM.Complete((await SEM.GetAllExecutions()).filter((E) => !E.Internal)[1].RequestID, null);
  t.mock.timers.tick(200);
  await flush();
  save();
  await SEM.AddToQueue('b', 's');
  await afterDebounce(t);
  assert.deepEqual(ranOn(), ['b']);
  assert.equal(Deploys.at(-1)[0], 'b', 'b got the second one while a is still busy');
  await answer(Deploys.length - 1);
  assert.deepEqual(ranOn(), ['b', 'b']);
});

test('a run waits for its deployment as long as that takes, and so does one queued behind it', async (t) => {
  save();
  const First = await SEM.AddToQueue('a', 's');
  const Second = await SEM.AddToQueue('a', 's');
  await afterDebounce(t);
  // Well past the deployment's own 15 seconds, and the 30 a run used to be given.
  for (const Seconds of [29, 1, 30, 540]) {
    t.mock.timers.tick(Seconds * 1000);
    await flush();
    for (const ID of [First, Second]) {
      assert.equal((await row(ID)).Status, 'Pending', 'given up on while the client is getting it');
      assert.equal((await row(ID)).StatusText, WAITING);
    }
  }
  assert.deepEqual(Runs, []);
  // Ten minutes on the client answers: the first is sent, the second waits its turn.
  await answer(0);
  assert.deepEqual(ranOn(), ['a']);
  assert.equal((await row(Second)).StatusText, 'Queued', 'it waits for the first now');
  await SEM.Complete(First, null);
  assert.deepEqual(ranOn(), ['a', 'a']);
});

test('a deployment that is answered after its own time limit still lets the run start', async (t) => {
  save();
  await SEM.AddToQueue('a', 's');
  await afterDebounce(t);
  t.mock.timers.tick(20000);
  await flush();
  await SEM.ClearSettled();
  await answer(0);
  assert.deepEqual(ranOn(), ['a']);
});

test('a run is not started when the deployment it waits for fails', async (t) => {
  save();
  const ID = await SEM.AddToQueue('a', 's');
  await afterDebounce(t);
  await answer(0, 'disk full');
  assert.deepEqual(Runs, []);
  assert.equal(
    (await row(ID)).Error,
    'Not started: the latest version of the scripts could not be deployed to this client (disk full)'
  );
});

test('another script with a broken Script.json does not hold a run back', async (t) => {
  save();
  Others = [brokenScript('Bad')];
  const ID = await SEM.AddToQueue('a', 's');
  await afterDebounce(t);
  assert.deepEqual(Runs, []);
  await answer(0);
  assert.deepEqual(ranOn(), ['a'], 'everything but the broken script arrived');
  assert.equal((await row(ID)).Status, 'Pending');
  // And the deployment does not count as failed: the next run starts at once.
  await SEM.Complete(ID, null);
  await SEM.AddToQueue('a', 's');
  await flush();
  assert.deepEqual(ranOn(), ['a', 'a']);
  assert.equal(deploysTo('a'), 1);
});

test('the operator is told which script was left out of the deployment and why', async (t) => {
  save();
  Others = [brokenScript('Bad')];
  await afterDebounce(t);
  await answer(0);
  const LeftOut =
    'Left out: Bad/Script.json is broken (Invalid JSON: x). All other scripts were deployed.';
  assert.deepEqual(
    [(await row(Deploys[0][1])).Status, (await row(Deploys[0][1])).Error],
    ['Failed', LeftOut]
  );
  // A client that answers twice does not take the message away.
  await answer(0);
  assert.equal((await row(Deploys[0][1])).Error, LeftOut);
  // Nor does an answer after the time limit leave it out.
  t.mock.timers.tick(20000);
  await flush();
  await answer(1);
  assert.equal((await row(Deploys[1][1])).Error, LeftOut);
  // Once nothing is broken, the next one is simply a success.
  Others = [];
  save();
  await afterDebounce(t);
  await answer(2);
  assert.equal((await row(Deploys[2][1])).Status, 'Completed');
});

test('a run of the broken script is refused at once, naming the file', async (t) => {
  const Reason = 'Not started: s/Script.json is broken (Invalid JSON: x)';
  save();
  const Waiting = await SEM.AddToQueue('a', 's');
  Broken = true;
  const ID = await SEM.AddToQueue('a', 's');
  assert.equal((await row(ID)).Error, Reason);
  // Also the one that was already waiting when the file broke.
  await afterDebounce(t);
  await answer(0);
  await answer(1);
  assert.equal((await row(Waiting)).Error, Reason);
  assert.deepEqual(Runs, []);
});

test('a run that waits ends the moment its client goes offline, and does not start when it is back', async (t) => {
  save();
  const Held = await SEM.AddToQueue('a', 's');
  const Other = await SEM.AddToQueue('b', 's');
  await afterDebounce(t);
  setOnline('a', false);
  assert.equal((await row(Held)).Status, 'Failed', 'left waiting for a client that is gone');
  assert.equal((await row(Held)).Error, 'Client is offline');
  assert.equal((await row(Other)).Status, 'Pending', "that is one client's matter");
  const Late = await SEM.AddToQueue('a', 's');
  assert.equal((await row(Late)).Error, 'Client is offline');
  // Minutes later the machine is back and gets its scripts: nothing starts on it.
  t.mock.timers.tick(300000);
  await flush();
  t.mock.timers.tick(200);
  await flush();
  setOnline('a', true);
  await Deployment.TriggerScriptDeployment(['a'], 'client-online');
  assert.equal(deploysTo('a'), 2);
  await answer(2);
  await answer(0);
  assert.deepEqual(ranOn(), [], 'a run started on a machine that came back');
  assert.equal((await row(Held)).Error, 'Client is offline');
  await answer(1);
  assert.deepEqual(ranOn(), ['b']);
});

test('a run that waits ends when its client is deleted, or another show is opened', async (t) => {
  save();
  const Deleted = await SEM.AddToQueue('a', 's');
  const Kept = await SEM.AddToQueue('b', 's');
  await afterDebounce(t);
  Broadcast.emit('ClientDeleted', 'a');
  assert.equal((await row(Deleted)).Error, 'Not started: the client was deleted');
  assert.equal((await row(Kept)).Status, 'Pending');
  Broadcast.emit('ClientListLoaded', ['b']);
  assert.equal((await row(Kept)).Error, 'Not started: another show file was opened');
  await answer(0);
  await answer(1);
  assert.deepEqual(Runs, []);
});

test('a client going offline does not end a run that waits for its turn, not for a deployment', async () => {
  const First = await SEM.AddToQueue('a', 's');
  const Second = await SEM.AddToQueue('a', 's');
  setOnline('a', false);
  assert.equal((await row(Second)).Status, 'Pending');
  // As before: it is looked at when the one before it ends.
  await SEM.Complete(First, null);
  assert.equal((await row(Second)).Error, 'Client is offline');
});

test('a save that changes nothing holds nothing back', async () => {
  Broadcast.emit('ScriptsUpdated');
  await SEM.AddToQueue('a', 's');
  await flush();
  assert.deepEqual(ranOn(), ['a']);
  assert.deepEqual(Deploys, []);
});

test('a run queued before a save goes out as the script is now', async (t) => {
  const First = await SEM.AddToQueue('a', 's');
  await SEM.AddToQueue('a', 's');
  save({ Elevated: true });
  await afterDebounce(t);
  await answer(0);
  await SEM.Complete(First, null);
  assert.deepEqual(Runs[1], ['a', 60000, true]);
});

test('a deployment lost with the connection fails the run that waited for it', async (t) => {
  save();
  const ID = await SEM.AddToQueue('a', 's');
  await afterDebounce(t);
  t.mock.timers.tick(5000);
  await SEM.ForgetLostDeployment('a', Date.now());
  assert.equal((await row(ID)).Status, 'Pending', 'its task is still open: it is sent again');
  t.mock.timers.tick(15000);
  await flush();
  await SEM.ForgetLostDeployment('a', Date.now());
  assert.match((await row(ID)).Error, /connection to the client was lost/);
  assert.deepEqual(Runs, []);
});

// --- After a deployment that failed --------------------------------------------

/** a's client answers the deployment of a save with an error. */
async function failDeployment(t, Why = 'disk full') {
  save({ Timeout: 5000 });
  await afterDebounce(t);
  await answer(0, Why);
  await answer(1);
  t.mock.timers.tick(200);
  await flush();
  assert.equal(Deploys.length, 2);
}
const deploysTo = (UUID) => Deploys.filter(([To]) => To === UUID).length;

test('a run after a failed deployment deploys again and starts on the new version', async (t) => {
  await failDeployment(t);
  const ID = await SEM.AddToQueue('a', 's');
  await flush();
  assert.equal(deploysTo('a'), 2);
  assert.deepEqual(Runs, [], 'not with the old version');
  assert.equal((await row(ID)).Status, 'Pending');
  await answer(2);
  assert.deepEqual(ranOn(), ['a']);
  // The client has it now: the next run just runs.
  await SEM.Complete(ID, null);
  await SEM.AddToQueue('a', 's');
  await flush();
  assert.deepEqual(ranOn(), ['a', 'a']);
  assert.equal(deploysTo('a'), 2);
  // It is one client's matter.
  await SEM.AddToQueue('b', 's');
  assert.equal(deploysTo('b'), 1);
});

test('a client that keeps failing gets one deployment per run asked for, and no more', async (t) => {
  await failDeployment(t);
  for (let Try = 1; Try <= 3; Try++) {
    const ID = await SEM.AddToQueue('a', 's');
    await flush();
    assert.equal(deploysTo('a'), 1 + Try);
    await answer(Deploys.length - 1, 'still full');
    assert.match((await row(ID)).Error, /Not started: .*\(still full\)/);
    // Pressed again at once, or left alone for minutes.
    if (Try === 2) {
      t.mock.timers.tick(300000);
      await flush();
      assert.equal(deploysTo('a'), 1 + Try);
    }
  }
  // Asked for together, they share one.
  await SEM.AddToQueue('a', 's');
  await SEM.AddToQueue('a', 's');
  await flush();
  assert.equal(deploysTo('a'), 5);
  assert.deepEqual(Runs, []);
});

test('the run after a failed deployment waits for the new one as long as that takes', async (t) => {
  await failDeployment(t);
  const ID = await SEM.AddToQueue('a', 's');
  await flush();
  t.mock.timers.tick(300000);
  await flush();
  assert.equal((await row(ID)).Status, 'Pending');
  assert.equal((await row(ID)).StatusText, WAITING);
  // That one is still open: another run waits for it instead of sending one on top.
  await SEM.AddToQueue('a', 's');
  await flush();
  assert.equal(deploysTo('a'), 2);
  await answer(2);
  assert.deepEqual(ranOn(), ['a']);
  await SEM.Complete(ID, null);
  assert.deepEqual(ranOn(), ['a', 'a']);
});

test('a script that was already queued does not run on the old version either', async (t) => {
  const First = await SEM.AddToQueue('a', 's');
  const Second = await SEM.AddToQueue('a', 's');
  await failDeployment(t);
  await SEM.Complete(First, null);
  assert.match((await row(Second)).Error, /Not started: .*\(disk full\)/);
  assert.deepEqual(ranOn(), ['a']);
});

test('Deploy Scripts by hand clears it once it succeeds', async (t) => {
  await failDeployment(t);
  await Deployment.TriggerScriptDeployment(['a'], 'manual-request');
  await answer(2, 'disk full');
  t.mock.timers.tick(200);
  await flush();
  await Deployment.TriggerScriptDeployment(['a'], 'manual-request');
  await answer(3);
  await SEM.AddToQueue('a', 's');
  await flush();
  assert.deepEqual(ranOn(), ['a']);
  assert.equal(deploysTo('a'), 3, 'the run needed none of its own');
});

test('a client that comes back gets its deployment, which clears it', async (t) => {
  await failDeployment(t);
  Clients.get('a').Online = false;
  const Off = await SEM.AddToQueue('a', 's');
  await flush();
  assert.equal((await row(Off)).Error, 'Client is offline');
  assert.equal(deploysTo('a'), 1, 'nothing is sent to a client that is offline');
  Clients.get('a').Online = true;
  // Even if what it reports looks current: the last deployment did not end well.
  Clients.get('a').ScriptsFingerprint = Fingerprint;
  await Deployment.TriggerScriptDeployment(['a'], 'client-online');
  await flush();
  assert.equal(deploysTo('a'), 2);
  await answer(2);
  await SEM.AddToQueue('a', 's');
  await flush();
  assert.deepEqual(ranOn(), ['a']);
  assert.equal(deploysTo('a'), 2);
});

test('a Server restart does not leave a client blocked', async (t) => {
  await failDeployment(t);
  startServer();
  Deploys.length = 0;
  for (const Client of Clients.values()) Client.Online = false;
  Broadcast.emit('ScriptsUpdated'); // the catalog is read at startup
  await afterDebounce(t);
  assert.deepEqual(Deploys, []);
  // The client connects, still with the old version, and is deployed to.
  Clients.get('a').Online = true;
  await Deployment.TriggerScriptDeployment(['a'], 'client-online');
  await SEM.AddToQueue('a', 's');
  assert.deepEqual(Runs, []);
  await answer(0);
  assert.deepEqual(ranOn(), ['a']);
  // One that already has the current version is not deployed to, and just runs.
  Clients.get('b').Online = true;
  Clients.get('b').ScriptsFingerprint = Fingerprint;
  await Deployment.TriggerScriptDeployment(['b'], 'client-online');
  await SEM.AddToQueue('b', 's');
  await flush();
  assert.deepEqual(ranOn(), ['a', 'b']);
  assert.equal(deploysTo('b'), 0);
});

test('a mended Script.json is deployed, and the script runs once it has arrived', async (t) => {
  save();
  Broken = true;
  await afterDebounce(t);
  await answer(0);
  assert.match((await row(await SEM.AddToQueue('a', 's'))).Error, /broken/);
  assert.equal(deploysTo('a'), 1, 'asking for it is no reason to deploy again');
  Broken = false;
  save();
  await SEM.AddToQueue('a', 's');
  await afterDebounce(t);
  assert.deepEqual(Runs, []);
  await answer(2);
  assert.deepEqual(ranOn(), ['a']);
});

// --- Only the script whose own files did not arrive ------------------------------

const NOT_FETCHED =
  'Failed to download locked.dat from https://10.0.0.5:3000/s/locked.dat: 500 Internal Server Error';
const refusedFor = (What, Why) =>
  `Not started: the latest version of ${What} could not be deployed to this client (${Why})`;
const withAnotherScript = () => (Others = [script({ ID: 't', Name: 't' })]);

test('after a deployment that failed on one script, another script runs at once', async (t) => {
  withAnotherScript();
  await failDeployment(t, NOT_FETCHED);
  await SEM.AddToQueue('a', 't');
  await flush();
  assert.deepEqual(ranOn(), ['a'], 'held back for a file of another script');
  assert.equal(deploysTo('a'), 1, 'and it is no reason to deploy again');
});

test('the script whose file did not arrive deploys again first, and is refused with what failed for it', async (t) => {
  withAnotherScript();
  await failDeployment(t, NOT_FETCHED);
  const ID = await SEM.AddToQueue('a', 's');
  await flush();
  assert.equal(deploysTo('a'), 2);
  assert.deepEqual(Runs, []);
  await answer(2, NOT_FETCHED);
  assert.equal((await row(ID)).Error, refusedFor('this script', NOT_FETCHED));
  // Once the file can be fetched, the next run brings it and starts.
  await SEM.AddToQueue('a', 's');
  await flush();
  assert.equal(deploysTo('a'), 3);
  await answer(3);
  assert.deepEqual(ranOn(), ['a']);
});

test('a run that waited is refused only if its own script did not arrive', async (t) => {
  withAnotherScript();
  save();
  const Fine = await SEM.AddToQueue('a', 't');
  const Stopped = await SEM.AddToQueue('a', 's');
  await afterDebounce(t);
  await answer(
    0,
    `Failed to deploy u/x.bin: EACCES: permission denied, open 'x.bin'; ${NOT_FETCHED}`
  );
  assert.deepEqual(ranOn(), ['a'], 'the script that did arrive was held back');
  assert.equal((await row(Fine)).Status, 'Pending');
  await SEM.Complete(Fine, null);
  // Of the two failures, the one that is about this script.
  assert.equal((await row(Stopped)).Error, refusedFor('this script', NOT_FETCHED));
  assert.deepEqual(ranOn(), ['a']);
});

test('many files of one script that did not arrive hold back that script only', async (t) => {
  withAnotherScript();
  save();
  const Fine = await SEM.AddToQueue('a', 't');
  const Stopped = await SEM.AddToQueue('a', 's');
  await afterDebounce(t);
  // 20 files in use on a Windows client: more than is kept and shown of an answer.
  const InUse = (i) =>
    `Failed to deploy s/bin/library-${i}.dll: EBUSY: resource busy or locked, open ` +
    `'C:\\Users\\op\\AppData\\Roaming\\ShowTrakClient\\Scripts\\s\\bin\\library-${i}.dll'`;
  const Whole = Array.from({ length: 20 }, (_, i) => InUse(i)).join('; ');
  const Kept = Whole.slice(0, 2048);
  assert.ok(Kept.length < Whole.length, 'the answer fits what is kept: nothing to guard');
  await SEM.Complete(Deploys[0][1], Kept, Whole);
  await flush();
  assert.deepEqual(ranOn(), ['a'], 'the script that did arrive was held back');
  assert.equal((await row(Fine)).Status, 'Pending');
  await SEM.Complete(Fine, null);
  const Refused = (await row(Stopped)).Error;
  assert.ok(Refused.startsWith(refusedFor('this script', InUse(0)).slice(0, -1)), Refused);
  assert.match(Refused, /; and 1[0-9] more\)$/);
  assert.deepEqual(ranOn(), ['a']);
});

const CUT_OFF = Array.from({ length: 60 }, (_, i) => `Failed to deploy x${i}/a.bin: EACCES: denied`)
  .join('; ')
  .slice(0, 2048);
for (const [What, Why] of Object.entries({
  'the connection was lost': 'the connection to the client was lost',
  'the client was not online': 'Client is not online',
  'the client names no file': 'Failed to deploy scripts',
  'part of the answer is not understood': `${NOT_FETCHED}; something a later client says`,
  'the answer was cut off': CUT_OFF,
})) {
  test(`a failed deployment counts for every script when ${What}`, async (t) => {
    withAnotherScript();
    await failDeployment(t, Why);
    const ID = await SEM.AddToQueue('a', 't');
    await flush();
    assert.deepEqual(Runs, [], 'it may be the script whose files did not arrive');
    assert.equal(deploysTo('a'), 2, 'the run asks for one more deployment first');
    await answer(2, Why);
    assert.equal((await row(ID)).Error, refusedFor('the scripts', Why));
  });
}

// --- Clients from before 3.32.1-beta05 -----------------------------------------
// They cannot fetch a file with "#" or "%" in its name, so such a script fails every
// deployment to them. With Server 3.37.0 their runs went ahead all the same.

const ODD_NAME =
  'Failed to download cue #1.txt from http://10.0.0.5:3000/s/cue #1.txt: 404 Not Found';

for (const Version of ['3.31.0', '3.32.0-beta.9', '3.32.1-beta04', 'X.X.X', '', undefined]) {
  test(`a client on version ${JSON.stringify(Version)} runs whatever became of its deployment`, async (t) => {
    Clients.get('a').Version = Version;
    await failDeployment(t, ODD_NAME);
    await SEM.AddToQueue('a', 's');
    await flush();
    assert.deepEqual(ranOn(), ['a'], 'refused, or held back for another deployment');
    assert.equal(deploysTo('a'), 1, 'a run is no reason to deploy to it again');
  });
}

for (const Version of ['3.32.1-beta05', '3.32.1-beta06', '3.32.1', '3.33.0-beta01']) {
  test(`a client on version ${Version} does not run a script that did not arrive`, async (t) => {
    Clients.get('a').Version = Version;
    await failDeployment(t, NOT_FETCHED);
    const ID = await SEM.AddToQueue('a', 's');
    await flush();
    assert.equal(deploysTo('a'), 2);
    await answer(2, NOT_FETCHED);
    assert.equal((await row(ID)).Error, refusedFor('this script', NOT_FETCHED));
    assert.deepEqual(Runs, []);
  });
}

test('an older client still waits for a deployment under way, and runs when that has ended, failed or not', async (t) => {
  Clients.get('a').Version = '3.31.0';
  save();
  const ID = await SEM.AddToQueue('a', 's');
  await afterDebounce(t);
  t.mock.timers.tick(120000);
  await flush();
  assert.equal((await row(ID)).StatusText, WAITING);
  assert.deepEqual(Runs, []);
  await answer(0, ODD_NAME);
  assert.deepEqual(ranOn(), ['a']);
});
