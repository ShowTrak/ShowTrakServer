// The Tesira Text Protocol as the Biamp Tesira check reads it: Telnet option
// refusal, the tolerant TTP value parser and the readers for each DEVICE reply.
// Pure; shared by the probe, the actions and the debug panel.

const MAX_VALUE_DEPTH = 64;

// --- Telnet negotiation --------------------------------------------------------

const IAC = 0xff;
const SB = 0xfa;
const SE = 0xf0;
const WILL = 0xfb;
const WONT = 0xfc;
const DO = 0xfd;
const DONT = 0xfe;

/**
 * Separates Telnet commands from data and builds the refusals Biamp prescribes
 * (WILL → DON'T, DO → WON'T). Stateful, so a sequence split across TCP chunks
 * is still handled whole. IAC IAC is a literal 0xFF byte. Each offer is refused
 * once: a server that repeats an offer already refused gets no second answer,
 * so a confused peer cannot drive a negotiation loop.
 */
export class TelnetNegotiator {
  private State: 'data' | 'iac' | 'option' | 'sb' | 'sb-iac' = 'data';
  private Verb = 0;
  private readonly Refused = new Set<number>();

  Feed(Chunk: Buffer): { Data: Buffer; Reply: Buffer | null } {
    const Out: number[] = [];
    const Reply: number[] = [];
    for (const Byte of Chunk) {
      switch (this.State) {
        case 'data':
          if (Byte === IAC) this.State = 'iac';
          else Out.push(Byte);
          break;
        case 'iac':
          if (Byte === IAC) {
            Out.push(IAC);
            this.State = 'data';
          } else if (Byte >= WILL && Byte <= DONT) {
            this.Verb = Byte;
            this.State = 'option';
          } else if (Byte === SB) this.State = 'sb';
          else this.State = 'data'; // a two-byte command (NOP, GA, etc.)
          break;
        case 'option': {
          this.State = 'data';
          const Answer = this.Verb === WILL ? DONT : this.Verb === DO ? WONT : null;
          const Key = (this.Verb << 8) | Byte;
          if (Answer != null && !this.Refused.has(Key)) {
            this.Refused.add(Key);
            Reply.push(IAC, Answer, Byte);
          }
          break;
        }
        case 'sb':
          if (Byte === IAC) this.State = 'sb-iac';
          break;
        case 'sb-iac':
          this.State = Byte === SE ? 'data' : 'sb';
          break;
      }
    }
    return { Data: Buffer.from(Out), Reply: Reply.length ? Buffer.from(Reply) : null };
  }
}

// --- TTP value parsing -----------------------------------------------------------

export type TtpValue = string | number | boolean | null | TtpValue[] | { [Key: string]: TtpValue };

const NUMBER_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;
const BARE_STOP = new Set(['{', '}', '[', ']', '"', ':']);

class TtpReader {
  Pos = 0;
  constructor(private readonly Text: string) {}

  SkipSpace(): void {
    while (this.Pos < this.Text.length && /[\s,]/.test(this.Peek())) this.Pos++;
  }

  Peek(): string {
    return this.Text[this.Pos] || '';
  }

  Done(): boolean {
    this.SkipSpace();
    return this.Pos >= this.Text.length;
  }

  String(): string {
    // At an opening quote.
    this.Pos++;
    let Out = '';
    while (this.Pos < this.Text.length) {
      const Ch = this.Text[this.Pos++];
      if (Ch === '\\' && this.Pos < this.Text.length) Out += this.Text[this.Pos++];
      else if (Ch === '"') return Out;
      else Out += Ch;
    }
    return Out; // unterminated: keep what arrived
  }

  Bare(): string {
    const Start = this.Pos;
    while (this.Pos < this.Text.length && !/\s/.test(this.Peek()) && !BARE_STOP.has(this.Peek())) {
      this.Pos++;
    }
    return this.Text.slice(Start, this.Pos);
  }

  Value(Depth: number): TtpValue {
    if (Depth > MAX_VALUE_DEPTH) throw new Error('TTP value nested too deeply');
    this.SkipSpace();
    const Ch = this.Peek();
    if (Ch === '{') {
      this.Pos++;
      return this.Members('}', Depth + 1);
    }
    if (Ch === '[') {
      this.Pos++;
      const List: TtpValue[] = [];
      for (;;) {
        this.SkipSpace();
        if (this.Pos >= this.Text.length) return List;
        if (this.Peek() === ']') {
          this.Pos++;
          return List;
        }
        const Before = this.Pos;
        List.push(this.Value(Depth + 1));
        if (this.Pos === Before) this.Pos++; // a stray '}' or ':': skip it
      }
    }
    if (Ch === '"') return this.String();
    const Word = this.Bare();
    if (Word === 'true') return true;
    if (Word === 'false') return false;
    if (NUMBER_RE.test(Word)) return Number(Word);
    return Word;
  }

  // Object members, up to Close ('}' or end of text for a reply body).
  Members(Close: string, Depth: number): { [Key: string]: TtpValue } {
    const Obj = Object.create(null) as { [Key: string]: TtpValue };
    let LastKey: string | null = null;
    for (;;) {
      this.SkipSpace();
      if (this.Pos >= this.Text.length) return Obj;
      const Ch = this.Peek();
      if (Ch === Close) {
        this.Pos++;
        return Obj;
      }
      if (Ch === '"') {
        // Keys are trimmed: Biamp's own networkStatus example has `" telnetDisabled"`.
        const Key = this.String().trim();
        this.SkipSpace();
        if (this.Peek() === ':') {
          this.Pos++;
          Obj[Key] = this.Value(Depth);
        } else {
          Obj[Key] = null;
        }
        LastKey = Key;
        continue;
      }
      const Before = this.Pos;
      const Word = this.Bare();
      if (this.Pos === Before) {
        this.Pos++; // stray punctuation
        continue;
      }
      // An enumeration printed as two words ("portRole":INVALID PortRoleType in
      // Biamp's own example): the second word belongs to the previous value.
      if (LastKey != null && typeof Obj[LastKey] === 'string') {
        Obj[LastKey] = `${Obj[LastKey] as string} ${Word}`;
      }
    }
  }
}

/** Parse one TTP value. Never throws for malformed text; deep nesting is refused. */
export function ParseTtpValue(Text: string): TtpValue {
  return new TtpReader(Text).Value(0);
}

export type TtpReply =
  { Ok: true; Body: TtpValue; Raw: string } | { Ok: false; Error: string; Raw: string };

// One reply line: `+OK`, `+OK "value":...`, `+OK "networkPortInfo":[...]`, the
// non-verbose `+OK [[...]]`, or an error (`-ERR ...`, or any other line starting
// with `-`).
export function ParseReplyLine(Line: string): TtpReply {
  const Raw = Line.trim();
  if (!Raw.startsWith('+OK')) {
    return { Ok: false, Error: Raw.replace(/^-(?:ERR\b)?\s*/, '') || 'Error', Raw };
  }
  const Rest = Raw.slice(3).trim();
  if (!Rest) return { Ok: true, Body: null, Raw };
  const Reader = new TtpReader(Rest);
  const Body = Rest.startsWith('"') ? Reader.Members('\u0000', 0) : Reader.Value(0);
  return { Ok: true, Body, Raw };
}

// The payload of a verbose reply: its "value" member, else the named member,
// else its only member. A non-object body (non-verbose mode) is returned whole.
export function ReplyValue(Body: TtpValue, Key?: string): TtpValue {
  if (!Body || typeof Body !== 'object' || Array.isArray(Body)) return Body;
  if ('value' in Body) return Body.value ?? null;
  if (Key && Key in Body) return Body[Key] ?? null;
  const Keys = Object.keys(Body);
  return Keys.length === 1 ? (Body[Keys[0] as string] ?? null) : Body;
}

function AsObject(Value: TtpValue): { [Key: string]: TtpValue } | null {
  return Value && typeof Value === 'object' && !Array.isArray(Value) ? Value : null;
}

export function AsString(Value: TtpValue | undefined): string | null {
  if (typeof Value === 'string') return Value;
  if (typeof Value === 'number' || typeof Value === 'boolean') return String(Value);
  return null;
}

// --- Device data -----------------------------------------------------------------

export interface DeviceInfo {
  Model: string | null;
  Revision: string | null;
  SerialNumber: string | null;
  Firmware: string | null;
  IpAddress: string | null;
}

export function ParseDeviceInfo(Value: TtpValue): DeviceInfo | null {
  const Obj = AsObject(Value);
  if (!Obj) return null;
  return {
    Model: AsString(Obj.deviceModel),
    Revision: AsString(Obj.deviceRevision),
    SerialNumber: AsString(Obj.serialNumber),
    Firmware: AsString(Obj.firmwareVersion),
    IpAddress: AsString(Obj.ipAddress),
  };
}

export interface InterfaceStatus {
  Name: string;
  Ip: string | null;
  Mac: string | null;
  Link: string | null;
}

export function ParseNetworkStatus(Value: TtpValue): {
  Hostname: string | null;
  Interfaces: InterfaceStatus[];
} | null {
  const Obj = AsObject(Value);
  if (!Obj) return null;
  const Interfaces: InterfaceStatus[] = [];
  const List = Array.isArray(Obj.networkInterfaceStatusWithName)
    ? Obj.networkInterfaceStatusWithName
    : [];
  for (const Entry of List) {
    const E = AsObject(Entry);
    if (!E) continue;
    const S = AsObject(E.networkInterfaceStatus ?? null) || {};
    Interfaces.push({
      Name: AsString(E.interfaceId) || '?',
      Ip: AsString(S.ip),
      Mac: AsString(S.macAddress),
      Link: AsString(S.linkStatus),
    });
  }
  return { Hostname: AsString(Obj.hostname), Interfaces };
}

export type FaultSeverity = 'major' | 'minor';

export interface Fault {
  Severity: FaultSeverity;
  Id: string | null;
  Name: string;
  // The device the fault belongs to (this server, or an expander it proxies).
  SerialNumber: string | null;
}

// Non-verbose indicator numbers, from Biamp's TTP fault responses page.
const INDICATOR_NUMBERS: Record<number, string> = {
  1: 'INDICATOR_MAJOR_IN_DEVICE',
  2: 'INDICATOR_MINOR_IN_DEVICE',
  3: 'INDICATOR_MAJOR_IN_SYSTEM',
  4: 'INDICATOR_MINOR_IN_SYSTEM',
  5: 'INDICATOR_NONE_IN_DEVICE',
};

function IndicatorSeverity(Indicator: string): FaultSeverity | null {
  if (/MAJOR/i.test(Indicator)) return 'major';
  if (/MINOR/i.test(Indicator)) return 'minor';
  return null;
}

/**
 * Flatten an activeFaultList value into its faults. Each entry is one device
 * (this one, then any expander it proxies) with an indicator and a fault list:
 * verbose `{"id":INDICATOR_... "name":... "faults":[{"id":... "name":...}] "serialNumber":...}`
 * or non-verbose `[2 "Minor Fault in Device" [[89 "..."]] "02196874"]`. An entry
 * whose indicator is a fault but whose list is empty still counts, under the
 * indicator's own name. Null when the value is not a list at all.
 */
export function ParseFaultList(Value: TtpValue): Fault[] | null {
  if (!Array.isArray(Value)) return null;
  const Faults: Fault[] = [];
  for (const Entry of Value) {
    let Indicator = '';
    let Title = '';
    let Serial: string | null = null;
    let List: TtpValue[] = [];
    const Obj = AsObject(Entry);
    if (Obj) {
      Indicator = AsString(Obj.id) || '';
      Title = AsString(Obj.name) || '';
      Serial = AsString(Obj.serialNumber);
      List = Array.isArray(Obj.faults) ? Obj.faults : [];
    } else if (Array.isArray(Entry)) {
      const Num = typeof Entry[0] === 'number' ? Entry[0] : Number(Entry[0]);
      Indicator = INDICATOR_NUMBERS[Num] || AsString(Entry[0]) || '';
      Title = AsString(Entry[1]) || '';
      List = Array.isArray(Entry[2]) ? Entry[2] : [];
      Serial = AsString(Entry[3]);
    } else {
      continue;
    }
    const Severity = IndicatorSeverity(Indicator) || IndicatorSeverity(Title);
    if (!Severity) continue;
    let Added = 0;
    for (const Item of List) {
      const F = AsObject(Item);
      const Pair = Array.isArray(Item) ? Item : null;
      const Id = F ? AsString(F.id) : Pair ? AsString(Pair[0]) : null;
      const Name = (F ? AsString(F.name) : Pair ? AsString(Pair[1]) : AsString(Item)) || Id;
      if (!Name) continue;
      Faults.push({ Severity, Id, Name: Name.trim().replace(/\s+/g, ' '), SerialNumber: Serial });
      Added++;
    }
    if (!Added) {
      Faults.push({ Severity, Id: null, Name: Title || Indicator, SerialNumber: Serial });
    }
  }
  return Faults;
}

export interface PortStatus {
  Name: string;
  LinkUp: boolean | null;
  SpeedMbps: number | null;
}

export function ParsePortInfo(Value: TtpValue): PortStatus[] | null {
  if (!Array.isArray(Value)) return null;
  const Ports: PortStatus[] = [];
  for (const Entry of Value) {
    const Obj = AsObject(Entry);
    if (!Obj) continue;
    const Name = AsString(Obj.name);
    if (!Name) continue;
    Ports.push({
      Name,
      LinkUp: typeof Obj.linkUp === 'boolean' ? Obj.linkUp : null,
      SpeedMbps: typeof Obj.speed === 'number' ? Obj.speed : null,
    });
  }
  return Ports;
}

export interface AttributeReading {
  Label: string;
  Found: boolean;
  Value?: TtpValue;
  // Why the attribute could not be read (the device's -ERR text).
  Error?: string;
}

// Expected values that mean a boolean state.
const TRUE_WORDS = new Set(['true', 'on', 'yes']);
const FALSE_WORDS = new Set(['false', 'off', 'no']);

function ExpectedBool(Want: string): boolean | null {
  const Lower = Want.toLowerCase();
  if (TRUE_WORDS.has(Lower)) return true;
  if (FALSE_WORDS.has(Lower)) return false;
  return null;
}

// Booleans compare by truth (1/0 and the words), numbers numerically (TTP
// prints levels as -10.000000), everything else as case-insensitive text.
export function ValueMatches(Expected: string, Actual: TtpValue | undefined): boolean {
  if (Actual == null || typeof Actual === 'object') return false;
  const Want = Expected.trim();
  if (typeof Actual === 'boolean') {
    if (Want === '1') return Actual;
    if (Want === '0') return !Actual;
    const Bool = ExpectedBool(Want);
    return Bool != null && Bool === Actual;
  }
  const Got = String(Actual).trim();
  if (NUMBER_RE.test(Want) && NUMBER_RE.test(Got)) {
    const A = Number(Want);
    const B = Number(Got);
    return Math.abs(A - B) <= 1e-4 * Math.max(1, Math.abs(A), Math.abs(B));
  }
  return Want.toLowerCase() === Got.toLowerCase();
}

export function DescribeValue(Value: TtpValue | undefined): string {
  if (Value === undefined || Value === null) return '-';
  if (Array.isArray(Value)) return `[${Value.map(DescribeValue).join(' ')}]`;
  if (typeof Value === 'object') return '{...}';
  return String(Value);
}
