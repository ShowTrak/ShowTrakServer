// The PJLink wire format for the PJLink family (./_pjlink-shared describes the
// protocol): the greeting, the auth digest, building commands, reading reply
// lines and their values, and the labels for power states and input codes.
// Pure.
import crypto from 'crypto';

// --- Pure protocol helpers --------------------------------------------------

export type PJLinkErr = 'ERR1' | 'ERR2' | 'ERR3' | 'ERR4';

export interface ErstStatus {
  Fan: number;
  Lamp: number;
  Temperature: number;
  Cover: number;
  Filter: number;
  Other: number;
}

export interface LampReading {
  Hours: number;
  On: boolean;
}

// Parse the greeting line the projector sends on connect. Case-insensitive and
// tolerant of extra whitespace; returns null for anything that is not a PJLink
// greeting (wrong service on the port).
export function ParseGreeting(
  Line: unknown
): { Auth: false } | { Auth: true; Seed: string } | null {
  const Str = String(Line == null ? '' : Line).trim();
  if (/^PJLINK\s+0\b/i.test(Str)) return { Auth: false };
  const Match = Str.match(/^PJLINK\s+1\s+([0-9a-fA-F]{1,32})/i);
  if (Match && Match[1]) return { Auth: true, Seed: Match[1] };
  return null;
}

// Digest for authenticated sessions: lowercase-hex MD5 of seed + password (in
// that order, no separator). Spec test vector: seed 498e4a67 with password
// JBMIAProjectorLink -> 5d8409bc1c3fa39749434aa3a5c38682.
export function BuildAuthDigest(Seed: string, Password: string): string {
  return crypto.createHash('md5').update(`${Seed}${Password}`).digest('hex').toLowerCase();
}

// Build a query line, e.g. BuildCommand('POWR') -> '%1POWR ?\r'. The auth digest
// is prefixed only on the first command of a connection.
export function BuildCommand(Body: string, Digest: string | null): Buffer {
  return Buffer.from(`${Digest || ''}%1${Body} ?\r`, 'utf8');
}

// Build a control line, e.g. BuildSetCommand('POWR', '1') -> '%1POWR 1\r'. Same
// framing as a query, with the parameter in place of the '?'.
//
// Class selects the `%1` / `%2` prefix. Class 2 commands (FREZ, SVOL) carry `%2`
// per the spec; a Class 1 projector answers them ERR1, which SendProjectorCommand
// reports as "the projector does not support this command", so the device's own
// refusal is the capability gate, and no extra round trip is spent asking CLSS
// before every button press.
export function BuildSetCommand(
  Body: string,
  Param: string,
  Digest: string | null,
  Class: 1 | 2 = 1
): Buffer {
  return Buffer.from(`${Digest || ''}%${Class}${Body} ${Param}\r`, 'utf8');
}

// Parse a single response line: either the auth-failure line `PJLINK ERRA` or a
// command reply `%1XXXX=<value>`. Returns null for anything unrecognised.
export function ParseResponseLine(
  Line: unknown
): { Kind: 'auth-fail' } | { Kind: 'reply'; Command: string; Value: string } | null {
  const Str = String(Line == null ? '' : Line).trim();
  if (/^PJLINK\s+ERRA\b/i.test(Str)) return { Kind: 'auth-fail' };
  const Match = Str.match(/^%[12]([A-Z0-9]{4})=(.*)$/i);
  if (Match && Match[1] != null) {
    return { Kind: 'reply', Command: Match[1].toUpperCase(), Value: Match[2] ?? '' };
  }
  return null;
}

// Extract the ERR1-ERR4 token from a response value, or null for a real value.
export function ParseErrToken(Value: unknown): PJLinkErr | null {
  const Match = String(Value == null ? '' : Value)
    .trim()
    .match(/^(ERR[1-4])$/i);
  return Match ? (Match[1]!.toUpperCase() as PJLinkErr) : null;
}

// ERST value: six ASCII digits in fixed positions: fan, lamp, temperature,
// cover-open, filter, other. Each digit: 0 = ok (or not detectable), 1 =
// warning, 2 = error.
export function ParseErst(Value: unknown): ErstStatus | null {
  const Match = String(Value == null ? '' : Value)
    .trim()
    .match(/^([0-2])([0-2])([0-2])([0-2])([0-2])([0-2])$/);
  if (!Match) return null;
  return {
    Fan: Number(Match[1]),
    Lamp: Number(Match[2]),
    Temperature: Number(Match[3]),
    Cover: Number(Match[4]),
    Filter: Number(Match[5]),
    Other: Number(Match[6]),
  };
}

const ERST_CATEGORIES: Array<{ Key: keyof ErstStatus; Label: string }> = [
  { Key: 'Fan', Label: 'Fan' },
  { Key: 'Lamp', Label: 'Lamp' },
  { Key: 'Temperature', Label: 'Temperature' },
  { Key: 'Cover', Label: 'Cover' },
  { Key: 'Filter', Label: 'Filter' },
  { Key: 'Other', Label: 'Other' },
];

// Human reasons for every reported ERST error (always) and warning (only when
// IncludeWarnings), e.g. ['Fan error', 'Filter warning'].
export function ErstReasons(Erst: ErstStatus, IncludeWarnings: boolean): string[] {
  const Reasons: string[] = [];
  for (const Category of ERST_CATEGORIES) {
    const Level = Erst[Category.Key];
    if (Level === 2) Reasons.push(`${Category.Label} error`);
    else if (Level === 1 && IncludeWarnings) Reasons.push(`${Category.Label} warning`);
  }
  return Reasons;
}

// LAMP value: whitespace-separated `<hours> <state>` pairs, one per lamp (hours
// 0-99999, state 1 = lit). E.g. '8262 1 13451 0' = two lamps.
export function ParseLamps(Value: unknown): LampReading[] {
  const Parts = String(Value == null ? '' : Value)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const Lamps: LampReading[] = [];
  for (let i = 0; i + 1 < Parts.length; i += 2) {
    const Hours = Number(Parts[i]);
    if (!Number.isFinite(Hours)) return [];
    Lamps.push({ Hours, On: Parts[i + 1] === '1' });
  }
  return Lamps;
}

// POWR value: 0 standby, 1 on, 2 cooling, 3 warm-up.
export function ParsePower(Value: unknown): number | null {
  const Str = String(Value == null ? '' : Value).trim();
  return /^[0-3]$/.test(Str) ? Number(Str) : null;
}

export const POWER_LABELS: Record<number, string> = {
  0: 'Standby',
  1: 'On',
  2: 'Cooling',
  3: 'Warming up',
};

export function PowerLabel(Power: number | null): string {
  return Power != null && POWER_LABELS[Power] ? POWER_LABELS[Power] : 'Unknown';
}

// Input codes are two characters: source type + channel. Class 2 channels may
// be alphabetic (11-6Z), so normalise case rather than parsing digits.
export function NormalizeInputCode(Value: unknown): string {
  return String(Value == null ? '' : Value)
    .replace(/\s+/g, '')
    .toUpperCase();
}

const INPUT_TYPE_LABELS: Record<string, string> = {
  '1': 'RGB',
  '2': 'Video',
  '3': 'Digital',
  '4': 'Storage',
  '5': 'Network',
  '6': 'Internal',
};

// Human label for a 2-char input code, e.g. '31' -> 'Digital 1'.
export function InputLabel(Code: unknown): string {
  const Normalized = NormalizeInputCode(Code);
  if (Normalized.length !== 2) return Normalized || 'Unknown';
  const Type = INPUT_TYPE_LABELS[Normalized[0]!];
  return Type ? `${Type} ${Normalized[1]}` : Normalized;
}

// INST value: the input codes this projector actually has, space separated,
// e.g. '11 31 32 51'. Deduplicated and order-preserving; entries that are not
// 2-character codes are dropped rather than offered as a switchable input.
export function ParseInputList(Value: unknown): string[] {
  const Seen = new Set<string>();
  const Codes: string[] = [];
  for (const Part of String(Value == null ? '' : Value)
    .trim()
    .split(/\s+/)) {
    const Code = NormalizeInputCode(Part);
    if (Code.length !== 2 || Seen.has(Code)) continue;
    Seen.add(Code);
    Codes.push(Code);
  }
  return Codes;
}

// --- Line framing --------------------------------------------------------------

// Predicate: consume a single CR (or LF) terminated line.
export function ReadLine(Buf: string): number | null {
  const Idx = Buf.search(/[\r\n]/);
  if (Idx === -1) return null;
  let End = Idx + 1;
  // Swallow a trailing \n of a \r\n pair so it doesn't yield an empty line.
  if (Buf[Idx] === '\r' && Buf[End] === '\n') End++;
  return End;
}

// Predicate: the next non-blank line, together with any blank lines before it
// (some projectors pad between replies).
export function ReadNonBlankLine(Buf: string): number | null {
  let Pos = 0;
  for (;;) {
    const Consumed = ReadLine(Buf.slice(Pos));
    if (Consumed == null) return null;
    const Line = Buf.slice(Pos, Pos + Consumed);
    Pos += Consumed;
    if (Line.trim()) return Pos;
  }
}

// The reply line ReadNonBlankLine consumed, without its terminator.
export function LastNonBlankLine(Reply: string): string {
  const Lines = Reply.split(/\r\n|\r|\n/).filter((Line) => Line.trim());
  return Lines.length ? Lines[Lines.length - 1]! : '';
}
