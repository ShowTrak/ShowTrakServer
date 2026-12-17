// Shure command strings (TCP 2202) for the Shure wireless check
// (./shure-wireless, which describes the protocol): splitting the stream into
// `< ... >` messages, parsing the REP reports into a raw snapshot, and the
// probe session that sends `< GET 0 ALL >` and reads the reports back.
import { RunTcpSession } from './_tcp-session';
import type { ReceiverConfig } from './_wireless-receiver-shared';

// Silence after the last REP that counts as "the GET ALL burst is over". The
// receiver writes the whole group back-to-back, so a gap this long means done.
export const QUIET_MS = 500;
// Guard rails against a misbehaving peer streaming junk at the socket.
const MAX_BUFFER_CHARS = 256 * 1024;
const MAX_MESSAGE_CHARS = 512;
// Quad receivers are the largest current models; anything above is noise.
const MAX_CHANNEL = 8;

// --- Wire parsing -----------------------------------------------------------

// Split buffered text into complete `< ... >` messages. Brace-quoted strings
// may legally contain `<` and `>` (channel names accept any printable ASCII),
// so a closing bracket only ends a message outside braces. Text before a `<`
// is discarded; an incomplete trailing message is returned as Rest for the next
// chunk. An unterminated message longer than MAX_MESSAGE_CHARS is junk and is
// skipped so it cannot wedge the buffer.
export function SplitMessages(Buffer: string): { Messages: string[]; Rest: string } {
  const Messages: string[] = [];
  let Pos = 0;
  while (Pos < Buffer.length) {
    const Start = Buffer.indexOf('<', Pos);
    if (Start === -1) return { Messages, Rest: '' };
    let Depth = 0;
    let End = -1;
    // Bounded: a frame longer than MAX_MESSAGE_CHARS is junk anyway, and an
    // unbounded scan per `<` makes a hostile `<{<{...` buffer quadratic.
    const Limit = Math.min(Buffer.length, Start + 1 + MAX_MESSAGE_CHARS);
    for (let I = Start + 1; I < Limit; I++) {
      const C = Buffer[I];
      if (C === '{') Depth++;
      else if (C === '}') Depth = Math.max(0, Depth - 1);
      else if (C === '>' && Depth === 0) {
        End = I;
        break;
      }
    }
    if (End === -1) {
      // Reached the end of the buffer within the bound: wait for more data.
      if (Limit === Buffer.length && Buffer.length - Start <= MAX_MESSAGE_CHARS) {
        return { Messages, Rest: Buffer.slice(Start) };
      }
      Pos = Start + 1;
      continue;
    }
    Messages.push(Buffer.slice(Start + 1, End).trim());
    Pos = End + 1;
  }
  return { Messages, Rest: '' };
}

// Tokenise a message body on whitespace, keeping a `{...}` string as one token
// (braces included, so callers can tell a quoted value from a bare one).
export function Tokenise(Body: string): string[] {
  const Tokens: string[] = [];
  let I = 0;
  while (I < Body.length) {
    const C = Body[I] as string;
    if (/\s/.test(C)) {
      I++;
      continue;
    }
    if (C === '{') {
      const Close = Body.indexOf('}', I + 1);
      const End = Close === -1 ? Body.length : Close + 1;
      Tokens.push(Body.slice(I, End));
      I = End;
      continue;
    }
    let J = I;
    while (J < Body.length && !/\s/.test(Body[J] as string)) J++;
    Tokens.push(Body.slice(I, J));
    I = J;
  }
  return Tokens;
}

export interface ShureReport {
  // null for a device-level property (`< REP MODEL {...} >`).
  Channel: number | null;
  Key: string;
  Args: string[];
}

// Parse one message body into a report. Returns null for anything that is not
// a usable REP: SAMPLE metering, `REP ERR`, or junk.
export function ParseReport(Body: string): ShureReport | null {
  const Tokens = Tokenise(Body);
  if (Tokens[0] !== 'REP' || Tokens.length < 3) return null;
  const Second = Tokens[1] as string;
  if (/^\d+$/.test(Second)) {
    const Key = Tokens[2] as string;
    if (!/^[A-Z][A-Z0-9_]*$/.test(Key)) return null;
    return { Channel: Number(Second), Key, Args: Tokens.slice(3) };
  }
  if (!/^[A-Z][A-Z0-9_]*$/.test(Second) || Second === 'ERR') return null;
  return { Channel: null, Key: Second, Args: Tokens.slice(2) };
}

// Raw reported values, keyed exactly as the receiver sent them. Later reports
// overwrite earlier ones, matching how the receiver pushes changes.
export interface ShureSnapshot {
  Device: Record<string, string>;
  Channels: Record<number, Record<string, string>>;
  // Per channel, per antenna index (1–4): raw RSSI value.
  Rssi: Record<number, Record<number, string>>;
  ReportCount: number;
}

function EmptySnapshot(): ShureSnapshot {
  return { Device: {}, Channels: {}, Rssi: {}, ReportCount: 0 };
}

function ApplyReport(Snapshot: ShureSnapshot, Report: ShureReport): void {
  Snapshot.ReportCount++;
  if (Report.Channel == null) {
    Snapshot.Device[Report.Key] = Report.Args.join(' ');
    return;
  }
  const Ch = Report.Channel;
  if (Ch < 1 || Ch > MAX_CHANNEL) return; // channel 0 / out-of-range: nothing per-channel
  // Axient transmitter slots: the channel-level TX_* values already describe the
  // active transmitter, so the eight registered slots are not needed here.
  if (Report.Key.startsWith('SLOT_')) return;
  if (Report.Key === 'RSSI') {
    const Antenna = Number(Report.Args[0]);
    const Value = Report.Args[1];
    if (Number.isInteger(Antenna) && Antenna >= 1 && Antenna <= 4 && Value != null) {
      (Snapshot.Rssi[Ch] ??= {})[Antenna] = Value;
    }
    (Snapshot.Channels[Ch] ??= {}).RSSI = '';
    return;
  }
  (Snapshot.Channels[Ch] ??= {})[Report.Key] = Report.Args.join(' ');
}

// Parse a complete text capture (tests and the probe share this path).
export function ParseCapture(Text: string): ShureSnapshot {
  const Snapshot = EmptySnapshot();
  for (const Body of SplitMessages(Text).Messages) {
    const Report = ParseReport(Body);
    if (Report) ApplyReport(Snapshot, Report);
  }
  return Snapshot;
}

// --- Probe ------------------------------------------------------------------

export type ProbeOutcome =
  | {
      Ok: true;
      Snapshot: ShureSnapshot;
      LatencyMs: number | null;
      Partial: boolean;
      Connected: true;
    }
  | { Ok: false; Error: string; Refused: boolean };

// One short session: connect, `< GET 0 ALL >`, read REPs until quiet or the
// budget ends, close.
export function ProbeShure(Config: ReceiverConfig): Promise<ProbeOutcome> {
  const Budget = Config.TimeoutMs;
  const Snapshot = EmptySnapshot();
  let Text = '';
  let Connected = false;
  let FirstReportAt: number | null = null;
  let QuietTimer: ReturnType<typeof setTimeout> | null = null;

  const Done = (StartedAt: number, Partial: boolean): ProbeOutcome => ({
    Ok: true,
    Snapshot,
    LatencyMs: FirstReportAt != null ? FirstReportAt - StartedAt : null,
    Partial,
    Connected: true,
  });

  return RunTcpSession<ProbeOutcome>({
    Address: Config.Address,
    Port: Config.Port,
    IdleMs: Budget,
    DeadlineMs: Budget,
    NoDelay: true,
    OnSettle: () => {
      if (QuietTimer) clearTimeout(QuietTimer);
      QuietTimer = null;
    },
    OnConnect: (Session) => {
      Connected = true;
      try {
        Session.Socket.write('< GET 0 ALL >');
      } catch (Err) {
        Session.Finish({
          Ok: false,
          Error: Err instanceof Error ? Err.message : String(Err),
          Refused: false,
        });
      }
    },
    OnData: (Chunk, Session) => {
      Text += Chunk.toString('latin1');
      if (Text.length > MAX_BUFFER_CHARS) {
        Session.Finish({ Ok: false, Error: 'Reply too large', Refused: false });
        return;
      }
      const Split = SplitMessages(Text);
      Text = Split.Rest;
      let SawReport = false;
      for (const Body of Split.Messages) {
        const Report = ParseReport(Body);
        if (!Report) continue;
        ApplyReport(Snapshot, Report);
        SawReport = true;
      }
      if (!SawReport) return;
      if (FirstReportAt == null) FirstReportAt = Date.now();
      if (QuietTimer) clearTimeout(QuietTimer);
      QuietTimer = setTimeout(() => Session.Finish(Done(Session.StartedAt, false)), QUIET_MS);
    },
    OnTimeout: (Session) => {
      if (Snapshot.ReportCount > 0) return Done(Session.StartedAt, true);
      if (Connected) return Done(Session.StartedAt, false);
      return { Ok: false, Error: `Connection timed out after ${Budget}ms`, Refused: false };
    },
    OnError: (Message) => ({
      Ok: false,
      Error: Message,
      Refused: Message.includes('ECONNREFUSED') || Message.includes('ECONNRESET'),
    }),
    OnClose: (Session) => {
      if (Snapshot.ReportCount > 0) return Done(Session.StartedAt, false);
      return { Ok: false, Error: 'Connection closed before the receiver replied', Refused: false };
    },
  });
}
