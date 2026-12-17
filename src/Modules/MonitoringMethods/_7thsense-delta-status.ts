// 7thSense Delta Telnet session (the protocol notes are in ./7thsense-delta):
// the IAC filter, line framing and decoding, STATUS parsing, and the one short
// session per probe that reads it. Also the swappable clock the probe stamps
// its snapshot with.
import { RunTcpSession, type TcpSession } from './_tcp-session';

// A STATUS reply is a dozen short lines; anything far beyond that is not Delta.
const MAX_BUFFER_CHARS = 64 * 1024;
const MAX_KEPT_LINES = 64;
const MAX_LINE_CHARS = 256;

// --- Telnet byte filter -------------------------------------------------------

const IAC = 0xff;
const SB = 0xfa;
const SE = 0xf0;
const WILL = 0xfb;
const DONT = 0xfe;

/**
 * Strips telnet IAC sequences from a byte stream. Stateful, so a sequence split
 * across TCP chunks is still removed whole. IAC IAC is a literal 0xFF byte.
 */
export class TelnetFilter {
  private State: 'data' | 'iac' | 'option' | 'sb' | 'sb-iac' = 'data';

  Feed(Chunk: Buffer): Buffer {
    const Out: number[] = [];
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
          } else if (Byte >= WILL && Byte <= DONT) this.State = 'option';
          else if (Byte === SB) this.State = 'sb';
          else this.State = 'data'; // a two-byte command (NOP, GA, etc.)
          break;
        case 'option':
          this.State = 'data';
          break;
        case 'sb':
          if (Byte === IAC) this.State = 'sb-iac';
          break;
        case 'sb-iac':
          this.State = Byte === SE ? 'data' : 'sb';
          break;
      }
    }
    return Buffer.from(Out);
  }
}

// --- Line framing -------------------------------------------------------------

/**
 * Splits latin1-framed text into lines. CR LF, LF and a bare CR all end a line:
 * every CR becomes a line break, and the empty line a CR LF pair then leaves is
 * ignored by the reader (nothing in this protocol depends on blank lines).
 */
export class LineReader {
  private Pending = '';

  /** Complete lines (still latin1-framed), or null once the buffer overflows. */
  Feed(Text: string): string[] | null {
    this.Pending += Text.replace(/\r/g, '\n');
    const Parts = this.Pending.split('\n');
    this.Pending = Parts.pop() ?? '';
    if (this.Pending.length > MAX_BUFFER_CHARS) return null;
    return Parts;
  }
}

const Utf8 = new TextDecoder('utf-8', { fatal: true });

/** One latin1-framed line as display text: UTF-8 when valid, else latin1. */
export function DecodeLine(Framed: string): string {
  const Bytes = Buffer.from(Framed, 'latin1');
  let Text: string;
  try {
    Text = Utf8.decode(Bytes);
  } catch {
    Text = Framed;
  }
  return (
    Text.replace(/\u00a0/g, ' ')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
      .trim()
      .slice(0, MAX_LINE_CHARS)
  );
}

// --- STATUS parsing -----------------------------------------------------------

export type DeltaRole = 'Leader' | 'Follower';

export interface DeltaStatus {
  /** Every `KEY : value` line, keyed by the normalised (upper-case) key. */
  Fields: Record<string, string>;
  /** At least two of the documented keys were present. */
  Recognised: boolean;
  ServerName: string | null;
  /** Leader / Follower, or the raw bracketed text when it is neither. */
  Role: string | null;
  ShowFile: string | null;
  Mode: string | null;
  CurrentFrame: number | null;
  FrameRate: number | null;
  Licence: string | null;
  Graphics: string | null;
  Smpte: string | null;
  MovieDrives: string | null;
  OtherDrives: string | null;
  AudioLevel: string | null;
  VideoLevel: string | null;
}

const KNOWN_KEYS = ['SERVER', 'FILE', 'MODE', 'CURRENTFRAME', 'FRAMERATE', 'LICENCE'];

export function NormaliseKey(Key: string): string {
  return Key.trim().replace(/\s+/g, ' ').toUpperCase();
}

/** `KEY : value` lines into a map. Split on the first colon only. */
export function ParseStatusFields(Lines: string[]): Record<string, string> {
  const Out: Record<string, string> = {};
  for (const Line of Lines) {
    const Colon = Line.indexOf(':');
    if (Colon <= 0) continue;
    const Key = NormaliseKey(Line.slice(0, Colon));
    if (!Key || Key.length > 40) continue;
    Out[Key] = Line.slice(Colon + 1)
      .replace(/\s+/g, ' ')
      .trim();
  }
  return Out;
}

/** Role names, including the pre-rename Master / Slave. */
export function NormaliseRole(Raw: string): string {
  const Lower = Raw.trim().toLowerCase();
  if (Lower === 'leader' || Lower === 'master') return 'Leader';
  if (Lower === 'follower' || Lower === 'slave') return 'Follower';
  return Raw.trim();
}

/** `ServerNode1 (Leader)` -> name + role. A value without brackets is all name. */
export function ParseServerValue(Value: string): { Name: string | null; Role: string | null } {
  const Match = Value.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
  if (!Match) return { Name: Value.trim() || null, Role: null };
  const Name = (Match[1] || '').trim();
  const Role = (Match[2] || '').trim();
  return { Name: Name || null, Role: Role ? NormaliseRole(Role) : null };
}

/** Playing / Stopped / Preparing to Play, normalised; anything else as sent. */
export function NormaliseMode(Raw: string): string {
  const Lower = Raw.trim().toLowerCase();
  if (Lower === 'playing') return 'Playing';
  if (Lower === 'stopped') return 'Stopped';
  if (Lower.startsWith('preparing')) return 'Preparing to Play';
  return Raw.trim();
}

function StringOrNull(Value: string | undefined): string | null {
  if (Value == null) return null;
  const Trimmed = Value.trim();
  return Trimmed ? Trimmed : null;
}

function IntOrNull(Value: string | undefined): number | null {
  if (Value == null || !/^-?\d+$/.test(Value.trim())) return null;
  const N = Number(Value.trim());
  return Number.isSafeInteger(N) ? N : null;
}

function FloatOrNull(Value: string | undefined): number | null {
  if (Value == null || !/^-?\d+(\.\d+)?$/.test(Value.trim())) return null;
  const N = Number(Value.trim());
  return Number.isFinite(N) ? N : null;
}

export function ParseStatus(Lines: string[]): DeltaStatus {
  const Fields = ParseStatusFields(Lines);
  const Server = Fields['SERVER'] != null ? ParseServerValue(Fields['SERVER']) : null;
  const Mode = StringOrNull(Fields['MODE']);
  return {
    Fields,
    Recognised: KNOWN_KEYS.filter((Key) => Fields[Key] != null).length >= 2,
    ServerName: Server ? Server.Name : null,
    Role: Server ? Server.Role : null,
    ShowFile: StringOrNull(Fields['FILE']),
    Mode: Mode ? NormaliseMode(Mode) : null,
    CurrentFrame: IntOrNull(Fields['CURRENTFRAME']),
    FrameRate: FloatOrNull(Fields['FRAMERATE']),
    Licence: StringOrNull(Fields['LICENCE']),
    Graphics: StringOrNull(Fields['GRAPHICS']),
    Smpte: StringOrNull(Fields['SMPTE']),
    MovieDrives: StringOrNull(Fields['MOVIEDRIVES']),
    OtherDrives: StringOrNull(Fields['OTHERDRIVES'] ?? Fields['OTHERDRIVE']),
    AudioLevel: StringOrNull(Fields['AUDIOLEVEL']),
    VideoLevel: StringOrNull(Fields['VIDEOLEVEL']),
  };
}

// --- One-connection status snapshot -------------------------------------------

export interface DeltaSnapshot {
  Reachable: boolean;
  Error?: string;
  /** The server accepted and then closed without a byte (all connections in use?). */
  ClosedEarly?: boolean;
  LatencyMs?: number;
  /** Clock() when the probe began; tells a fresh snapshot from a cached one. */
  TakenAt: number;
  IsDelta: boolean;
  SawReady: boolean;
  /** Lines received before STATUS was sent (the welcome banner). */
  BannerLines: string[];
  /** ok / bad / disabled (EXTCTRLCOMMS off), or null when no terminator arrived. */
  StatusReply: 'ok' | 'bad' | 'disabled' | null;
  StatusLines: string[];
  Status: DeltaStatus;
  /** Which step the budget ran out in, when it did. */
  Incomplete: string | null;
}

const MENTIONS_DELTA = /7th\s*sense|\bdelta/i;

// Swappable clock so tests can step the frame-advance window without waiting.
let ClockFn: () => number = () => Date.now();
export function Clock(): number {
  return ClockFn();
}
export function SetClock(Fn: (() => number) | null): void {
  ClockFn = Fn || (() => Date.now());
}

export async function QueryDelta(
  Address: string,
  Port: number,
  TimeoutMs: number
): Promise<DeltaSnapshot> {
  const BudgetMs = Math.max(500, TimeoutMs | 0);
  // A silent server still gets STATUS after this long; Delta's real banner
  // arrives immediately, so this only matters for a build without one.
  const BannerGraceMs = Math.min(1500, Math.floor(BudgetMs / 3));
  const Filter = new TelnetFilter();
  const Reader = new LineReader();
  const TakenAt = Clock();

  let Phase: 'banner' | 'status' = 'banner';
  let ReceivedAny = false;
  let FirstByteAt: number | null = null;
  let ReadyAt: number | null = null;
  let SawReady = false;
  let MentionsDelta = false;
  let StatusReply: DeltaSnapshot['StatusReply'] = null;
  let Grace: ReturnType<typeof setTimeout> | null = null;
  const BannerLines: string[] = [];
  const StatusLines: string[] = [];

  const Build = (Session: TcpSession<DeltaSnapshot>, Incomplete: string | null): DeltaSnapshot => {
    const Status = ParseStatus(StatusLines);
    return {
      Reachable: true,
      LatencyMs: (ReadyAt ?? FirstByteAt ?? Date.now()) - Session.StartedAt,
      TakenAt,
      IsDelta: MentionsDelta || SawReady || Status.Recognised,
      SawReady,
      BannerLines,
      StatusReply,
      StatusLines,
      Status,
      Incomplete,
    };
  };
  const Failed = (Message: string, ClosedEarly = false): DeltaSnapshot => ({
    Reachable: false,
    Error: Message,
    ...(ClosedEarly ? { ClosedEarly: true } : {}),
    TakenAt,
    IsDelta: false,
    SawReady: false,
    BannerLines,
    StatusReply: null,
    StatusLines,
    Status: ParseStatus([]),
    Incomplete: null,
  });
  const Unfinished = (Session: TcpSession<DeltaSnapshot>, SilentError: string): DeltaSnapshot => {
    if (!ReceivedAny) return Failed(SilentError);
    return Build(Session, Phase === 'banner' ? 'welcome banner' : 'status');
  };

  const SendStatus = (Session: TcpSession<DeltaSnapshot>): void => {
    if (Phase !== 'banner' || Session.Settled) return;
    Phase = 'status';
    if (Grace) {
      clearTimeout(Grace);
      Grace = null;
    }
    Session.Socket.write('STATUS\r');
  };

  const OnLine = (Line: string, Session: TcpSession<DeltaSnapshot>): void => {
    if (!Line) return;
    const IsKeyValue = Line.indexOf(':') > 0;
    if (!IsKeyValue && MENTIONS_DELTA.test(Line)) MentionsDelta = true;
    if (Phase === 'banner') {
      if (BannerLines.length < MAX_KEPT_LINES) BannerLines.push(Line);
      if (/^READY$/i.test(Line)) {
        SawReady = true;
        ReadyAt = Date.now();
        SendStatus(Session);
      }
      return;
    }
    if (/^OK$/i.test(Line)) StatusReply = 'ok';
    else if (/^BAD$/i.test(Line)) StatusReply = 'bad';
    else if (/external control comms disabled/i.test(Line)) StatusReply = 'disabled';
    if (StatusReply) {
      Session.Finish(Build(Session, null));
      return;
    }
    // A late READY (the grace fired first) or an echoed command is not status.
    if (/^READY$/i.test(Line)) {
      SawReady = true;
      return;
    }
    if (/^STATUS$/i.test(Line)) return;
    if (StatusLines.length < MAX_KEPT_LINES) StatusLines.push(Line);
  };

  return RunTcpSession<DeltaSnapshot>({
    Address,
    Port,
    IdleMs: BudgetMs,
    DeadlineMs: BudgetMs,
    NoDelay: true,
    OnConnect: (Session) => {
      Grace = setTimeout(() => SendStatus(Session), BannerGraceMs);
    },
    OnData: (Chunk, Session) => {
      if (!ReceivedAny) FirstByteAt = Date.now();
      ReceivedAny = true;
      const Lines = Reader.Feed(Filter.Feed(Chunk).toString('latin1'));
      if (!Lines) {
        Session.Finish(Build(Session, Phase === 'banner' ? 'welcome banner' : 'status'));
        return;
      }
      for (const Line of Lines) {
        if (Session.Settled) return;
        OnLine(DecodeLine(Line), Session);
      }
    },
    OnSettle: () => {
      if (Grace) {
        clearTimeout(Grace);
        Grace = null;
      }
    },
    OnTimeout: (Session) =>
      Unfinished(Session, `No reply from the Delta server after ${BudgetMs}ms`),
    OnError: (Message) => Failed(Message),
    OnClose: (Session) =>
      ReceivedAny
        ? Build(Session, Phase === 'banner' ? 'welcome banner' : 'status')
        : Failed(
            'Connection closed by the server before the welcome banner (all Telnet connections may be in use)',
            true
          ),
  });
}
