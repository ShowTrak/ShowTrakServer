// Behringer WING protocol (the notes are in ./behringer-wing): the connection
// settings, the strip address map and the decoders for the console's replies.
import net from 'net';
import type { OscMessage } from './_osc-shared';
import type { MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';

export const DEFAULT_WING_OSC_PORT = 2223;
export const DEFAULT_TIMEOUT_MS = 4000;
// At most this many strips are read per probe (three small reads each).
export const MAX_MONITORED_STRIPS = 32;
// The documented fader floor: -oo reads back as -144 dB.
export const FADER_MINUS_INF_DB = -144;

export const AES50_PORTS = ['A', 'B', 'C'] as const;
export type Aes50Port = (typeof AES50_PORTS)[number];

// --- Config -----------------------------------------------------------------

export interface WingConfig {
  Address: string;
  Port: number;
  TimeoutMs: number;
}

export function ParseConfig(Target: MonitoringTargetLike): WingConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number(Cfg.Port);
  const Timeout = Number(Cfg.Timeout);
  return {
    Address: String((Target && Target.Address) || '').trim(),
    Port: Number.isFinite(Port) && Port > 0 ? Math.floor(Port) : DEFAULT_WING_OSC_PORT,
    TimeoutMs: Number.isFinite(Timeout) && Timeout > 0 ? Math.floor(Timeout) : DEFAULT_TIMEOUT_MS,
  };
}

// Shared by Run and RunAction: the reason a config cannot be used, or null.
export function ValidateConfig(Config: WingConfig): string | null {
  return AddressPortError(Config);
}

// --- Strips -------------------------------------------------------------------

export type StripKind = 'ch' | 'aux' | 'bus' | 'main' | 'mtx' | 'dca' | 'mgrp';

export const STRIP_KINDS: Record<
  StripKind,
  { Label: string; Count: number; NameLeaf: string; HasFader: boolean }
> = {
  ch: { Label: 'Ch', Count: 40, NameLeaf: '$name', HasFader: true },
  aux: { Label: 'Aux', Count: 8, NameLeaf: '$name', HasFader: true },
  bus: { Label: 'Bus', Count: 16, NameLeaf: '$name', HasFader: true },
  main: { Label: 'Main', Count: 4, NameLeaf: '$name', HasFader: true },
  mtx: { Label: 'Mtx', Count: 8, NameLeaf: '$name', HasFader: true },
  dca: { Label: 'DCA', Count: 16, NameLeaf: 'name', HasFader: true },
  mgrp: { Label: 'Mgrp', Count: 8, NameLeaf: 'name', HasFader: false },
};

// Words an operator might type for each strip kind.
const KIND_ALIASES: Record<string, StripKind> = {
  ch: 'ch',
  channel: 'ch',
  aux: 'aux',
  bus: 'bus',
  main: 'main',
  mtx: 'mtx',
  matrix: 'mtx',
  dca: 'dca',
  mgrp: 'mgrp',
  mutegroup: 'mgrp',
  mg: 'mgrp',
};

export interface StripRef {
  Kind: StripKind;
  Number: number;
}

// "Ch 12", "ch12", "ch.12", "Mute group 2" -> { Kind, Number }; null when the
// kind is unknown or the number is outside the documented range.
export function ParseStrip(Value: unknown): StripRef | null {
  const Text = String(Value == null ? '' : Value)
    .trim()
    .toLowerCase();
  const Match = /^([a-z][a-z ]*?)[\s./_-]*(\d{1,3})$/.exec(Text);
  if (!Match) return null;
  const Kind = KIND_ALIASES[Match[1]!.replace(/\s+/g, '')];
  if (!Kind) return null;
  const N = Number(Match[2]);
  if (!Number.isInteger(N) || N < 1 || N > STRIP_KINDS[Kind].Count) return null;
  return { Kind, Number: N };
}

export function StripKey(Ref: StripRef): string {
  return `${STRIP_KINDS[Ref.Kind].Label} ${Ref.Number}`;
}

export function StripPath(Ref: StripRef, Leaf: string): string {
  return `/${Ref.Kind}/${Ref.Number}/${Leaf}`;
}

export function StripLabel(State: { Strip: string; Name: string | null }): string {
  return State.Name ? `${State.Strip} (${State.Name})` : State.Strip;
}

// The listed strips, de-duplicated and capped, plus the entries that did not
// parse (so EvaluateHealth can name them instead of silently ignoring them).
export function ParseStripList(Value: unknown): { Strips: StripRef[]; Invalid: string[] } {
  const Raw = Array.isArray(Value) ? Value : Value == null || Value === '' ? [] : [Value];
  const Strips: StripRef[] = [];
  const Invalid: string[] = [];
  const Seen = new Set<string>();
  for (const Item of Raw) {
    const Text = String(Item == null ? '' : Item).trim();
    if (!Text) continue;
    const Ref = ParseStrip(Text);
    if (!Ref) {
      Invalid.push(Text);
      continue;
    }
    const Key = StripKey(Ref);
    if (Seen.has(Key) || Strips.length >= MAX_MONITORED_STRIPS) continue;
    Seen.add(Key);
    Strips.push(Ref);
  }
  return { Strips, Invalid };
}

export function ParseAes50Ports(Value: unknown): { Ports: Aes50Port[]; Invalid: string[] } {
  const Raw = Array.isArray(Value) ? Value : Value == null || Value === '' ? [] : [Value];
  const Ports: Aes50Port[] = [];
  const Invalid: string[] = [];
  for (const Item of Raw) {
    const Text = String(Item == null ? '' : Item)
      .trim()
      .toUpperCase()
      .replace(/^AES50\s*/, '');
    if (!Text) continue;
    if ((AES50_PORTS as readonly string[]).includes(Text)) {
      if (!Ports.includes(Text as Aes50Port)) Ports.push(Text as Aes50Port);
    } else {
      Invalid.push(String(Item).trim());
    }
  }
  return { Ports, Invalid };
}

// --- Value decoding -----------------------------------------------------------

export interface WingInfo {
  Ip: string;
  Name: string;
  Model: string;
  Serial: string;
  Firmware: string;
}

// Decode the `/?` signature string. Null unless it starts with WING and carries
// all five fields; that shape is the fingerprint.
export function ParseWingInfo(Msg: OscMessage): WingInfo | null {
  if (Msg.Address !== '/?' || typeof Msg.Args[0] !== 'string') return null;
  const Parts = Msg.Args[0].split(',');
  if (Parts.length < 6 || Parts[0]!.trim().toUpperCase() !== 'WING') return null;
  const Ip = Parts[1]!.trim();
  return {
    Ip: net.isIP(Ip) ? Ip : '',
    Name: Parts[2]!.trim(),
    Model: Parts[3]!.trim(),
    Serial: Parts[4]!.trim(),
    // The firmware is the last field; keep any comma inside it.
    Firmware: Parts.slice(5).join(',').trim(),
  };
}

const MODEL_LABELS: Record<string, string> = {
  'ngc-full': 'WING',
  'wing-bk': 'WING BK',
  'wing-rack': 'WING Rack',
  'wing-compact': 'WING Compact',
};

export function ModelLabel(Model: string | null): string | null {
  if (!Model) return null;
  return MODEL_LABELS[Model.toLowerCase()] || Model;
}

// An int parameter (`,sfi text raw value`) as a number. A bare `,i` or a
// numeric text is accepted defensively. Null when nothing numeric came back.
export function ParseIntValue(Msg: OscMessage | undefined): number | null {
  if (!Msg) return null;
  const Args = Msg.Args;
  if (Args.length >= 3 && typeof Args[2] === 'number' && Number.isFinite(Args[2])) return Args[2];
  for (const Arg of Args) {
    if (typeof Arg === 'number' && Number.isFinite(Arg)) return Arg;
    if (typeof Arg === 'boolean') return Arg ? 1 : 0;
  }
  if (typeof Args[0] === 'string' && /^-?\d+$/.test(Args[0].trim())) return Number(Args[0]);
  return null;
}

export function ParseSwitch(Msg: OscMessage | undefined): boolean | null {
  const N = ParseIntValue(Msg);
  return N == null ? null : N !== 0;
}

// A float parameter (`,sff text raw value`) as its dB value; text `-oo` is the
// documented -144 floor. A bare `,f` is accepted defensively.
export function ParseDb(Msg: OscMessage | undefined): number | null {
  if (!Msg) return null;
  const Args = Msg.Args;
  if (Args.length >= 3 && typeof Args[2] === 'number' && Number.isFinite(Args[2])) {
    return Math.max(FADER_MINUS_INF_DB, Args[2]);
  }
  if (Args.length === 1 && typeof Args[0] === 'number' && Number.isFinite(Args[0])) {
    return Math.max(FADER_MINUS_INF_DB, Args[0]);
  }
  if (typeof Args[0] === 'string') {
    const Text = Args[0].trim();
    if (Text === '-oo') return FADER_MINUS_INF_DB;
    const N = Number.parseFloat(Text);
    if (Number.isFinite(N)) return Math.max(FADER_MINUS_INF_DB, N);
  }
  return null;
}

export function ParseText(Msg: OscMessage | undefined): string | null {
  if (!Msg || typeof Msg.Args[0] !== 'string') return null;
  return Msg.Args[0].trim();
}

// `/$globals/clkrate` is documented as the string 48000.0 / 44100.0.
export function ParseSampleRate(Msg: OscMessage | undefined): number | null {
  if (!Msg) return null;
  const First = Msg.Args[0];
  const N = typeof First === 'number' ? First : Number.parseFloat(String(First ?? ''));
  return Number.isFinite(N) && N > 0 ? Math.round(N) : null;
}
