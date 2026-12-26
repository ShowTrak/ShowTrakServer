// A local script that starts a program and exits has worked - for real.
//
// This is what show scripts are for: a batch file that does
// `start "" "C:\Program Files\App\app.exe"`, a shell script that does `app &`.
// The program inherits the script's output and holds it open for as long as it
// runs, and a run that waited for that output to close did not answer until
// the program was closed: "Run locally" was still waiting hours after the
// script had exited 0. (local-script-ends-with-its-process.test.js has every
// order of events, with a stand-in process.)
//
// Here the scripts and the program are real, on every system the tests run
// on: a .sh run by /bin/sh on macOS and Linux, a .bat run by cmd.exe on
// Windows. Checked each time:
//
//   - the run ends about when the script does, with what the script's exit
//     code says;
//   - the program is still running afterwards;
//   - told to, it then writes more than a pipe can hold to the output it
//     inherited, and gets all of it written: so that output is still open and
//     still being read. Closed, it would end the program on the spot (a write
//     to a closed pipe stops most programs); left unread, the write would
//     never finish;
//   - none of that is logged as the script's output;
//   - told to, the program ends by itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { loadWithMocks } = require('../test-support/load-with-mocks');

const MODULE_PATH = path.join(__dirname, '..', 'dist', 'main', 'local-scripts.js');
const WINDOWS = process.platform === 'win32';
const FILE = WINDOWS ? 'run.bat' : 'run.sh';

// What "about when the script does" allows on a slow machine: the script
// itself takes a fraction of a second, and its output is waited for a quarter
// of one. A run that waits for the program it started is still going long
// after this (the program stays for up to a minute).
const PROMPT_MS = 5_000;
// What the program writes later, to each of the two streams: more than a pipe
// holds on any system (a few hundred KB at the very most).
const WRITTEN_LATER = 10 * 2 ** 16;
const WAIT_MS = 15_000;

// The program a Windows batch file starts: node, running this. It records its
// process id, writes when `write-now` appears, and ends when `release` does.
// After half a minute it gives up, so a failed test leaves nothing running
// for long.
const PROGRAM_JS = `
const fs = require('fs');
const Block = 'x'.repeat(${WRITTEN_LATER}) + '\\n';
const failed = (Err) => fs.writeFileSync('write-failed', String((Err && Err.message) || Err));
const when = (File, Then) => {
  const Timer = setInterval(() => {
    if (!fs.existsSync(File)) return;
    clearInterval(Timer);
    Then();
  }, 20);
};
setTimeout(() => process.exit(9), 30000).unref();
process.stdout.on('error', failed);
process.stderr.on('error', failed);
fs.writeFileSync('started.pid', String(process.pid));
when('write-now', () => {
  let Left = 2;
  const written = (Err) => {
    if (Err) failed(Err);
    else if (--Left === 0) fs.writeFileSync('wrote', 'yes');
  };
  process.stdout.write(Block, written);
  process.stderr.write(Block, written);
});
when('release', () => {
  fs.writeFileSync('ended', 'yes');
  process.exit(0);
});
`;

/**
 * The script for this system. It starts the program, says so, and exits with
 * `code` (after `said` on stderr, if any).
 *
 * macOS and Linux: the program is a part of the script itself, left running in
 * the background, and does its own writing (printf is the shell's own). A
 * write to a closed pipe ends it without a word (SIGPIPE), as it does most
 * programs.
 *
 * Windows: `start` and node. With /b the program shares the batch file's
 * hidden console and writes to the output the batch file was given; without it
 * (`ownConsole`) the program gets a console of its own, as with a plain
 * `start "" app.exe`, and still inherits the pipes behind that output.
 */
function scriptFor({ code = 0, said = '', ownConsole = false } = {}) {
  if (WINDOWS) {
    return [
      '@echo off',
      `start "" ${ownConsole ? '' : '/b '}"${process.execPath}" program.js`,
      'echo show started',
      said ? `echo ${said} 1>&2` : 'rem nothing to say',
      `exit /b ${code}`,
      '',
    ].join('\r\n');
  }
  return [
    '#!/bin/sh',
    '(',
    // Ten characters, doubled sixteen times: WRITTEN_LATER of them.
    '  block=xxxxxxxxxx',
    '  doubled=0',
    '  while [ "$doubled" -lt 16 ]; do block="$block$block"; doubled=$((doubled + 1)); done',
    '  tries=0',
    '  until [ -f write-now ] || [ "$tries" -ge 300 ]; do sleep 0.1; tries=$((tries + 1)); done',
    `  printf '%s\\n' "$block"`,
    `  printf '%s\\n' "$block" >&2`,
    '  echo yes > wrote',
    '  tries=0',
    '  until [ -f release ] || [ "$tries" -ge 300 ]; do sleep 0.1; tries=$((tries + 1)); done',
    '  echo yes > ended',
    ') &',
    'echo $! > started.pid',
    'echo show started',
    said ? `echo "${said}" >&2` : ': nothing to say',
    `exit ${code}`,
    '',
  ].join('\n');
}

function isAlive(Pid) {
  try {
    process.kill(Pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(Check, What, Ms = WAIT_MS) {
  const Deadline = Date.now() + Ms;
  while (!Check()) {
    if (Date.now() > Deadline) throw new Error(`Timed out waiting for ${What}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * The local-script helpers, a folder holding the script that starts the
 * program, and what a run writes to the log.
 */
function setup(t, script) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-started-local-'));
  const Files = { [FILE]: scriptFor(script), ...(WINDOWS ? { 'program.js': PROGRAM_JS } : {}) };
  for (const [Name, Content] of Object.entries(Files)) {
    fs.writeFileSync(path.join(folder, Name), Content, 'utf8');
  }
  t.after(() => {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const logged = [];
  const Say = (...Parts) => logged.push(Parts.join(' '));
  const Mod = loadWithMocks(MODULE_PATH, {
    '../Modules/Logger': {
      CreateLogger: () => ({ log: Say, success: Say, warn: Say, error: Say, info: Say }),
    },
  });
  return { Mod, folder, logged };
}

/**
 * Run the script and follow the program it started to its end. Answers what
 * the run answered. `writes: false` for a program whose own output is not the
 * script's (see `ownConsole`).
 */
async function runAndFollow({ Mod, folder, logged }, { writes = true } = {}) {
  const at = (Name) => path.join(folder, Name);
  const exists = (Name) => fs.existsSync(at(Name));
  let Pid = 0;
  let Running = null;
  try {
    // The run has no time limit of its own, so it is given one here: a run
    // that waits for the program would otherwise hold this test for as long
    // as the program stays.
    let TooLong = null;
    Running = Mod.runLocalScriptFile(at(FILE));
    const result = await Promise.race([
      Running,
      new Promise((_, reject) => {
        TooLong = setTimeout(
          () =>
            reject(
              new Error(
                `the run had not ended ${PROMPT_MS} ms after it began: it is waiting for the program the script started`
              )
            ),
          PROMPT_MS
        );
      }),
    ]).finally(() => clearTimeout(TooLong));

    await waitFor(
      () => exists('started.pid') && fs.readFileSync(at('started.pid'), 'utf8').trim(),
      'the program to say it is running'
    );
    Pid = Number(fs.readFileSync(at('started.pid'), 'utf8'));
    assert.equal(isAlive(Pid), true, 'the program the script started was stopped with it');

    const Logged = logged.slice();
    if (writes) {
      fs.writeFileSync(at('write-now'), '');
      await waitFor(
        () => exists('wrote') || exists('write-failed') || !isAlive(Pid),
        'the program to have written to the output it inherited'
      );
      const WriteError = exists('write-failed')
        ? fs.readFileSync(at('write-failed'), 'utf8')
        : null;
      assert.equal(WriteError, null, 'the program could not write to the output it inherited');
      assert.equal(exists('wrote'), true, 'the program was ended by writing to its output');
      assert.equal(isAlive(Pid), true, 'the program did not survive writing to its output');
      assert.deepEqual(logged, Logged, 'what the program wrote was logged as the script’s output');
    }

    fs.writeFileSync(at('release'), '');
    await waitFor(() => exists('ended'), 'the program to end by itself');
    await waitFor(() => !isAlive(Pid), 'the program to have gone');
    return result;
  } finally {
    // Whatever went wrong, nothing is left running: it is told to get on and
    // end, and stopped if it does not.
    fs.writeFileSync(at('write-now'), '');
    fs.writeFileSync(at('release'), '');
    if (!Pid && exists('started.pid')) Pid = Number(fs.readFileSync(at('started.pid'), 'utf8'));
    if (Pid) {
      await waitFor(() => !isAlive(Pid), 'the program to have gone', 5000).catch(() => {
        try {
          process.kill(Pid, 'SIGKILL');
        } catch {
          // Gone in the meantime.
        }
      });
    }
    // A run that was still waiting for the program ends now that it has gone.
    if (Running) await Running.catch(() => {});
  }
}

/** What a run that failed without a word on stderr answers: the command, as before. */
function commandFailed(Mod, folder) {
  const Launcher = Mod.resolveLocalScriptLauncher(path.join(folder, FILE));
  return `Command failed: ${[Launcher.command, ...Launcher.args].join(' ')}\n`;
}

test('a script that starts a program and exits 0 has worked, about when it exits', async (t) => {
  const Setup = setup(t);
  assert.equal(await runAndFollow(Setup), null);
  assert.deepEqual(Setup.logged, [
    `Local script completed: ${path.join(Setup.folder, FILE)}`,
    `Local script ended; something it started still has its output open: ${path.join(Setup.folder, FILE)}`,
    'Local script output: show started',
  ]);
});

test('one that exits with a failure code has failed with it', async (t) => {
  const Said = setup(t, { code: 3, said: 'QLab workspace not found' });
  assert.equal(await runAndFollow(Said), 'QLab workspace not found');

  const Silent = setup(t, { code: 4 });
  assert.equal(await runAndFollow(Silent), commandFailed(Silent.Mod, Silent.folder));
});

test(
  'a batch file whose `start` gives the program a console of its own has worked too',
  { skip: WINDOWS ? false : 'a batch file and `start`: Windows only' },
  async (t) => {
    // The plain `start "" app.exe`. The program writes to its own console, not
    // to the batch file's output, but inherits the pipes behind that output
    // all the same: that is what the run went on waiting for.
    const Setup = setup(t, { ownConsole: true });
    assert.equal(await runAndFollow(Setup, { writes: false }), null);
    assert.equal(Setup.logged.at(-1), 'Local script output: show started');
  }
);
