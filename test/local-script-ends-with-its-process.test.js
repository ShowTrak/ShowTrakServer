// A local script run ends when the script's own process has ended.
//
// A run used to end only when its output had closed, and a program the script
// started inherits that output: `start "" app.exe` in a batch file, `app &` in
// a shell script. So a script that started the show and exited within a second
// was still being waited for until the show itself was closed, hours later,
// and "Run locally" never answered. What holds now:
//
//   1. THE EXIT ENDS THE RUN, a moment later, with what the exit code says:
//      success for 0, the usual failure for anything else.
//   2. NOTHING THE SCRIPT WROTE IS LOST. Output that arrives in that moment is
//      the run's, and a run whose output closes in it (every run that leaves
//      nothing running) ends there, exactly as it always has.
//   3. WHAT THE SCRIPT STARTED IS LEFT ALONE. Nothing is stopped, and the
//      output it holds is kept open and read, so it can go on writing.
//   4. THE REST IS AS IT WAS: no time limit, the same limit on output, the
//      same words for a failure.
//
// Driven here with a stand-in process, so that every order of events is tried
// on every system. local-script-started-program.test.js does it with real
// processes, and local-script-execution.test.js has how a file is launched.
//
// The command that opens a script file in the workspace's editor is run the
// same way (the last tests here): it used to be waited for until an editor it
// had started was closed.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { standInProcess } = require('../test-support/stand-in-process');

const MODULE_PATH = path.join(__dirname, '..', 'dist', 'main', 'local-scripts.js');
const RUN_TO_EXIT_PATH = path.join(__dirname, '..', 'dist', 'main', 'run-to-exit.js');
// How long a run waits for its output after the exit (EXIT_GRACE_MS).
const GRACE_MS = 250;
// What a local script may write to each of stdout and stderr.
const OUTPUT_LIMIT = 10 * 1024 * 1024;
const SCRIPT = '/s/run.sh';
const FAILED = `Command failed: /bin/sh ${SCRIPT}\n`;

const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform');
test.afterEach(() => {
  if (REAL_PLATFORM) Object.defineProperty(process, 'platform', REAL_PLATFORM);
});

// A few turns of the event loop: time for anything that is going to happen
// without a timer to have happened.
async function turns() {
  for (let Turn = 0; Turn < 5; Turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Start a run of a stand-in process. `outcome` settles with what the run
 * answered (null when it worked, why when it did not), `ended()` says whether
 * it has, `logged` is what the run wrote to the log.
 */
function start() {
  // One launcher table for the assertions, whichever system this runs on.
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  const Child = standInProcess();
  const logged = [];
  const Say = (...Parts) => logged.push(Parts.join(' '));
  const Mod = loadWithMocks(MODULE_PATH, {
    '../Modules/Logger': {
      CreateLogger: () => ({ log: Say, success: Say, warn: Say, error: Say, info: Say }),
    },
    fs: { ...require('node:fs'), chmodSync: () => {} },
    child_process: { spawn: () => Child },
  });
  let Ended = false;
  const outcome = Mod.runLocalScriptFile(SCRIPT);
  outcome.then(() => (Ended = true));
  return { Child, outcome, logged, ended: () => Ended };
}

// --- The output closes: the run ends there ------------------------------------

test('a run whose output closes ends there, as it always has', async (t) => {
  // No timer is run in this test: nothing here may need one.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Node says the process has ended and then that its output has closed. The
  // close alone is what a run went by before.
  for (const SaysExit of [true, false]) {
    const Run = start();
    Run.Child.stdout.emit('data', 'one\n');
    if (SaysExit) Run.Child.exit(0);
    // Read after the exit was reported: still the run's, until the close.
    Run.Child.stdout.emit('data', 'two\n');
    Run.Child.emit('close', 0, null);
    assert.equal(await Run.outcome, null);
    assert.deepEqual(Run.logged, [
      `Local script completed: ${SCRIPT}`,
      'Local script output: one\ntwo',
    ]);

    const Failing = start();
    Failing.Child.stderr.emit('data', 'QLab workspace not found\n');
    if (SaysExit) Failing.Child.exit(3);
    Failing.Child.emit('close', 3, null);
    assert.equal(await Failing.outcome, 'QLab workspace not found');
  }
});

test('the close settles the run once: the moment after the exit is called off', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start();
  Run.Child.exit(0);
  t.mock.timers.tick(GRACE_MS - 1);
  Run.Child.stdout.emit('data', 'all of it\n');
  Run.Child.emit('close', 0, null);
  assert.equal(await Run.outcome, null);
  // Nothing is left waiting to end it a second time.
  t.mock.timers.tick(60000);
  await turns();
  assert.deepEqual(Run.logged, [
    `Local script completed: ${SCRIPT}`,
    'Local script output: all of it',
  ]);
});

// --- The output stays open: the exit ends the run ------------------------------

test('a script that has exited 0 has worked, though its output is still held open', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start();
  Run.Child.stdout.emit('data', 'starting the show\n');
  Run.Child.exit(0);
  await turns();
  assert.equal(Run.ended(), false, 'ended at the exit, before its output could arrive');

  // Its last line, arriving just behind the exit: the run's all the same.
  Run.Child.stdout.emit('data', 'show started\n');
  t.mock.timers.tick(GRACE_MS - 1);
  await turns();
  assert.equal(Run.ended(), false);

  t.mock.timers.tick(1);
  assert.equal(await Run.outcome, null);
  assert.deepEqual(Run.logged, [
    `Local script completed: ${SCRIPT}`,
    `Local script ended; something it started still has its output open: ${SCRIPT}`,
    'Local script output: starting the show\nshow started',
  ]);
});

test('a script that never ends is waited for: a local run has no time limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start();
  Run.Child.stdout.emit('data', 'still working\n');
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  await turns();
  assert.equal(Run.ended(), false);
  assert.deepEqual(Run.Child.signals, [], 'a script that was still running was told to stop');

  Run.Child.exit(0);
  Run.Child.emit('close', 0, null);
  assert.equal(await Run.outcome, null);
});

test('a script that has exited with a failure code has failed with it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Ways = [
    [[3, null], 'QLab workspace not found\n', 'QLab workspace not found'],
    // Without a word on stderr: the command that failed, as before.
    [[3, null], '', FAILED],
    [[null, 'SIGKILL'], '', FAILED],
  ];
  for (const [[Code, Signal], Said, Expected] of Ways) {
    const Run = start();
    if (Said) Run.Child.stderr.emit('data', Said);
    Run.Child.exit(Code, Signal);
    await turns();
    assert.equal(Run.ended(), false);
    t.mock.timers.tick(GRACE_MS);
    assert.equal(await Run.outcome, Expected);
    assert.deepEqual(Run.Child.signals, [], 'a process that had ended was told to stop');
  }
});

test('output that was waiting to be read when the moment is over still counts', async (t) => {
  // The timer only says the moment is over. This app may have been busy while
  // it ran out, with output waiting to be read all the while: that is read in
  // the same turn of the event loop, before the run ends.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start();
  Run.Child.exit(2);
  t.mock.timers.tick(GRACE_MS);
  assert.equal(Run.ended(), false);
  Run.Child.stderr.emit('data', 'the reason it failed\n');
  assert.equal(await Run.outcome, 'the reason it failed');
});

test('what the script started keeps its output: open, read, and not the run’s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start();
  Run.Child.stdout.emit('data', 'from the script\n');
  Run.Child.exit(0);
  t.mock.timers.tick(GRACE_MS);
  assert.equal(await Run.outcome, null);
  const Logged = Run.logged.slice();
  assert.equal(Logged.at(-1), 'Local script output: from the script');

  // The program the script started goes on writing, for hours: far more than
  // a run may write, which is no longer the run's business.
  const Megabyte = 'x'.repeat(1024 * 1024);
  for (let Written = 0; Written <= OUTPUT_LIMIT; Written += Megabyte.length) {
    Run.Child.stdout.emit('data', Megabyte);
    Run.Child.stderr.emit('data', Megabyte);
  }
  t.mock.timers.tick(60 * 60 * 1000);
  await turns();
  assert.deepEqual(Run.logged, Logged, 'reported as the run’s output');
  // Still being read: a pipe nobody reads fills up, and whoever writes to it stops.
  assert.equal(Run.Child.stdout.listenerCount('data'), 1);
  assert.equal(Run.Child.stderr.listenerCount('data'), 1);
  assert.deepEqual(Run.Child.closed, [], 'the output it holds was closed or held back');
  assert.deepEqual(Run.Child.signals, [], 'something was told to stop');

  // Hours later the show ends, and its output closes: not a second result.
  Run.Child.emit('close', 0, null);
  await turns();
  assert.deepEqual(Run.logged, Logged);
});

// --- What has not changed -------------------------------------------------------

test('output is read as text, whole characters at a time', () => {
  // A character can arrive in two pieces. Node puts it together when the
  // stream is given its encoding, which is how execFile read it too.
  const Run = start();
  assert.deepEqual(Run.Child.encodings, ['stdout:utf8', 'stderr:utf8']);
  Run.Child.play();
  return Run.outcome;
});

test('a script may write as much as before, and one that writes more is stopped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Megabyte = 'x'.repeat(1024 * 1024);

  // Exactly the limit, on both streams: still a run that worked.
  const Chatty = start();
  for (let Written = 0; Written < OUTPUT_LIMIT; Written += Megabyte.length) {
    Chatty.Child.stdout.emit('data', Megabyte);
    Chatty.Child.stderr.emit('data', Megabyte);
  }
  Chatty.Child.play();
  assert.equal(await Chatty.outcome, null);
  assert.deepEqual(Chatty.Child.signals, []);

  // One character more, while it is still running: stopped, and failed with
  // the words it always failed with.
  for (const Name of ['stdout', 'stderr']) {
    const Run = start();
    for (let Written = 0; Written < OUTPUT_LIMIT; Written += Megabyte.length) {
      Run.Child[Name].emit('data', Megabyte);
    }
    await turns();
    assert.equal(Run.ended(), false);
    Run.Child[Name].emit('data', '!');
    const Outcome = await Run.outcome;
    if (Name === 'stdout') assert.equal(Outcome, 'stdout maxBuffer length exceeded');
    // What it wrote to stderr is the reason, as for any failed run: all that
    // was kept of it, and no more than was allowed.
    else assert.equal(Outcome.length, OUTPUT_LIMIT);
    assert.deepEqual(Run.Child.signals, ['SIGTERM'], 'only the script itself is told to stop');
    // Its output is not closed with it: something it started may be writing.
    assert.deepEqual(Run.Child.closed, []);
    assert.equal(Run.Child[Name].listenerCount('data'), 1);

    // It goes when told to. That is not a second result.
    Run.Child.exit(null, 'SIGTERM');
    Run.Child.emit('close', null, 'SIGTERM');
    t.mock.timers.tick(5000);
    await turns();
    assert.deepEqual(Run.Child.signals, ['SIGTERM']);
  }
});

test('a script that has ended is not failed for what something it started writes', async (t) => {
  // The moment after the exit is for the script's own last lines. A program it
  // started may fill it with more than a run may write: the script has ended,
  // and how it ended is the result.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Megabyte = 'x'.repeat(1024 * 1024);
  for (const [Code, Expected] of [
    [0, null],
    [5, FAILED],
  ]) {
    const Run = start();
    Run.Child.exit(Code);
    for (let Written = 0; Written <= OUTPUT_LIMIT; Written += Megabyte.length) {
      Run.Child.stdout.emit('data', Megabyte);
    }
    assert.equal(await Run.outcome, Expected);
    assert.deepEqual(Run.Child.signals, [], 'a process that had ended was told to stop');
    assert.deepEqual(Run.Child.closed, []);
  }
});

test('a script that cannot be started has failed with why', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Missing = start();
  Missing.Child.emit('error', new Error('spawn /bin/sh ENOENT'));
  // Node reports the output of a process that never started as closed, too.
  Missing.Child.emit('close', -2, null);
  assert.equal(await Missing.outcome, 'spawn /bin/sh ENOENT');

  // An error reported once the script has ended changes nothing: how it ended
  // is already known.
  const Worked = start();
  Worked.Child.exit(0);
  Worked.Child.emit('error', new Error('kill EPERM'));
  assert.equal(await Worked.outcome, null);

  const Failed = start();
  Failed.Child.exit(7);
  Failed.Child.emit('error', new Error('kill EPERM'));
  assert.equal(await Failed.outcome, FAILED);
});

// --- The command that opens a file in an editor ---------------------------------

/** Start `code -g /s/run.sh` as a stand-in process, as Scripts:OpenFile does. */
function open() {
  const Child = standInProcess();
  const started = [];
  const { runToExit } = loadWithMocks(RUN_TO_EXIT_PATH, {
    child_process: {
      spawn: (Command, Args, Options) => {
        started.push({ Command, Args, Options });
        return Child;
      },
    },
  });
  return { Child, started, outcome: runToExit('code', ['-g', SCRIPT]) };
}

test('a command has worked when it has exited 0, though an editor holds its output', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = open();
  // Started as execFile started it: in this app's own folder, and with nothing
  // asked of Windows about its console.
  assert.deepEqual(Run.started, [
    {
      Command: 'code',
      Args: ['-g', SCRIPT],
      Options: { cwd: undefined, windowsHide: false, windowsVerbatimArguments: false },
    },
  ]);
  Run.Child.exit(0);
  t.mock.timers.tick(GRACE_MS);
  assert.deepEqual(await Run.outcome, {
    Failed: false,
    Message: '',
    StdOut: '',
    StdErr: '',
    OutputHeld: true,
  });
  assert.deepEqual(Run.Child.signals, []);
  assert.deepEqual(Run.Child.closed, []);

  const Missing = open();
  Missing.Child.stderr.emit('data', "'code' is not recognized\n");
  Missing.Child.exit(1);
  Missing.Child.emit('close', 1, null);
  assert.deepEqual(await Missing.outcome, {
    Failed: true,
    Message: `Command failed: code -g ${SCRIPT}\n'code' is not recognized\n`,
    StdOut: '',
    StdErr: "'code' is not recognized\n",
    OutputHeld: false,
  });
});

test('a command that names no limit may write 1 MB, as before', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Megabyte = 'x'.repeat(1024 * 1024);
  const Within = open();
  Within.Child.stdout.emit('data', Megabyte);
  Within.Child.play();
  assert.equal((await Within.outcome).Failed, false);

  const Over = open();
  Over.Child.stdout.emit('data', Megabyte);
  Over.Child.stdout.emit('data', '!');
  const Outcome = await Over.outcome;
  assert.equal(Outcome.Failed, true);
  assert.equal(Outcome.Message, 'stdout maxBuffer length exceeded');
  assert.equal(Outcome.StdOut.length, Megabyte.length);
  assert.deepEqual(Over.Child.signals, ['SIGTERM']);
  assert.deepEqual(Over.Child.closed, []);
});
