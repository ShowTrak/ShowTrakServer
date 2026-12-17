// Talking to one projector for the PJLink family (./_pjlink-shared): a session
// (greeting, auth, then one command at a time over one connection), queued
// behind any other session to the same projector, and the two things the family
// does with one: read the status snapshot and send a SET command.
import { ReplyQueue, RunTcpSession } from './_tcp-session';
import {
  BuildAuthDigest,
  BuildCommand,
  BuildSetCommand,
  LastNonBlankLine,
  NormalizeInputCode,
  ParseErrToken,
  ParseErst,
  ParseGreeting,
  ParseInputList,
  ParseLamps,
  ParsePower,
  ParseResponseLine,
  ReadNonBlankLine,
  type ErstStatus,
  type LampReading,
  type PJLinkErr,
} from './_pjlink-protocol';

// --- One-connection status snapshot ------------------------------------------

export interface PJLinkSnapshot {
  Reachable: boolean;
  Error?: string;
  // Authentication failed (or a password is required but none is configured):
  // still Reachable:false, but callers surface a password-specific error.
  AuthFailed?: boolean;
  LatencyMs?: number;
  Class: string | null;
  Power: number | null;
  PowerErr: PJLinkErr | null;
  Erst: ErstStatus | null;
  ErstErr: PJLinkErr | null;
  Lamps: LampReading[] | null;
  LampErr: PJLinkErr | null;
  Input: string | null;
  InputErr: PJLinkErr | null;
  // Input codes the projector reports as available (INST), or null when it
  // would not say. Drives the Set Input control's choices.
  Inputs: string[] | null;
  Mute: string | null;
  Name: string | null;
  Manufacturer: string | null;
  Model: string | null;
}

const EMPTY_SNAPSHOT: Omit<PJLinkSnapshot, 'Reachable' | 'Error' | 'AuthFailed'> = {
  Class: null,
  Power: null,
  PowerErr: null,
  Erst: null,
  ErstErr: null,
  Lamps: null,
  LampErr: null,
  Input: null,
  InputErr: null,
  Inputs: null,
  Mute: null,
  Name: null,
  Manufacturer: null,
  Model: null,
};

// Everything the family needs, fetched over ONE connection. All commands are
// Class 1 and sent sequentially (PJLink allows one outstanding command at a
// time); ERR tokens are recorded per command, never fatal.
//
// INST rides along so the control panel can offer the input sources THIS
// projector reports instead of asking the operator to guess a two-character
// code. It is mandatory Class 1, so a device that will not answer it replies
// ERR1 like any other unsupported command.
const SNAPSHOT_COMMANDS = [
  'POWR',
  'ERST',
  'LAMP',
  'INPT',
  'INST',
  'AVMT',
  'CLSS',
  'NAME',
  'INF1',
  'INF2',
];

// --- Session plumbing --------------------------------------------------------

// Thrown from inside a session body so an ERRA aborts the whole session with the
// AuthFailed flag set, rather than being mistaken for an ordinary failure.
class PJLinkAuthError extends Error {}

// Send one command and await its single reply line. A null `Param` builds a
// query (`%1POWR ?`); a string builds a set (`%1POWR 1`). The auth digest is
// attached to the first command of the session automatically.
export type PJLinkSend = (Command: string, Param?: string | null, Class?: 1 | 2) => Promise<string>;

export type SessionOutcome<T> =
  { Ok: true; Value: T; LatencyMs: number } | { Ok: false; Error: string; AuthFailed?: boolean };

// Connect, read the greeting, authenticate if asked, then hand a sequential
// `Send` to the caller's body and tear the socket down the moment it settles.
//
// Both the status snapshot and the control commands run through here, so the
// greeting/auth/framing rules, and the prompt close that matters to
// single-session projectors, exist exactly once.
async function OpenProjectorSession<T>(
  Address: string,
  Port: number,
  Password: string,
  TimeoutMs: number,
  Body: (Send: PJLinkSend) => Promise<T>
): Promise<SessionOutcome<T>> {
  // Whole-session budget. The socket's own timeout is only an IDLE timeout; it
  // resets on every data event, so across the sequential round trips a
  // slow-but-trickling device could keep the session alive far beyond
  // TimeoutMs. The absolute deadline caps the total.
  const BudgetMs = Math.max(500, TimeoutMs | 0);
  const Replies = new ReplyQueue(1_000_000);
  const Failed = (Error0: string, AuthFailed?: boolean): SessionOutcome<T> => ({
    Ok: false,
    Error: Error0,
    ...(AuthFailed ? { AuthFailed: true } : {}),
  });

  // Settling also destroys the socket at once, which matters here: many
  // projectors accept a single PJLink session.
  return RunTcpSession<SessionOutcome<T>>({
    Address,
    Port,
    IdleMs: BudgetMs,
    DeadlineMs: BudgetMs,
    NoDelay: true,
    OnSettle: () => Replies.FailPending(new Error('session ended')),
    OnData: (Chunk, Session) => {
      if (!Replies.Feed(Chunk.toString('utf8'))) Session.Finish(Failed('Reply too large'));
    },
    OnTimeout: (_Session, Kind) =>
      Failed(
        Kind === 'deadline'
          ? `PJLink probe exceeded ${BudgetMs}ms`
          : `No reply from projector after ${TimeoutMs}ms`
      ),
    OnError: (Message) => Failed(Message),
    OnClose: () => Failed('Connection closed before reply'),
    OnConnect: (Session) => {
      // Await the next non-empty line, optionally sending a command first.
      const NextLine = async (Payload: Buffer | null): Promise<string> => {
        const Reply = Replies.Next(ReadNonBlankLine);
        if (Payload) {
          try {
            Session.Socket.write(Payload);
          } catch (Err) {
            Replies.FailPending(Err instanceof Error ? Err : new Error(String(Err)));
          }
        }
        return LastNonBlankLine(await Reply);
      };

      void (async () => {
        try {
          // The projector speaks first.
          const Greeting = ParseGreeting(await NextLine(null));
          if (!Greeting) {
            Session.Finish(Failed('Not a PJLink service (unexpected greeting)'));
            return;
          }

          let Digest: string | null = null;
          if (Greeting.Auth) {
            if (!Password) {
              // Bail without sending anything: a wrong digest can trip
              // auth-lockout timers on some brands.
              Session.Finish(Failed('Projector requires a PJLink password', true));
              return;
            }
            Digest = BuildAuthDigest(Greeting.Seed, Password);
          }

          // The digest belongs to the first command only, so Send consumes it.
          const Send: PJLinkSend = (Command, Param = null, Class = 1) => {
            const Payload =
              Param == null
                ? BuildCommand(Command, Digest)
                : BuildSetCommand(Command, Param, Digest, Class);
            Digest = null;
            return NextLine(Payload);
          };

          const Value = await Body(Send);
          Session.Finish({ Ok: true, Value, LatencyMs: Date.now() - Session.StartedAt });
        } catch (Err) {
          if (Err instanceof PJLinkAuthError) {
            Session.Finish(Failed(Err.message, true));
            return;
          }
          Session.Finish(Failed(Err instanceof Error ? Err.message : String(Err)));
        }
      })();
    },
  });
}

// --- Per-projector serialization ---------------------------------------------

// Many projectors accept exactly ONE PJLink session at a time and refuse (or
// reset) a second connection. The snapshot cache already collapses identical
// checks, but two checks configured with different passwords or timeouts hash to
// different cache keys (and a control command is never cached at all), so
// nothing otherwise stops two sockets racing at the same projector.
//
// Every socket this module opens therefore queues behind the previous one for
// the same address:port. Each queued operation carries its own absolute
// deadline, so the chain always drains.
const PROJECTOR_LOCKS = new Map<string, Promise<unknown>>();

function ProjectorLockKey(Address: string, Port: number): string {
  return `${String(Address || '')
    .trim()
    .toLowerCase()}|${Port}`;
}

async function WithProjectorLock<T>(
  Address: string,
  Port: number,
  Work: () => Promise<T>
): Promise<T> {
  const Key = ProjectorLockKey(Address, Port);
  const Previous = PROJECTOR_LOCKS.get(Key) || Promise.resolve();
  // `.catch` rather than `.then`: a failed predecessor must not poison the
  // queue, it only has to have FINISHED.
  const Current = Previous.catch(() => undefined).then(Work);
  PROJECTOR_LOCKS.set(Key, Current);
  try {
    return await Current;
  } finally {
    // Only the tail clears the entry, so releasing a lock mid-queue cannot let a
    // new arrival jump ahead of the operations already waiting behind it.
    if (PROJECTOR_LOCKS.get(Key) === Current) PROJECTOR_LOCKS.delete(Key);
  }
}

export async function QueryProjectorStatus(
  Address: string,
  Port: number,
  Password: string,
  TimeoutMs: number
): Promise<PJLinkSnapshot> {
  const Outcome = await WithProjectorLock(Address, Port, () =>
    OpenProjectorSession(Address, Port, Password, TimeoutMs, async (Send) => {
      const Values: Record<string, string> = {};
      const Errors: Record<string, PJLinkErr | null> = {};
      for (const Command of SNAPSHOT_COMMANDS) {
        const Parsed = ParseResponseLine(await Send(Command));
        if (Parsed && Parsed.Kind === 'auth-fail') {
          throw new PJLinkAuthError('Authentication failed (ERRA): check the PJLink password');
        }
        // Tolerate replies for a different command (out-of-spec devices) by
        // recording them under their own echoed command name.
        if (Parsed && Parsed.Kind === 'reply') {
          const Err = ParseErrToken(Parsed.Value);
          if (Err) Errors[Parsed.Command] = Err;
          else Values[Parsed.Command] = Parsed.Value;
        }
      }
      return { Values, Errors };
    })
  );

  if (!Outcome.Ok) {
    return {
      Reachable: false,
      Error: Outcome.Error,
      ...(Outcome.AuthFailed ? { AuthFailed: true } : {}),
      ...EMPTY_SNAPSHOT,
    };
  }

  const { Values, Errors } = Outcome.Value;
  return {
    Reachable: true,
    LatencyMs: Outcome.LatencyMs,
    Class: Values.CLSS != null ? Values.CLSS.trim() : null,
    Power: Values.POWR != null ? ParsePower(Values.POWR) : null,
    PowerErr: Errors.POWR || null,
    Erst: Values.ERST != null ? ParseErst(Values.ERST) : null,
    ErstErr: Errors.ERST || null,
    Lamps: Values.LAMP != null ? ParseLamps(Values.LAMP) : null,
    LampErr: Errors.LAMP || null,
    Input: Values.INPT != null ? NormalizeInputCode(Values.INPT) : null,
    InputErr: Errors.INPT || null,
    Inputs: Values.INST != null ? ParseInputList(Values.INST) : null,
    Mute: Values.AVMT != null ? Values.AVMT.trim() : null,
    Name: Values.NAME != null ? Values.NAME : null,
    Manufacturer: Values.INF1 != null ? Values.INF1 : null,
    Model: Values.INF2 != null ? Values.INF2 : null,
  };
}

// --- Control commands --------------------------------------------------------

// What each error token means in reply to a SET command, phrased for an operator
// rather than a protocol reader. ERR1 on a set is the projector saying it has no
// such feature; ERR2 that it rejected the value (an input the device does not
// have); ERR3 that it is mid-transition (warming up, cooling down or in standby),
// which is both the one an operator hits most often and the one a bare code
// explains worst.
const SET_ERROR_REASONS: Record<PJLinkErr, string> = {
  ERR1: 'the projector does not support this command',
  ERR2: 'the projector rejected that value',
  ERR3: 'the projector is busy (warming up, cooling down, or in standby)',
  ERR4: 'the projector reports a hardware failure',
};

export interface PJLinkCommandOutcome {
  Success: boolean;
  Error?: string;
  AuthFailed?: boolean;
}

// Send a single PJLink SET command (`%1POWR 1`) and interpret the reply.
//
// Anything that is not an error token counts as accepted: the spec's success
// token is `OK`, but devices exist that echo the value back instead, and
// reporting a projector that did as it was told as a failure would be worse than
// the reverse.
export async function SendProjectorCommand(
  Address: string,
  Port: number,
  Password: string,
  TimeoutMs: number,
  Command: string,
  Param: string,
  Class: 1 | 2 = 1
): Promise<PJLinkCommandOutcome> {
  const Outcome = await WithProjectorLock(Address, Port, () =>
    OpenProjectorSession(
      Address,
      Port,
      Password,
      TimeoutMs,
      async (Send): Promise<PJLinkCommandOutcome> => {
        const Line = await Send(Command, Param, Class);
        const Parsed = ParseResponseLine(Line);
        if (Parsed && Parsed.Kind === 'auth-fail') {
          throw new PJLinkAuthError('Authentication failed (ERRA): check the PJLink password');
        }
        if (!Parsed || Parsed.Kind !== 'reply') {
          return { Success: false, Error: `Unexpected reply from projector: ${Line}` };
        }
        const Err = ParseErrToken(Parsed.Value);
        if (Err) return { Success: false, Error: `${Err}: ${SET_ERROR_REASONS[Err]}` };
        return { Success: true };
      }
    )
  );

  if (!Outcome.Ok) {
    return {
      Success: false,
      Error: Outcome.Error,
      ...(Outcome.AuthFailed ? { AuthFailed: true } : {}),
    };
  }
  return Outcome.Value;
}
