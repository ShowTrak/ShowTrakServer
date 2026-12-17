// The Composer Control Protocol's text framing for the Symetrix DSP check: where
// a reply ends, which lines answer a command, and the readers for the version
// report, GPR and GS2 replies. Pure; shared by the probe and the actions.
import type { ControlAssertion } from './_symetrix-dsp-settings';

// The version report is about a kilobyte; anything this large is not a unit.
export const MAX_BUFFERED_CHARS = 200_000;

// --- Pure protocol helpers -----------------------------------------------------

const LINE_END_RE = /\r\n|\r|\n/g;

// A received line without its surrounding whitespace or `>` prompt marks.
// Verbose output is framed by `>` with no line end after it (the V example on
// the Setup Commands page ends "TCP/IP instance #1 of 4 >", the $v SSYSS
// example reads ">Set System String ... succeeded>"), so a `>` can be left at
// either end of the next line. Tolerated rather than documented as framing.
export function CleanLine(Line: string): string {
  return Line.trim()
    .replace(/^>+\s*/, '')
    .replace(/\s*>+$/, '');
}

/**
 * A predicate for ReplyQueue: how many leading characters end with the first
 * line that answers Sent, skipping blank lines, pushed data (`#...`) and an echo
 * of Sent itself. Null while no such line has arrived.
 */
export function ReplyTo(Sent: string): (Buffered: string) => number | null {
  return (Buffered) => {
    const Re = new RegExp(LINE_END_RE.source, 'g');
    let Start = 0;
    let Match: RegExpExecArray | null;
    while ((Match = Re.exec(Buffered))) {
      const Line = CleanLine(Buffered.slice(Start, Match.index));
      Start = Match.index + Match[0].length;
      if (Line && !Line.startsWith('#') && Line !== Sent) return Start;
    }
    return null;
  };
}

// Everything up to and including the closing NOP's ACK. The report's last line
// ends in a `>` prompt with no line end, so that ACK can arrive glued to it
// ("... TCP/IP instance #1 of 4 >ACK"): a line that is ACK, or ends in `>ACK`.
const ACK_LINE_RE = /(?:^|>)\s*ACK$/i;

export function UpToAck(Buffered: string): number | null {
  const Re = new RegExp(LINE_END_RE.source, 'g');
  let Start = 0;
  let Match: RegExpExecArray | null;
  while ((Match = Re.exec(Buffered))) {
    const Line = Buffered.slice(Start, Match.index).trim();
    Start = Match.index + Match[0].length;
    if (ACK_LINE_RE.test(Line)) return Start;
  }
  return null;
}

// The meaningful lines of a consumed reply: cleaned, no blanks, no pushes,
// no echo of Sent.
export function ReplyLines(Consumed: string, Sent: string): string[] {
  return Consumed.split(LINE_END_RE)
    .map(CleanLine)
    .filter((L) => L && !L.startsWith('#') && L !== Sent);
}

// The version report's lines out of everything up to the closing ACK: the
// echoes, the ACK itself and a `>ACK` glued to the last line all removed.
export function VersionReportLines(Consumed: string): string[] {
  return Consumed.split(LINE_END_RE)
    .map((L) => CleanLine(L.trim().replace(/\s*>\s*ACK$/i, '')))
    .filter((L) => L && !L.startsWith('#') && L !== '$v V' && L !== '$q NOP' && L !== 'ACK');
}

export interface VersionLine {
  Key: string;
  Value: string;
}

// `Key: Value` lines of the version report. The first "Firmware Version"
// line is the unit's firmware.
export function ParseVersionReport(Lines: string[]): VersionLine[] {
  const Out: VersionLine[] = [];
  for (const Line of Lines) {
    const Match = /^([A-Za-z][A-Za-z0-9 /.-]*?)\s*:\s*(.+)$/.exec(Line);
    if (!Match) continue;
    const Value = (Match[2] as string).replace(/\s*>\s*$/, '').trim();
    if (Value) Out.push({ Key: (Match[1] as string).trim(), Value });
  }
  return Out;
}

// GPR: four digits, 0000 = no preset recalled. Null for anything else.
export function ParsePreset(Line: string): number | null {
  const Trimmed = Line.trim();
  return /^\d{1,4}$/.test(Trimmed) ? Number(Trimmed) : null;
}

// GS2: `<control number> <value>`, possibly zero-padded. Null for anything else.
export function ParseGs2(Line: string): { Number: number; Value: number } | null {
  const Match = /^(\d+)\s+(-?\d+)$/.exec(Line.trim());
  if (!Match) return null;
  return { Number: Number(Match[1]), Value: Number(Match[2]) };
}

export interface ControlReading {
  Number: number;
  Found: boolean;
  Value?: number;
  // Why the control could not be read.
  Error?: string;
}

export function ControlMatches(Assertion: ControlAssertion, Value: number | undefined): boolean {
  if (Value == null || !Number.isFinite(Value)) return false;
  const Want = Assertion.Expected;
  if (Want === 'on') return Value !== 0;
  if (Want === 'off') return Value === 0;
  switch (Assertion.Op) {
    case '<':
      return Value < Want;
    case '>':
      return Value > Want;
    case '<=':
      return Value <= Want;
    case '>=':
      return Value >= Want;
    default:
      return Value === Want;
  }
}

export function DescribeExpected(Assertion: ControlAssertion): string {
  return Assertion.Op === '='
    ? String(Assertion.Expected)
    : `${Assertion.Op} ${Assertion.Expected}`;
}
