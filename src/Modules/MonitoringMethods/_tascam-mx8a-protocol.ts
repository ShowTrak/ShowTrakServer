// The MX-8A's control protocol: CR+LF terminated lines, the replies that answer
// a command among the NOTIFY and METER lines the unit pushes, and `OK GET
// Key:Value` parsing. Also RunMxSession, one logged-in connection, which the
// probe, the live levels and the actions all use.
import { StringDecoder } from 'string_decoder';
import { ReplyQueue, RunTcpSession } from './_tcp-session';
import { SessionEnded } from './_dsp-console-shared';
import { KIND_LABEL, type ChannelKind, type MxConfig } from './_tascam-mx8a-settings';
import { LiveKey, MarkUnanswered } from './_tascam-mx8a-unit';

// Replies are at most 1024 bytes a line; anything this large is not the unit.
const MAX_BUFFERED_CHARS = 64_000;
// Meters arrive at least every 250 ms and the renew is answered every 10 s, so
// this much silence means the unit has stopped answering.
const LIVE_IDLE_MS = 25_000;

// --- Pure protocol helpers -----------------------------------------------------

const LINE_END_RE = /\r\n|\r|\n/g;

// Lines the unit pushes on its own, never an answer to a command.
function IsPushed(Line: string): boolean {
  return /^(NOTIFY|METER)\b/i.test(Line);
}

/**
 * A predicate for ReplyQueue: how many leading characters end with the first
 * line that answers a command, skipping blank lines and pushed NOTIFY / METER
 * lines. Null while no such line has arrived.
 */
export function NextReplyLine(Buffered: string): number | null {
  const Re = new RegExp(LINE_END_RE.source, 'g');
  let Start = 0;
  let Match: RegExpExecArray | null;
  while ((Match = Re.exec(Buffered))) {
    const Line = Buffered.slice(Start, Match.index).trim();
    Start = Match.index + Match[0].length;
    if (Line && !IsPushed(Line)) return Start;
  }
  return null;
}

// The answering line out of what NextReplyLine consumed.
function ReplyLine(Consumed: string): string {
  const Lines = Consumed.split(LINE_END_RE)
    .map((L) => L.trim())
    .filter((L) => L && !IsPushed(L));
  return Lines[Lines.length - 1] || '';
}

// Space-separated parameters, keeping a "quoted name" with spaces in it whole.
export function SplitParams(Text: string): string[] {
  const Out: string[] = [];
  let Current = '';
  let Quoted = false;
  for (const Ch of Text) {
    if (Ch === '"') Quoted = !Quoted;
    if (Ch === ' ' && !Quoted) {
      if (Current) Out.push(Current);
      Current = '';
    } else {
      Current += Ch;
    }
  }
  if (Current) Out.push(Current);
  return Out;
}

export interface ParsedReply {
  Type: 'GET' | 'SET';
  // Key → value as sent, quotes removed. `ERR<n>` marks a key the unit refused.
  Values: Record<string, string>;
}

/**
 * `OK GET Key:Value ...` / `OK SET [Key:ERR<n> ...]`. The spec's own error example
 * also shows the reply without the leading OK (`GET Key:ERR1`), and one GET
 * example answered `OK SET`, so both are accepted. Null for anything else,
 * including `NG ...` (command not recognised).
 */
export function ParseReply(Line: string): ParsedReply | null {
  const Match = /^(?:OK\s+)?(GET|SET)(?:\s+(.*))?$/i.exec(Line.trim());
  if (!Match) return null;
  const Values: Record<string, string> = {};
  for (const Param of SplitParams(Match[2] || '')) {
    const Colon = Param.indexOf(':');
    if (Colon <= 0) continue;
    const Key = Param.slice(0, Colon).toUpperCase();
    if (Key === 'CID') continue;
    let Value = Param.slice(Colon + 1);
    if (Value.length >= 2 && Value.startsWith('"') && Value.endsWith('"')) {
      Value = Value.slice(1, -1);
    }
    Values[Key] = Value;
  }
  return { Type: (Match[1] as string).toUpperCase() as 'GET' | 'SET', Values };
}

export function IsError(Value: string | undefined): boolean {
  return Value != null && /^ERR\d*$/i.test(Value);
}

// What an ERR code means, per the spec's Command errors section.
export function DescribeError(Value: string): string {
  const Code = Value.toUpperCase();
  if (Code === 'ERR1') return 'not available on this unit';
  if (Code === 'ERR2') return 'value refused';
  return Code;
}

export function OnOff(Value: string | undefined): boolean | null {
  if (Value == null) return null;
  const Upper = Value.toUpperCase();
  if (Upper === 'ON') return true;
  if (Upper === 'OFF') return false;
  return null;
}

export function Text(Value: string | undefined): string | null {
  return Value == null || Value === '' || IsError(Value) ? null : Value;
}

// `V1.00B0010` → `1.00 (build 0010)`; anything else as sent.
export function FormatFirmware(Value: string | null): string | null {
  if (!Value) return null;
  const Match = /^V(\d+(?:\.\d+)*)B(\d+)$/i.exec(Value);
  return Match ? `${Match[1]} (build ${Match[2]})` : Value;
}

export function ChannelLabel(Reading: {
  Kind: ChannelKind;
  Channel: number;
  Name?: string | null;
}): string {
  const Base = `${KIND_LABEL[Reading.Kind]} ${Reading.Channel}`;
  return Reading.Name ? `${Base} (${Reading.Name})` : Base;
}

// --- Session --------------------------------------------------------------------

export class UnexpectedReply extends Error {}

export type LoginState = 'ok' | 'busy' | 'refused' | 'unexpected';

/**
 * Connect and log in, then hand over to OnLogin. Settles with whatever OnLogin
 * or one of the ending paths returns; the session is always closed when it does.
 */
interface MxSessionSpec<R> {
  Config: MxConfig;
  // Stay open for as long as OnLogin runs: no overall deadline, and an idle
  // timeout that only a unit gone quiet for LIVE_IDLE_MS trips.
  Persistent?: boolean;
  // A line the unit pushed on its own (NOTIFY / METER). Never fed to a reply.
  OnPushed?(Line: string): void;
  // Called once connecting has begun, with a way to end the session early.
  OnStart?(Cancel: () => void): void;
  // The unit accepted the connection.
  OnOpen?(): void;
  // Logged in, or turned away; the caller decides what each means for its result.
  OnLogin(State: LoginState, Reply: string, Ask: (Command: string) => Promise<string>): Promise<R>;
  // Ending early. `Spoke` is whether the unit sent anything at all.
  OnEnded(Kind: 'timeout' | 'close', Spoke: boolean): R;
  OnError(Message: string): R;
}

export function RunMxSession<R>(Spec: MxSessionSpec<R>): Promise<R> {
  const BudgetMs = Math.max(500, Spec.Config.TimeoutMs | 0);
  const Queue = new ReplyQueue(MAX_BUFFERED_CHARS);
  const Decoder = new StringDecoder('utf8');
  let Partial = '';
  let BytesSeen = 0;
  let Cancel: (() => void) | null = null;
  let CancelRequested = false;
  // When the command still waiting for its answer was sent.
  let AskedAt: number | null = null;

  const Running = RunTcpSession<R>({
    Address: Spec.Config.Address,
    Port: Spec.Config.Port,
    IdleMs: Spec.Persistent ? Math.max(BudgetMs, LIVE_IDLE_MS) : BudgetMs,
    ...(Spec.Persistent ? {} : { DeadlineMs: BudgetMs }),
    NoDelay: true,
    OnSettle: () => {
      if (AskedAt != null && performance.now() - AskedAt >= Math.min(1000, BudgetMs / 2)) {
        MarkUnanswered(LiveKey(Spec.Config));
      }
      Queue.FailPending(new SessionEnded('session ended'));
    },
    OnData: (Chunk, Session) => {
      BytesSeen += Chunk.length;
      // Whole lines only: pushed ones go to OnPushed, so a stream of meter lines
      // never piles up in front of the next reply.
      const Lines = (Partial + Decoder.write(Chunk).replace(/\0/g, '')).split(LINE_END_RE);
      Partial = Lines.pop() || '';
      for (const Raw of Lines) {
        const Line = Raw.trim();
        if (!Line) continue;
        if (IsPushed(Line)) {
          if (Spec.OnPushed) Spec.OnPushed(Line);
        } else if (!Queue.Feed(`${Line}\r\n`)) {
          Session.Finish(Spec.OnError('The unit sent an oversized reply'));
          return;
        }
      }
      if (Partial.length > MAX_BUFFERED_CHARS) {
        Session.Finish(Spec.OnError('The unit sent an oversized reply'));
      }
    },
    OnTimeout: () => Spec.OnEnded('timeout', BytesSeen > 0),
    OnError: (Message) => Spec.OnError(Message),
    OnClose: () => Spec.OnEnded('close', BytesSeen > 0),
    OnConnect: (Session) => {
      if (Spec.OnOpen) Spec.OnOpen();
      Cancel = () => Session.Finish(Spec.OnError('Cancelled'));
      if (CancelRequested) {
        Cancel();
        return;
      }
      const Ask = async (Command: string): Promise<string> => {
        if (Session.Settled) throw new SessionEnded('session ended');
        AskedAt = performance.now();
        Session.Socket.write(`${Command}\r\n`);
        const Line = ReplyLine(await Queue.Next(NextReplyLine));
        AskedAt = null;
        return Line;
      };
      void (async () => {
        try {
          const Prompt = await Ask('');
          let State: LoginState;
          let Reply = Prompt;
          if (/already connected/i.test(Prompt)) State = 'busy';
          else if (/login successful/i.test(Prompt)) State = 'ok';
          else if (/enter password/i.test(Prompt)) {
            Reply = await Ask(Spec.Config.Password);
            State = /login successful/i.test(Reply) ? 'ok' : 'refused';
          } else State = 'unexpected';
          Session.Finish(await Spec.OnLogin(State, Reply, Ask));
        } catch (Err) {
          if (Err instanceof SessionEnded) return; // already settled by timeout/close
          Session.Finish(Spec.OnError(Err instanceof Error ? Err.message : String(Err)));
        }
      })();
    },
  });
  // Cancelled before the connect completes: the session ends as soon as it does
  // (or when the connect fails).
  if (Spec.OnStart) {
    Spec.OnStart(() => {
      CancelRequested = true;
      if (Cancel) Cancel();
    });
  }
  return Running;
}

// One GET for the keys, read as Key → value.
export async function GetValues(
  Ask: (Command: string) => Promise<string>,
  Keys: string[]
): Promise<Record<string, string>> {
  const Line = await Ask(`GET ${Keys.join(' ')}`);
  const Parsed = ParseReply(Line);
  if (!Parsed) throw new UnexpectedReply(`Unexpected reply "${Line.slice(0, 80)}"`);
  return Parsed.Values;
}
