// Pieces shared by the wireless receiver checks (./sennheiser-wireless over
// SSC, ./shure-wireless over Shure's command strings): config and channel-list
// parsing, the per-channel evaluation and results, and the parts of the debug
// panel that do not depend on the receiver. Green-GO (./greengo) reads its
// member list with the same channel-list parser.
//
// Nothing here talks to a device; each check keeps its own protocol, its own
// readings and its own battery and warning rules.
import { Card, FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import type { MonitoringResult, MonitoringTargetLike } from './types';

// --- Config -----------------------------------------------------------------

export interface ReceiverConfig {
  Address: string;
  Port: number;
  TimeoutMs: number;
}

export function ParseReceiverConfig(
  Target: MonitoringTargetLike,
  DefaultPort: number,
  DefaultTimeoutMs: number
): ReceiverConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number(Cfg.Port);
  const Timeout = Number(Cfg.Timeout);
  return {
    Address: Target && Target.Address ? String(Target.Address).trim() : '',
    Port: Number.isFinite(Port) && Port > 0 ? Math.trunc(Port) : DefaultPort,
    TimeoutMs: Number.isFinite(Timeout) && Timeout > 0 ? Math.max(500, Timeout) : DefaultTimeoutMs,
  };
}

// Parse a channel-list setting. The editor stores a list as an array of
// strings or numbers; a comma-separated string is accepted too. Entries that
// are not a whole number from 1 to Max are dropped, and the result is sorted
// and de-duplicated.
export function ParseChannelList(Value: unknown, Max = 99): number[] {
  const Raw: unknown[] = Array.isArray(Value)
    ? Value
    : typeof Value === 'string'
      ? Value.split(/[\s,;]+/)
      : typeof Value === 'number'
        ? [Value]
        : [];
  const Out = new Set<number>();
  for (const Item of Raw) {
    const N = Number(typeof Item === 'string' ? Item.trim() : Item);
    if (Number.isInteger(N) && N >= 1 && N <= Max) Out.add(N);
  }
  return [...Out].sort((A, B) => A - B);
}

// A whole-number option clamped to Min..Max, or Fallback when it is not a number.
export function ClampSetting(Value: unknown, Min: number, Max: number, Fallback: number): number {
  const N = Number(Value);
  return Number.isFinite(N) ? Math.min(Max, Math.max(Min, Math.trunc(N))) : Fallback;
}

// --- Evaluation -------------------------------------------------------------

// What every receiver channel reports, whichever protocol it came over.
export interface ReceiverChannel {
  Number: number;
  Name: string;
  FrequencyMHz: number | null;
  // true = transmitter linked; false = the receiver says none; null = not reported.
  TxPresent: boolean | null;
  TxMuted: boolean | null;
  RxMuted: boolean | null;
}

// The options every receiver check has.
export interface ReceiverOptions {
  Channels: number[];
  CheckBattery: boolean;
  RequireTransmitter: boolean;
  CheckMute: boolean;
  CheckWarnings: boolean;
}

export function ChannelLabel(N: number, Name: string): string {
  return Name ? `Ch ${N} (${Name})` : `Ch ${N}`;
}

// The transmitter, battery and mute issues of one channel, per the enabled
// options; the caller adds its receiver's own warnings. The battery is only
// judged while a transmitter is linked: a switched-off spare is not a flat
// battery.
export function TransmitterIssues<C extends ReceiverChannel, O extends ReceiverOptions>(
  Ch: C,
  Options: O,
  BatteryIssue: (Ch: C, Options: O) => string | null
): string[] {
  const Issues: string[] = [];
  if (Ch.TxPresent === false) {
    if (Options.RequireTransmitter) Issues.push('no transmitter');
  } else if (Ch.TxPresent === true) {
    if (Options.CheckBattery) {
      const Battery = BatteryIssue(Ch, Options);
      if (Battery) Issues.push(Battery);
    }
    if (Options.CheckMute && Ch.TxMuted === true) Issues.push('transmitter muted');
  }
  if (Options.CheckMute && Ch.RxMuted === true) Issues.push('receiver output muted');
  return Issues;
}

export interface Evaluation {
  Reasons: string[];
  Monitored: number[];
  Missing: number[];
  Issues: Record<number, string[]>;
}

// Turn an interpreted receiver's channels into reasons. Monitors the configured
// channels (or all reported ones); a configured channel the receiver does not
// report is itself a reason, since it means the check is watching nothing. Pure.
export function EvaluateChannels<C extends ReceiverChannel, O extends ReceiverOptions>(
  Channels: C[],
  Options: O,
  ChannelIssues: (Ch: C, Options: O) => string[]
): Evaluation {
  const Reported = new Map(Channels.map((Ch) => [Ch.Number, Ch]));
  const Monitored = Options.Channels.length ? Options.Channels : [...Reported.keys()];
  const Reasons: string[] = [];
  const Missing: number[] = [];
  const Issues: Record<number, string[]> = {};
  for (const N of Monitored) {
    const Ch = Reported.get(N);
    if (!Ch) {
      Missing.push(N);
      Reasons.push(`Ch ${N}: not reported by this receiver`);
      continue;
    }
    const List = ChannelIssues(Ch, Options);
    Issues[N] = List;
    if (List.length) Reasons.push(`${ChannelLabel(N, Ch.Name)}: ${List.join(', ')}`);
  }
  return { Reasons, Monitored, Missing, Issues };
}

// --- Run --------------------------------------------------------------------

export interface ReceiverChannelResult extends ReceiverChannel {
  Monitored: boolean;
  Issues: string[];
}

// The check's result: Base plus every reported channel, marked monitored or
// not with its issues, and Degraded when any monitored channel has a reason.
export function ChannelsResult<C extends ReceiverChannel>(
  Base: MonitoringResult,
  Channels: C[],
  Eval: Evaluation
): MonitoringResult {
  const MonitoredSet = new Set(Eval.Monitored);
  const Results: Array<C & { Monitored: boolean; Issues: string[] }> = Channels.map((Ch) => ({
    ...Ch,
    Monitored: MonitoredSet.has(Ch.Number),
    Issues: Eval.Issues[Ch.Number] ?? [],
  }));

  return {
    ...Base,
    Channels: Results,
    MissingChannels: Eval.Missing,
    ...(Eval.Reasons.length ? { Degraded: true, DegradedReason: Eval.Reasons.join('; ') } : {}),
  };
}

// --- Debug ------------------------------------------------------------------

// A battery runtime in minutes as "h:mm left".
export function RuntimeLeft(Minutes: number): string {
  return `${Math.floor(Minutes / 60)}:${String(Minutes % 60).padStart(2, '0')} left`;
}

function ChannelBadge(Ch: ReceiverChannelResult): string {
  if (!Ch.Monitored) return Pill('muted', 'Not monitored');
  if (Ch.Issues.length) return Pill('warning', Ch.Issues[0] ?? 'Issue');
  if (Ch.TxPresent === false) return Pill('muted', 'No transmitter');
  return Pill('success', 'OK');
}

// What a receiver check shows of one channel beyond the common rows.
export interface ChannelCardParts<C extends ReceiverChannelResult> {
  Transmitter: string;
  // Only asked while a transmitter may be present.
  Battery: (Ch: C) => string;
  Rf: string[];
  Warnings: string[];
}

export function ReceiverChannelCard<C extends ReceiverChannelResult>(
  Ch: C,
  Parts: ChannelCardParts<C>
): string {
  const Mute: string[] = [];
  if (Ch.TxMuted != null) Mute.push(`TX ${Ch.TxMuted ? 'muted' : 'on'}`);
  if (Ch.RxMuted != null) Mute.push(`RX ${Ch.RxMuted ? 'muted' : 'on'}`);

  const Body = Rows([
    TextRow('Frequency', Ch.FrequencyMHz != null ? `${Ch.FrequencyMHz.toFixed(3)} MHz` : '-'),
    TextRow('Transmitter', Parts.Transmitter),
    Ch.TxPresent !== false ? TextRow('Battery', Parts.Battery(Ch)) : null,
    Parts.Rf.length ? TextRow('RF', Parts.Rf.join(' · ')) : null,
    Mute.length ? TextRow('Mute', Mute.join(' · ')) : null,
    Parts.Warnings.length ? TextRow('Warnings', Parts.Warnings.join(', ')) : null,
    Ch.Issues.length > 1 ? TextRow('Issues', Ch.Issues.join(', ')) : null,
  ]);
  return Card({
    Title: Ch.Name ? `Ch ${Ch.Number} · ${Ch.Name}` : `Ch ${Ch.Number}`,
    Badge: ChannelBadge(Ch),
    BodyHtml: `<div class="mt-1">${Body}</div>`,
  });
}

// How one receiver check's debug panel differs from the other's.
export interface ReceiverDebugParts<C extends ReceiverChannelResult> {
  // Appended to the host:port row, e.g. ' (UDP)'.
  HostSuffix: string;
  DeviceIdLabel: string;
  // Shown when the result is Partial.
  PartialNote: string;
  ChannelCard: (Ch: C) => string;
}

export function ReceiverDebug<C extends ReceiverChannelResult>(
  Result: MonitoringResult,
  Config: ReceiverConfig,
  Parts: ReceiverDebugParts<C>
): string {
  const Online = !!(Result && Result.Success === true);
  const Degraded = !!(Result && Result.Degraded);
  const StatusPill = HealthPill(Result, 'Healthy', false);
  const Text = (Value: unknown): string => (Value == null || Value === '' ? '' : String(Value));

  const Head = Rows([
    TextRow('Host', `${Config.Address || '-'}:${Config.Port}${Parts.HostSuffix}`),
    Row('Status', StatusPill),
    Online && Text(Result.Model || Result.Family)
      ? TextRow('Receiver', [Text(Result.Model), Text(Result.Family)].filter(Boolean).join(' · '))
      : null,
    Online && Text(Result.DeviceId) ? TextRow(Parts.DeviceIdLabel, Text(Result.DeviceId)) : null,
    Online && Text(Result.Firmware) ? TextRow('Firmware', Text(Result.Firmware)) : null,
    Online && Result.LatencyMs != null
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : null,
    Online && Degraded && Result.DegradedReason
      ? TextRow('Reason', Text(Result.DegradedReason))
      : null,
    !Online
      ? TextRow('Error', Text(Result && Result.Error) || 'Failed to reach the receiver')
      : null,
  ]);

  if (!Online) return Head;
  const Channels = Array.isArray(Result.Channels) ? (Result.Channels as C[]) : [];
  if (!Channels.length)
    return Head + '<div class="mt-2">' + Note('No channels reported') + '</div>';

  const Missing = Array.isArray(Result.MissingChannels) ? (Result.MissingChannels as number[]) : [];
  return (
    Head +
    (Result.Partial ? '<div class="mt-2">' + Note(Parts.PartialNote) + '</div>' : '') +
    `<div class="text-muted small mt-2 mb-1">Channels (${Channels.length})</div>` +
    `<div class="d-grid gap-1">${Channels.map(Parts.ChannelCard).join('')}</div>` +
    (Missing.length
      ? '<div class="mt-2">' +
        Note(`Not reported by this receiver: ${Missing.map((N) => `Ch ${N}`).join(', ')}`) +
        '</div>'
      : '')
  );
}
