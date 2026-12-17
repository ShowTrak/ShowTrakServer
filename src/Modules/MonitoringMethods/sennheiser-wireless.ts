// Sennheiser wireless receiver check over Sennheiser Sound Control (SSC v1).
//
// The point is mid-show safety: catch a dying body-pack battery or a lost
// transmitter before the actor goes on.
//
// Protocol: SSC v1 is JSON over UDP, one message per datagram, default port 45
// (Sennheiser SSC developer guides, "SSC Transport Layer Adaptations"). A read
// is the address tree with null leaves; the receiver answers with the same tree
// filled in, and MUST answer every message, with `{"osc":{"error":[...]}}` for
// an address it does not have:
//
//   TX: {"rx1":{"name":null,"carrier":null}}
//   RX: {"rx1":{"name":"LEAD VOX","carrier":578350}}
//
// Which receivers speak it:
//   - Digital 6000 (EM 6000, EM 6000 Dante): Sennheiser TI 1109 v2.2. Two
//     channels; the transmitter is /rxN/skx/* (battery is ["70%","5:12"], an
//     empty array when no transmitter), metering is /mm.
//   - EW-DX EM 2 / EM 2 Dante / EM 4 Dante on firmware < 4.0, or on 4.0+ with
//     SSC v1 ("Legacy Mode") enabled in Sennheiser WSM. Paths per Bitfocus
//     Companion's companion-module-sennheiser-ewdx: /rxN/{name,frequency,mute,
//     warnings}, /mates/txN/{type,mute,battery/{gauge,type,lifetime}},
//     /m/rxN/{rsqi,divi}.
// EW-DX firmware 4.0+ without legacy mode speaks only SSCv2 (HTTPS REST with a
// device password), which this method does not implement; see the report.
//
// The probe is two short phases over one UDP socket: read the device identity,
// then send only that family's queries (both families' when the product is
// unrecognised; every query is a null-argument read, so an unknown address
// costs nothing but an error reply). Replies are deep-merged into one state
// tree. A phase ends when every query has been answered, after QUIET_MS of
// silence, or when the Timeout budget runs out; unanswered queries are re-sent
// once, because UDP may drop them. No subscriptions are made, so the receiver
// keeps no state about this check.
//
// Assertions: battery is on by default; a required transmitter, mute and the
// receiver's own warnings are opt-in. Battery readings are only judged while a
// transmitter is linked: a switched-off spare is not a flat battery.
//
// The SSC transport (queries, reply merging, the probe) is in ./_sennheiser-ssc
// and the parts shared with the Shure check in ./_wireless-receiver-shared.
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import { IsArray, IsRecord } from '@showtrak/protocol/common';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import {
  DetectProfile,
  MAX_CHANNEL,
  MAX_MERGE_DEPTH,
  MergeReply,
  ParseDatagram,
  Path,
  ProbeSsc,
  QUIET_MS,
  QueriesFor,
  Str,
  type Json,
  type SscProfile,
} from './_sennheiser-ssc';
import {
  ChannelsResult,
  ClampSetting,
  EvaluateChannels,
  ParseChannelList,
  ParseReceiverConfig,
  ReceiverChannelCard,
  ReceiverDebug,
  RuntimeLeft,
  TransmitterIssues,
  type Evaluation,
  type ReceiverConfig,
} from './_wireless-receiver-shared';

const ID = 'sennheiser-wireless';

const DEFAULT_PORT = 45;
const DEFAULT_TIMEOUT_MS = 4000;

const DEFAULTS = {
  LowBatteryPercent: 25,
  LowBatteryMinutes: 60,
};

// Re-exported from the modules they moved to, so importers of this module keep
// working.
export type { SscProfile, Evaluation };

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'Port',
    Type: 'number',
    Default: DEFAULT_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'SSC’s UDP port, 45 by default. If a Digital 6000 receiver does not answer on 45, try 6970.',
  },
  {
    Key: 'Channels',
    Label: 'Channels',
    Type: 'list',
    ItemType: 'number',
    Default: [],
    Note: 'Receiver channel numbers to monitor, e.g. 1 and 2. Leave empty to monitor every channel the receiver reports.',
  },
  {
    Key: 'CheckBattery',
    Label: 'Check transmitter battery',
    Type: 'boolean',
    Default: true,
    Note: 'Report Degraded when a monitored channel’s transmitter battery is low or at or below the thresholds. Skipped while no transmitter is linked.',
  },
  {
    Key: 'LowBatteryPercent',
    Label: 'Low battery at (%)',
    Type: 'number',
    Default: DEFAULTS.LowBatteryPercent,
    Min: 0,
    Max: 100,
    VisibleWhen: { Key: 'CheckBattery', Equals: true },
    Note: 'Degraded at or below this charge; 0 turns the percentage check off. Digital 6000 reports only 100/70/30% and “low”, and “low” always counts.',
  },
  {
    Key: 'LowBatteryMinutes',
    Label: 'Low battery at (minutes left)',
    Type: 'number',
    Default: DEFAULTS.LowBatteryMinutes,
    Min: 0,
    Max: 1440,
    VisibleWhen: { Key: 'CheckBattery', Equals: true },
    Note: 'Runtime is only reported for rechargeable packs. Degraded at or below this many minutes; 0 turns the runtime check off.',
  },
  {
    Key: 'RequireTransmitter',
    Label: 'Require transmitter',
    Type: 'boolean',
    Default: false,
    Note: 'Report Degraded when a monitored channel has no transmitter linked. Leave off for spare channels that legitimately have no pack on.',
  },
  {
    Key: 'CheckMute',
    Label: 'Check mute',
    Type: 'boolean',
    Default: false,
    Note: 'Report Degraded when a monitored channel’s receiver output is muted, or its transmitter reports mute (EW-DX only).',
  },
  {
    Key: 'CheckWarnings',
    Label: 'Check receiver warnings',
    Type: 'boolean',
    Default: false,
    Note: 'Report Degraded on the receiver’s own channel warnings, such as low RF signal, RF overload, encryption mismatch or clock errors. Audio peak warnings are ignored.',
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 500,
    Max: 30000,
    Advanced: true,
    Note: 'Budget for the whole probe, including one re-send of any unanswered query.',
  },
];

// --- Config -----------------------------------------------------------------

function ParseConfig(Target: MonitoringTargetLike): ReceiverConfig {
  return ParseReceiverConfig(Target, DEFAULT_PORT, DEFAULT_TIMEOUT_MS);
}

export interface EvaluateOptions {
  Channels: number[];
  CheckBattery: boolean;
  LowBatteryPercent: number;
  LowBatteryMinutes: number;
  RequireTransmitter: boolean;
  CheckMute: boolean;
  CheckWarnings: boolean;
}

function ParseOptions(Target: MonitoringTargetLike): EvaluateOptions {
  const Cfg = (Target && Target.Settings) || {};
  return {
    Channels: ParseChannelList(Cfg.Channels),
    // Battery is the reason this check exists, so an unset toggle counts as on.
    CheckBattery: Cfg.CheckBattery !== false,
    LowBatteryPercent: ClampSetting(Cfg.LowBatteryPercent, 0, 100, DEFAULTS.LowBatteryPercent),
    LowBatteryMinutes: ClampSetting(Cfg.LowBatteryMinutes, 0, 1440, DEFAULTS.LowBatteryMinutes),
    RequireTransmitter: Cfg.RequireTransmitter === true,
    CheckMute: Cfg.CheckMute === true,
    CheckWarnings: Cfg.CheckWarnings === true,
  };
}

// --- Interpretation ---------------------------------------------------------

function Num(Value: unknown): number | null {
  return typeof Value === 'number' && Number.isFinite(Value) ? Value : null;
}

function Bool(Value: unknown): boolean | null {
  return typeof Value === 'boolean' ? Value : null;
}

function StringList(Value: unknown): string[] {
  return Array.isArray(Value)
    ? Value.filter((V): V is string => typeof V === 'string' && V.trim() !== '')
    : [];
}

// "5:12" -> 312; "-:--" or anything else -> null.
function ParseClockMinutes(Value: unknown): number | null {
  const Match = Str(Value).match(/^(\d{1,3}):(\d{2})$/);
  if (!Match) return null;
  return Number(Match[1]) * 60 + Number(Match[2]);
}

export interface SennheiserChannel {
  Number: number;
  Name: string;
  FrequencyMHz: number | null;
  // true = transmitter linked; false = the receiver says none; null = not reported.
  TxPresent: boolean | null;
  TxType: string | null;
  TxName: string | null;
  BatteryPercent: number | null;
  BatteryMinutes: number | null;
  BatteryLow: boolean;
  BatteryType: string | null;
  // Digital 6000's raw state string ("70%", "low"), for display.
  BatteryState: string | null;
  TxMuted: boolean | null;
  RxMuted: boolean | null;
  Warnings: string[];
  LinkQuality: number | null;
  RfLevelsDbm: number[];
  ActiveAntenna: string | null;
}

export interface SennheiserDevice {
  Product: string | null;
  Profile: SscProfile | null;
  Firmware: string | null;
  DeviceName: string | null;
  Channels: SennheiserChannel[];
}

// Digital 6000 /mm row: [RF1, RF1 peak, RF2, RF2 peak, DIV1, DIV2, LQI, AF, AF peak].
// RF dBm = (v − 255) / 2; LQI 0–255 (255 best). Sennheiser TI 1109 §8.100.
function ReadMeter(Row: unknown): {
  RfLevelsDbm: number[];
  LinkQuality: number | null;
  Antenna: string | null;
} {
  if (!Array.isArray(Row)) return { RfLevelsDbm: [], LinkQuality: null, Antenna: null };
  const At = (I: number): number | null => {
    const V = Num(Row[I]);
    return V != null && V >= 0 && V <= 255 ? V : null;
  };
  const Rf = [At(0), At(2)].filter((V): V is number => V != null).map((V) => (V - 255) / 2);
  const Lqi = At(6);
  const Div = [At(4) === 1 ? 'A' : '', At(5) === 1 ? 'B' : ''].join('');
  return {
    RfLevelsDbm: Rf,
    LinkQuality: Lqi != null ? Math.round((Lqi / 255) * 100) : null,
    Antenna: Div || null,
  };
}

function InterpretDigital6000(N: number, Rx: Json, Meter: unknown): SennheiserChannel {
  const Skx = IsRecord(Rx.skx) ? Rx.skx : null;
  const TypeValue = Skx ? Skx.type : undefined;
  const TxType = Array.isArray(TypeValue) ? Str(TypeValue[0]) : Str(TypeValue);
  const TxName = Skx ? Str(Skx.name) : '';
  const Battery = Skx && Array.isArray(Skx.battery) ? Skx.battery : null;
  const BatteryState = Battery ? Str(Battery[0]) : '';
  const PercentMatch = BatteryState.match(/^(\d{1,3})\s*%$/);
  const Warnings = StringList(Rx.active_warnings);
  const Mm = ReadMeter(Meter);

  // NoLink is the receiver's own "no transmitter"; otherwise an empty skx
  // (name "", battery []) means none is linked (TI 1109 §8.21, §8.27).
  let TxPresent: boolean | null = null;
  if (Warnings.includes('NoLink')) TxPresent = false;
  else if (TxType || TxName || (Battery && Battery.length)) TxPresent = true;
  else if (Skx && ('name' in Skx || 'battery' in Skx || 'type' in Skx)) TxPresent = false;

  const Carrier = Num(Rx.carrier);
  return {
    Number: N,
    Name: Str(Rx.name),
    FrequencyMHz: Carrier != null && Carrier > 0 ? Carrier / 1000 : null,
    TxPresent,
    TxType: TxType || null,
    TxName: TxName || null,
    BatteryPercent: PercentMatch ? Math.min(100, Number(PercentMatch[1])) : null,
    BatteryMinutes: Battery ? ParseClockMinutes(Battery[1]) : null,
    BatteryLow: /^low$/i.test(BatteryState) || Warnings.includes('LowBattery'),
    BatteryType: null,
    BatteryState: BatteryState || null,
    TxMuted: null,
    RxMuted: Bool(Rx.audio_mute),
    Warnings,
    LinkQuality: Mm.LinkQuality,
    RfLevelsDbm: Mm.RfLevelsDbm,
    ActiveAntenna: Mm.Antenna,
  };
}

function InterpretEwdx(
  N: number,
  Rx: Json,
  Mate: Json | null,
  Meter: Json | null
): SennheiserChannel {
  const Warnings = StringList(Rx.warnings);
  const Rsqi = Meter ? Num(Meter.rsqi) : null;
  const Divi = Meter ? Num(Meter.divi) : null;
  const MateType = Mate ? Str(Mate.type) : '';
  const KnownType = MateType && !/^(unknown|none|nan)$/i.test(MateType) ? MateType : '';

  // RSQI 0 is "no link" (the Companion module clears the mate on it); the mate
  // values a receiver keeps after the pack is switched off are stale, so the
  // link decides and the mate type is only a fallback when RSQI is missing.
  let TxPresent: boolean | null = null;
  if (Warnings.includes('NoLink')) TxPresent = false;
  else if (Rsqi != null) TxPresent = Rsqi > 0;
  else if (KnownType) TxPresent = true;

  const BatteryNode = Mate && IsRecord(Mate.battery) ? Mate.battery : null;
  const Gauge = BatteryNode ? Num(BatteryNode.gauge) : null;
  const BatteryType = BatteryNode ? Str(BatteryNode.type) : '';
  const Lifetime = BatteryNode ? Num(BatteryNode.lifetime) : null;
  // Runtime is only meaningful for the BA 70 rechargeable pack, which EW-DX
  // reports as battery type "Battery"; for AA cells only the gauge is used.
  const IsPack = /^(battery|ba\s*70|accu)/i.test(BatteryType);

  const Frequency = Num(Rx.frequency);
  return {
    Number: N,
    Name: Str(Rx.name),
    FrequencyMHz: Frequency != null && Frequency > 0 ? Frequency / 1000 : null,
    TxPresent,
    TxType: KnownType || null,
    TxName: (Mate && Str(Mate.name)) || null,
    BatteryPercent: Gauge != null && Gauge >= 0 && Gauge <= 100 ? Gauge : null,
    BatteryMinutes: IsPack && Lifetime != null && Lifetime >= 0 ? Math.round(Lifetime) : null,
    BatteryLow: Warnings.some((W) => /low\s*_?batt/i.test(W)),
    BatteryType: BatteryType || null,
    BatteryState: null,
    TxMuted: Mate ? Bool(Mate.mute) : null,
    RxMuted: Bool(Rx.mute),
    Warnings,
    LinkQuality: Rsqi != null && Rsqi >= 0 && Rsqi <= 100 ? Rsqi : null,
    RfLevelsDbm: [],
    ActiveAntenna: Divi === 1 ? 'A' : Divi === 2 ? 'B' : null,
  };
}

// Turn the merged reply tree into channels. Pure.
function InterpretState(State: Json): SennheiserDevice {
  const Product = Str(Path(State, 'device', 'identity', 'product')) || null;
  let Profile = DetectProfile(Product);
  if (!Profile) {
    // Unrecognised or missing product: infer from the shape of what answered.
    const HasD6000 = [1, 2].some((N) => {
      const Rx = State[`rx${N}`];
      return IsRecord(Rx) && ('carrier' in Rx || 'skx' in Rx || 'audio_mute' in Rx);
    });
    if (HasD6000 || 'mm' in State) Profile = 'Digital 6000';
    else if ('mates' in State || 'm' in State) Profile = 'EW-DX';
  }

  const Channels: SennheiserChannel[] = [];
  const Max = Profile === 'Digital 6000' ? 2 : MAX_CHANNEL;
  for (let N = 1; N <= Max; N++) {
    const Rx = State[`rx${N}`];
    if (!IsRecord(Rx) || !Object.keys(Rx).length) continue;
    if (Profile === 'Digital 6000') {
      const Mm = IsArray(State.mm) ? State.mm[N - 1] : undefined;
      Channels.push(InterpretDigital6000(N, Rx, Mm));
    } else {
      const Mate = Path(State, 'mates', `tx${N}`);
      const Meter = Path(State, 'm', `rx${N}`);
      Channels.push(
        InterpretEwdx(N, Rx, IsRecord(Mate) ? Mate : null, IsRecord(Meter) ? Meter : null)
      );
    }
  }

  return {
    Product,
    Profile,
    Firmware: Str(Path(State, 'device', 'identity', 'version')) || null,
    DeviceName: Str(Path(State, 'device', 'name')) || null,
    Channels,
  };
}

// --- Evaluation -------------------------------------------------------------

// Receiver warnings handled elsewhere (battery, link) or too transient to alert
// on (an audio peak flaps with every loud line).
const WARNINGS_HANDLED_ELSEWHERE = new Set(['NoLink', 'LowBattery', 'AFPeak', 'AfPeak']);

const WARNING_LABELS: Record<string, string> = {
  RFPeak: 'RF overload',
  LowSignal: 'low RF signal',
  Aes256Error: 'encryption mismatch',
  BadClock: 'clock error',
  NoClock: 'clock error',
  AnTxYBNCShorted: 'antenna BNC short',
};

function WarningLabel(Warning: string): string {
  return WARNING_LABELS[Warning] ?? Warning;
}

function BatteryIssue(Ch: SennheiserChannel, Options: EvaluateOptions): string | null {
  const Parts: string[] = [];
  const PercentLow =
    Options.LowBatteryPercent > 0 &&
    Ch.BatteryPercent != null &&
    Ch.BatteryPercent <= Options.LowBatteryPercent;
  if (PercentLow) Parts.push(`${Ch.BatteryPercent}%`);
  else if (Ch.BatteryLow) Parts.push('low');
  if (
    Options.LowBatteryMinutes > 0 &&
    Ch.BatteryMinutes != null &&
    Ch.BatteryMinutes <= Options.LowBatteryMinutes
  ) {
    Parts.push(`${Ch.BatteryMinutes} min left`);
  }
  return Parts.length ? `battery ${Parts.join(', ')}` : null;
}

function ChannelIssues(Ch: SennheiserChannel, Options: EvaluateOptions): string[] {
  const Issues = TransmitterIssues(Ch, Options, BatteryIssue);
  if (Options.CheckWarnings) {
    const Labels = new Set(
      Ch.Warnings.filter((W) => !WARNINGS_HANDLED_ELSEWHERE.has(W)).map(WarningLabel)
    );
    Issues.push(...Labels);
  }
  return Issues;
}

// Same contract as the Shure check's EvaluateShure. Pure.
function EvaluateSennheiser(Device: SennheiserDevice, Options: EvaluateOptions): Evaluation {
  return EvaluateChannels(Device.Channels, Options, ChannelIssues);
}

// --- Run --------------------------------------------------------------------

export interface SennheiserChannelResult extends SennheiserChannel {
  Monitored: boolean;
  Issues: string[];
}

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };

  const Probe = await ProbeSsc(Config);
  if (!Probe.Ok) {
    return { Success: false, ...(Probe.Refused ? { Degraded: true } : {}), Error: Probe.Error };
  }
  if (Probe.JsonReplies === 0) {
    return {
      Success: true,
      Degraded: true,
      DegradedReason: 'Responded, but not with Sennheiser SSC (JSON)',
      LatencyMs: Probe.LatencyMs,
    };
  }

  const Device = InterpretState(Probe.State);
  const Base: MonitoringResult = {
    Success: true,
    LatencyMs: Probe.LatencyMs,
    Model: Device.Product,
    Family: Device.Profile,
    DeviceId: Device.DeviceName,
    Firmware: Device.Firmware,
    Partial: Probe.Partial,
  };
  if (!Device.Channels.length) {
    return {
      ...Base,
      Channels: [],
      Degraded: true,
      DegradedReason: 'Responded, but reported no receiver channels',
    };
  }

  const Eval = EvaluateSennheiser(Device, ParseOptions(Target));
  return ChannelsResult(Base, Device.Channels, Eval);
}

// --- Debug ------------------------------------------------------------------

function FormatBattery(Ch: SennheiserChannelResult): string {
  const Parts: string[] = [];
  if (Ch.BatteryPercent != null) Parts.push(`${Ch.BatteryPercent}%`);
  else if (Ch.BatteryState) Parts.push(Ch.BatteryState);
  if (Ch.BatteryMinutes != null) Parts.push(RuntimeLeft(Ch.BatteryMinutes));
  if (Ch.BatteryLow && !Parts.includes('low')) Parts.push('low');
  if (Ch.BatteryType) Parts.push(Ch.BatteryType);
  return Parts.length ? Parts.join(' · ') : '-';
}

function ChannelCard(Ch: SennheiserChannelResult): string {
  const Rf: string[] = [];
  if (Ch.RfLevelsDbm.length) Rf.push(Ch.RfLevelsDbm.map((V) => `${V} dBm`).join(' / '));
  if (Ch.LinkQuality != null) Rf.push(`link ${Ch.LinkQuality}%`);
  if (Ch.ActiveAntenna) Rf.push(`antenna ${Ch.ActiveAntenna}`);
  return ReceiverChannelCard(Ch, {
    Transmitter:
      Ch.TxPresent === false
        ? 'None'
        : [Ch.TxType, Ch.TxName].filter(Boolean).join(' · ') || (Ch.TxPresent ? 'Linked' : '-'),
    Battery: FormatBattery,
    Rf,
    Warnings: Ch.Warnings,
  });
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  return ReceiverDebug(Result, ParseConfig(Target), {
    HostSuffix: ' (UDP)',
    DeviceIdLabel: 'Device name',
    PartialNote: 'Some queries were not answered before the timeout; readings may be incomplete.',
    ChannelCard,
  });
}

export const Name = 'Wireless Receiver (Sennheiser)';
export const Description =
  'Reads every channel of a Sennheiser Digital 6000 or EW-DX receiver over Sennheiser Sound Control (SSC, UDP 45), covering transmitter link, battery level and runtime, mute and receiver warnings, and reports Degraded when a monitored channel’s battery is low. Read-only: it sends only queries.';
export const Group = 'Sound';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ParseOptions,
  ParseChannelList,
  DetectProfile,
  QueriesFor,
  MergeReply,
  ParseDatagram,
  ParseClockMinutes,
  ReadMeter,
  InterpretState,
  ChannelIssues,
  EvaluateSennheiser,
  ProbeSsc,
  QUIET_MS,
  MAX_MERGE_DEPTH,
};
export { ID, Settings, Run, Debug };
