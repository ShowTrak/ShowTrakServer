// QRC framing and the pure readers for what a Q-SYS Core sends: NUL-terminated
// JSON-RPC frames, its error codes, StatusGet / EngineStatus and Control.Get
// results, and the value matching behind control assertions. Also QrcChannel,
// one connection's request bookkeeping, shared by the probe and the actions.
import { StringDecoder } from 'string_decoder';
import type net from 'net';
import { SessionEnded } from './_dsp-console-shared';

// The largest single reply expected is Component.GetComponents on a big design
// (every Named Component with its Properties). An unterminated frame past this
// is not a Core.
const MAX_BUFFERED_CHARS = 8_000_000;

// --- Pure protocol helpers ---------------------------------------------------

// Split NUL-terminated frames off the front of the receive buffer. Rest is the
// incomplete tail still arriving. Whitespace around a frame is tolerated.
export function SplitFrames(Buffered: string): { Frames: string[]; Rest: string } {
  const Parts = Buffered.split('\0');
  const Rest = Parts.pop() ?? '';
  return { Frames: Parts.map((Part) => Part.trim()).filter(Boolean), Rest };
}

export interface QrcError {
  Code: number | null;
  Message: string;
}

// The QRC error table, used when a Core sends a code without a message.
const ERROR_MESSAGES: Record<number, string> = {
  [-32700]: 'Parse error',
  [-32600]: 'Invalid request',
  [-32601]: 'Method not found',
  [-32602]: 'Invalid params',
  [-32603]: 'Server error',
  [-32604]: 'Core is on Standby',
  2: 'Invalid Page Request ID',
  3: 'Bad Page Request',
  4: 'Missing file',
  5: 'Change Groups exhausted',
  6: 'Unknown change group',
  7: 'Unknown component name',
  8: 'Unknown control',
  9: 'Illegal mixer channel index',
  10: 'Logon required',
};

// QRC's documented codes this method acts on.
export const ERR_UNKNOWN_COMPONENT = 7;
export const ERR_UNKNOWN_CONTROL = 8;
export const ERR_LOGON_REQUIRED = 10;
export const ERR_STANDBY = -32604;

// Device JSON is untrusted: every conversion below reads primitives only, by
// typeof, so an object where a string or number belongs (or one with a hostile
// toString / valueOf) becomes null instead of throwing.
export const NUMBER_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;

export function PrimString(Value: unknown): string | null {
  if (typeof Value === 'string') return Value;
  if (typeof Value === 'number' || typeof Value === 'boolean') return String(Value);
  return null;
}

export function PrimNumber(Value: unknown): number | null {
  if (typeof Value === 'number') return Number.isFinite(Value) ? Value : null;
  if (typeof Value === 'string' && NUMBER_RE.test(Value.trim())) return Number(Value.trim());
  return null;
}

function PrimBool(Value: unknown): boolean | null {
  if (typeof Value === 'boolean') return Value;
  if (typeof Value === 'number') return Value !== 0;
  return null;
}

// A control Value as reported, or undefined when it is not a primitive.
function PrimValue(Value: unknown): string | number | boolean | undefined {
  return typeof Value === 'string' || typeof Value === 'number' || typeof Value === 'boolean'
    ? Value
    : undefined;
}

export function ParseError(Value: unknown): QrcError {
  const Obj = Value && typeof Value === 'object' ? (Value as Record<string, unknown>) : {};
  const Code = PrimNumber(Obj.code);
  const HasCode = Code != null;
  const Message =
    typeof Obj.message === 'string' && Obj.message.trim()
      ? Obj.message.trim()
      : HasCode && ERROR_MESSAGES[Code]
        ? ERROR_MESSAGES[Code]
        : 'Error';
  return { Code, Message };
}

export function DescribeError(Err: QrcError): string {
  return Err.Code == null ? Err.Message : `${Err.Message} (${Err.Code})`;
}

const STATUS_LABELS: Record<number, string> = {
  0: 'OK',
  1: 'Compromised',
  2: 'Fault',
  3: 'Unknown',
  4: 'Missing',
  5: 'Initializing',
};

export function StatusLabel(Code: number | null): string {
  if (Code == null) return 'Unknown';
  return STATUS_LABELS[Code] || `Code ${Code}`;
}

export interface CoreStatus {
  Platform: string | null;
  State: string | null;
  DesignName: string | null;
  DesignCode: string | null;
  IsRedundant: boolean | null;
  IsEmulator: boolean | null;
  StatusCode: number | null;
  StatusString: string | null;
}

// Read a StatusGet result (or EngineStatus params, which carry the same fields
// minus Platform and Status). Null when it is not shaped like either.
export function ParseCoreStatus(Value: unknown): CoreStatus | null {
  if (!Value || typeof Value !== 'object' || Array.isArray(Value)) return null;
  const Obj = Value as Record<string, unknown>;
  if (typeof Obj.State !== 'string' && typeof Obj.Platform !== 'string') return null;
  const Status =
    Obj.Status && typeof Obj.Status === 'object' ? (Obj.Status as Record<string, unknown>) : null;
  return {
    Platform: PrimString(Obj.Platform),
    State: PrimString(Obj.State),
    DesignName: PrimString(Obj.DesignName),
    DesignCode: PrimString(Obj.DesignCode),
    IsRedundant: PrimBool(Obj.IsRedundant),
    IsEmulator: PrimBool(Obj.IsEmulator),
    StatusCode: Status ? PrimNumber(Status.Code) : null,
    StatusString: Status ? PrimString(Status.String) : null,
  };
}

export interface ControlReading {
  Name: string;
  Found: boolean;
  Value?: string | number | boolean;
  String?: string | null;
  // Why the control could not be read (e.g. "Unknown control (8)").
  Error?: string;
}

// Map a Control.Get result array back onto the requested names. A requested
// name the Core left out of its answer is "not found" rather than silently
// passing.
export function ParseControlResult(Names: string[], Result: unknown): ControlReading[] {
  const ByName = new Map<string, Record<string, unknown>>();
  if (Array.isArray(Result)) {
    for (const Entry of Result) {
      if (
        Entry &&
        typeof Entry === 'object' &&
        typeof (Entry as { Name?: unknown }).Name === 'string'
      ) {
        ByName.set((Entry as { Name: string }).Name, Entry as Record<string, unknown>);
      }
    }
  }
  return Names.map((Name) => {
    const Entry = ByName.get(Name);
    if (!Entry) return { Name, Found: false, Error: 'Not returned by the Core' };
    return {
      Name,
      Found: true,
      Value: PrimValue(Entry.Value),
      String: typeof Entry.String === 'string' ? Entry.String : null,
    };
  });
}

// Expected values that mean a boolean state. A toggle such as a mute reports
// its Value as JSON true/false in the QRC examples but as 0/1 from many Cores,
// with a String of "muted" / "unmuted", so `MainMute=false` must match all of
// false, 0 and 0.0.
const TRUE_WORDS = new Set(['true', 'on', 'yes']);
const FALSE_WORDS = new Set(['false', 'off', 'no']);

function ExpectedBool(Want: string): boolean | null {
  const Lower = Want.toLowerCase();
  if (TRUE_WORDS.has(Lower)) return true;
  if (FALSE_WORDS.has(Lower)) return false;
  return null;
}

// Does one reported representation equal the expectation? Booleans and the
// boolean words compare by truth (a number is true when non-zero), numbers
// compare numerically (Q-SYS reports gains as floats such as -5.9999995), and
// everything else as trimmed, case-insensitive text.
export function OneMatches(
  Expected: string,
  Actual: string | number | boolean | null | undefined
): boolean {
  if (Actual == null) return false;
  const Want = Expected.trim();
  if (typeof Actual === 'boolean') {
    const Lower = Want.toLowerCase();
    if (Lower === '1') return Actual;
    if (Lower === '0') return !Actual;
    const Bool = ExpectedBool(Want);
    return Bool != null && Bool === Actual;
  }
  if (typeof Actual === 'number') {
    // Only the words get truth semantics; "1" / "0" stay numeric so a gain of
    // 0.5 never passes for MainGain=1.
    const Bool = ExpectedBool(Want);
    if (Bool != null) return Bool === (Actual !== 0);
  }
  const Got = String(Actual).trim();
  if (NUMBER_RE.test(Want) && NUMBER_RE.test(Got)) {
    const A = Number(Want);
    const B = Number(Got);
    return Math.abs(A - B) <= 1e-4 * Math.max(1, Math.abs(A), Math.abs(B));
  }
  return Want.toLowerCase() === Got.toLowerCase();
}

// The control's String is what an operator sees on the Core ("-6.0dB",
// "muted"); its Value is the raw number/boolean. Either matching passes, so
// MainMute=true and MainGain=-6 work as naturally as MainGain=-6.0dB.
export function ControlMatches(Expected: string, Reading: ControlReading): boolean {
  if (!Reading.Found) return false;
  if (Reading.String != null && OneMatches(Expected, Reading.String)) return true;
  return OneMatches(Expected, Reading.Value);
}

export function DescribeReading(Reading: ControlReading): string {
  if (Reading.String != null && Reading.String !== '') return Reading.String;
  if (Reading.Value === undefined) return '-';
  return String(Reading.Value);
}

export type RpcReply = { Result: unknown } | { Error: QrcError };
export type RpcCall = (Method: string, Params: unknown) => Promise<RpcReply>;

// One QRC connection's framing and request bookkeeping, shared by the probe
// and the actions. Replies are matched by id; anything without an id we are
// waiting for (EngineStatus) goes to OnNotification.
export class QrcChannel {
  private readonly Decoder = new StringDecoder('utf8');
  private Buffered = '';
  private NextId = 1;
  private readonly Pending = new Map<number, (Reply: RpcReply) => void>();
  private readonly Failers = new Set<(Err: Error) => void>();
  BytesSeen = 0;

  constructor(private readonly OnNotification: (Msg: Record<string, unknown>) => void) {}

  // Take one chunk. False when the peer has sent more unterminated data than
  // any Core reply could be.
  Feed(Chunk: Buffer): boolean {
    this.BytesSeen += Chunk.length;
    // A StringDecoder keeps a UTF-8 character split across chunks intact.
    this.Buffered += this.Decoder.write(Chunk);
    if (this.Buffered.length > MAX_BUFFERED_CHARS) return false;
    // Only re-split when a terminator arrived: a big reply comes in many
    // chunks, and scanning the whole buffer for each would be quadratic.
    if (!Chunk.includes(0)) return true;
    const { Frames, Rest } = SplitFrames(this.Buffered);
    this.Buffered = Rest;
    for (const Frame of Frames) this.HandleFrame(Frame);
    return true;
  }

  private HandleFrame(Frame: string): void {
    let Msg: unknown;
    try {
      Msg = JSON.parse(Frame);
    } catch {
      return; // junk between frames; a non-Core answer stays unrecognised
    }
    if (!Msg || typeof Msg !== 'object' || Array.isArray(Msg)) return;
    const Obj = Msg as Record<string, unknown>;
    const Id = PrimNumber(Obj.id);
    const Resolve = Id != null ? this.Pending.get(Id) : undefined;
    if (Id == null || !Resolve) {
      this.OnNotification(Obj);
      return;
    }
    this.Pending.delete(Id);
    Resolve(
      'error' in Obj && Obj.error != null
        ? { Error: ParseError(Obj.error) }
        : { Result: Obj.result }
    );
  }

  Call(Socket: net.Socket, Method: string, Params: unknown): Promise<RpcReply> {
    return new Promise<RpcReply>((Resolve, Reject) => {
      const Id = this.NextId++;
      const Fail = (Err: Error) => Reject(Err);
      this.Failers.add(Fail);
      this.Pending.set(Id, (Reply) => {
        this.Failers.delete(Fail);
        Resolve(Reply);
      });
      try {
        Socket.write(
          JSON.stringify({ jsonrpc: '2.0', id: Id, method: Method, params: Params }) + '\0'
        );
      } catch (Err) {
        this.Failers.delete(Fail);
        this.Pending.delete(Id);
        Reject(Err instanceof Error ? Err : new Error(String(Err)));
      }
    });
  }

  // The session ended: every call still waiting rejects with SessionEnded.
  Close(): void {
    for (const Fail of this.Failers) Fail(new SessionEnded('session ended'));
    this.Failers.clear();
    this.Pending.clear();
  }
}
