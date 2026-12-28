// Running a command until its own process has ended (main process).
//
// child_process.execFile, which did this before, answers when the command's
// OUTPUT has closed. A program the command started inherits that output and
// holds it open for as long as it runs (`start "" app.exe` in a batch file,
// `app &` in a shell script), so a script that started the show and exited was
// still being waited for until the show itself was closed. A run here ends when
// the command's own process has ended: at once when its output closes with it,
// which is every command that leaves nothing running, and a moment after the
// exit when something still holds that output open.
//
// The Client runs a dispatched script the same way
// (Modules/ScriptManager/run.ts there). Everything else is as execFile had it:
// no time limit, the same limit on output, and its words for a failure.
import { spawn } from 'child_process';

/**
 * How long a run waits for its output to close once the command's own process
 * has ended, before it ends with what that process's exit code says.
 *
 * The wait is not time the output needs: what a process wrote before it ended
 * has been read by the time Node reports the exit. It is the margin the Client
 * gives a script it runs, for the same reason (its run.ts has the
 * measurements). Only a run whose output is still held open pays it, and such a
 * run used to wait for as long as whatever held it was running.
 */
const EXIT_GRACE_MS = 250;

/** execFile's own limit on what a command may write, for a run that names none. */
const DEFAULT_MAX_BUFFER = 1024 * 1024;

interface CommandOptions {
  /** The folder the command runs in. */
  cwd?: string;
  /** Keep a console window from opening on Windows. */
  windowsHide?: boolean;
  /** Windows: the arguments are quoted already, and go to the command as they are. */
  windowsVerbatimArguments?: boolean;
  /** The most the command may write to stdout, and to stderr, in bytes. */
  maxBuffer?: number;
}

/** How a run ended. */
interface CommandRun {
  /** It did not start, did not exit 0, or wrote more than it may. */
  Failed: boolean;
  /** Why it failed, in the words execFile had for it. Empty when it worked. */
  Message: string;
  /** What the command wrote before the run ended. */
  StdOut: string;
  StdErr: string;
  /**
   * The run ended on the exit, with its output still held open by something
   * the command started.
   */
  OutputHeld: boolean;
}

/** How a command's own process ended: its exit code, or the signal that stopped it. */
interface CommandEnd {
  Code: number | null;
  Signal: NodeJS.Signals | null;
}

type OutputName = 'stdout' | 'stderr';

// Calls `Then` once what a process wrote before it ended has had its chance to
// arrive (see EXIT_GRACE_MS), and answers how to call that off.
//
// A timer alone would not do. It runs before anything is read, so one that
// came due while this app was busy with something else would end the run
// ahead of output that had been waiting to be read all along. `Then` is
// therefore called one turn of the event loop after the timer, which is a turn
// in which everything that has arrived is read first.
function afterExitGrace(Then: () => void): () => void {
  let Turn: NodeJS.Immediate | null = null;
  const Timer = setTimeout(() => {
    Turn = setImmediate(Then);
  }, EXIT_GRACE_MS);
  return () => {
    clearTimeout(Timer);
    if (Turn) clearImmediate(Turn);
  };
}

// Run `command` and answer how it ended. Never rejects once the command has
// been asked to start: a command that cannot be started is a failed run.
function runToExit(
  command: string,
  args: string[],
  options: CommandOptions = {}
): Promise<CommandRun> {
  return new Promise((resolve) => {
    const MaxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
    const Child = spawn(command, args, {
      cwd: options.cwd,
      windowsHide: options.windowsHide === true,
      windowsVerbatimArguments: options.windowsVerbatimArguments === true,
    });

    const Output: Record<OutputName, string> = { stdout: '', stderr: '' };
    const Written: Record<OutputName, number> = { stdout: 0, stderr: 0 };
    // Exactly one result per run, whichever of close / exit / error / too much
    // output gets there first.
    let Settled = false;
    // How the command's own process ended, once it has. That is the run's
    // result from then on: only its output is still waited for, briefly.
    let Ended: CommandEnd | null = null;
    let StopWaitingForOutput: (() => void) | null = null;

    const Settle = (Failed: boolean, Message: string, OutputHeld: boolean): void => {
      if (Settled) return;
      Settled = true;
      if (StopWaitingForOutput) StopWaitingForOutput();
      resolve({ Failed, Message, StdOut: Output.stdout, StdErr: Output.stderr, OutputHeld });
    };
    // The run's result, from how the command's process ended.
    const Conclude = (End: CommandEnd, OutputHeld: boolean): void => {
      if (End.Code === 0 && End.Signal === null) return Settle(false, '', OutputHeld);
      Settle(true, `Command failed: ${[command, ...args].join(' ')}\n${Output.stderr}`, OutputHeld);
    };

    // Collects what the command writes while its run is going.
    //
    // Output keeps being READ after the run has ended, but is thrown away. A
    // program the command started can inherit these pipes and outlive it; if
    // they were no longer read it would block the moment it wrote, and closing
    // them would end most programs on the spot (a write to a closed pipe
    // does). Either can take down the very show the script started.
    const Collect = (Name: OutputName): void => {
      const Stream = Child[Name];
      // Text, as execFile read it: a character that arrives in two pieces is
      // put together.
      Stream.setEncoding('utf8');
      Stream.on('data', (Text: string) => {
        if (Settled) return;
        const Room = MaxBuffer - Written[Name];
        const Length = Buffer.byteLength(Text, 'utf8');
        if (Length <= Room) {
          Written[Name] += Length;
          Output[Name] += Text;
          return;
        }
        Output[Name] += Text.slice(0, Room);
        Written[Name] = MaxBuffer;
        // Its process has ended by itself: the result is how it ended, and
        // what something it started writes after that is not the run's.
        if (Ended) return Conclude(Ended, true);
        // A command that writes more than it may has failed and is stopped,
        // as before. Only the process started here is told to stop, and its
        // output stays open (execFile closed it).
        Settle(true, `${Name} maxBuffer length exceeded`, false);
        try {
          Child.kill();
        } catch {
          // It has gone in the meantime.
        }
      });
    };
    Collect('stdout');
    Collect('stderr');

    // The command could not be started (the interpreter is missing, say).
    Child.on('error', (Err: Error) => {
      if (Settled) return;
      if (Ended) return Conclude(Ended, false);
      Settle(true, Err.message, false);
    });

    // The process has ended and nothing holds its output open any more: the
    // usual end of a run, and all of its output is in.
    Child.on('close', (Code, Signal) => Conclude({ Code, Signal }, false));

    // The process has ended. Unless 'close' comes first, the run ends a moment
    // from now with what the exit code says: something the command started may
    // hold its output open, and 'close' waits for that too. Nothing is
    // stopped.
    Child.on('exit', (Code, Signal) => {
      if (Settled || Ended) return;
      const End: CommandEnd = { Code, Signal };
      Ended = End;
      StopWaitingForOutput = afterExitGrace(() => Conclude(End, true));
    });
  });
}

export { runToExit };
