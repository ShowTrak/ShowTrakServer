// Shure wireless receiver check (ULX-D, QLX-D, SLX-D, Axient Digital).
//
// The point is mid-show safety: catch a dying body-pack battery or a lost
// transmitter before the actor goes on, not after the desk loses the channel.
//
// Protocol: Shure's third-party "command strings" on TCP 2202. Every message is
// ASCII framed by angle brackets, e.g.
//
//   < GET 0 ALL >                       request, channel 0 = every channel
//   < REP FW_VER {2.1.15              } >     device property (no index)
//   < REP 2 CHAN_NAME {Lead Vox} >           channel property
//   < REP 2 BATT_BARS 004 >                  numeric, zero-padded
//   < REP 1 RSSI 1 083 >                     AD/SLX per-antenna RSSI
//   < REP 1 SLOT_BATT_BARS 3 255 >           AD transmitter slot (ignored)
//   < SAMPLE 1 ALL XB 096 038 >              metering, only when METER_RATE is set
//
// `GET 0 ALL` makes the receiver report every device property and every
// channel property, metered ones included (Shure ULX-D / SLX-D / AD command
// string guides). There is no end-of-reply marker, so the probe reads REP lines
// until the receiver goes quiet for QUIET_MS, or the Timeout budget runs out,
// in which case whatever arrived is still evaluated. SAMPLE lines (sent only if
// some other controller enabled metering) do not hold the session open.
//
// Read-only by construction: the probe sends nothing but `< GET 0 ALL >`. It
// never sets METER_RATE (a receiver-wide setting other controllers rely on), so
// RF levels come only from the metered values GET ALL reports.
//
// Family differences the parser absorbs (key names, from Shure's guides and
// Bitfocus Companion's companion-module-shure-wireless):
//   ULX-D / QLX-D : TX_TYPE, BATT_BARS, BATT_CHARGE, BATT_RUN_TIME, BATT_TYPE,
//                   TX_MUTE_STATUS (ULXD6/8 only), RF_INT_DET, ENCRYPTION_WARNING,
//                   RX_RF_LVL (dBm = value − 128), RF_ANTENNA
//   SLX-D         : TX_MODEL, TX_BATT_BARS, TX_BATT_MINS, RSSI (dBm = value − 120)
//   Axient Digital: TX_MODEL, TX_BATT_BARS, TX_BATT_CHARGE_PERCENT, TX_BATT_MINS,
//                   TX_BATT_TYPE, TX_MUTE_MODE_STATUS, INTERFERENCE_STATUS(2),
//                   ENCRYPTION_STATUS, UNREGISTERED_TX_STATUS, CHAN_QUALITY, RSSI
// Sentinels mean "unknown", never zero: 255 for bars/percent/quality, 65535 for
// minutes (65534 = calculating, 65533 = battery communication warning), and
// UNKN / UNKNOWN for strings.
//
// Assertions: battery is on by default (the reason this check exists); a
// required transmitter, mute and RF warnings are opt-in. Battery readings are
// only judged while a transmitter is present; a switched-off spare pack is not
// a flat battery, and that is what Require transmitter is for.
//
// The command-string parsing and the probe session are in
// ./_shure-command-strings, and the parts shared with the Sennheiser check in
// ./_wireless-receiver-shared.
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import {
  ParseCapture,
  ParseReport,
  ProbeShure,
  QUIET_MS,
  SplitMessages,
  Tokenise,
  type ShureReport,
  type ShureSnapshot,
} from './_shure-command-strings';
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

const ID = 'shure-wireless';

const DEFAULT_PORT = 2202;
const DEFAULT_TIMEOUT_MS = 4000;

const DEFAULTS = {
  LowBatteryBars: 1,
  LowBatteryMinutes: 60,
};

// Re-exported from the modules they moved to, so importers of this module keep
// working.
export type { ShureReport, ShureSnapshot, Evaluation };

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'Port',
    Type: 'number',
    Default: DEFAULT_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
  },
  {
    Key: 'Channels',
    Label: 'Channels',
    Type: 'list',
    ItemType: 'number',
    Default: [],
    Note: 'Receiver channel numbers to monitor, e.g. 1 and 3. Leave empty to monitor every channel the receiver reports.',
  },
  {
    Key: 'CheckBattery',
    Label: 'Check transmitter battery',
    Type: 'boolean',
    Default: true,
    Note: 'Report Degraded when a monitored channel’s transmitter battery is at or below the thresholds. Skipped while no transmitter is on.',
  },
  {
    Key: 'LowBatteryBars',
    Label: 'Low battery at (bars)',
    Type: 'number',
    Default: DEFAULTS.LowBatteryBars,
    Min: 0,
    Max: 5,
    VisibleWhen: { Key: 'CheckBattery', Equals: true },
    Note: 'Every model reports battery as 0–5 bars. Degraded at or below this many bars; 0 turns the bar check off.',
  },
  {
    Key: 'LowBatteryMinutes',
    Label: 'Low battery at (minutes left)',
    Type: 'number',
    Default: DEFAULTS.LowBatteryMinutes,
    Min: 0,
    Max: 1440,
    VisibleWhen: { Key: 'CheckBattery', Equals: true },
    Note: 'Runtime is only reported for Shure rechargeable packs. Degraded at or below this many minutes; 0 turns the runtime check off.',
  },
  {
    Key: 'RequireTransmitter',
    Label: 'Require transmitter',
    Type: 'boolean',
    Default: false,
    Note: 'Report Degraded when a monitored channel is not receiving a transmitter. Leave off for spare channels that legitimately have no pack on.',
  },
  {
    Key: 'CheckMute',
    Label: 'Check mute',
    Type: 'boolean',
    Default: false,
    Note: 'Report Degraded when a monitored channel’s receiver output is muted, or its transmitter reports mute (ULXD6/ULXD8 and Axient Digital transmitters only).',
  },
  {
    Key: 'CheckWarnings',
    Label: 'Check RF warnings',
    Type: 'boolean',
    Default: false,
    Note: 'Report Degraded on detected RF interference, an encryption mismatch, or an unregistered Axient Digital transmitter.',
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 500,
    Max: 30000,
    Advanced: true,
    Note: 'Budget for the whole probe: connecting and reading every report.',
  },
];

// --- Config -----------------------------------------------------------------

function ParseConfig(Target: MonitoringTargetLike): ReceiverConfig {
  return ParseReceiverConfig(Target, DEFAULT_PORT, DEFAULT_TIMEOUT_MS);
}

export interface EvaluateOptions {
  Channels: number[];
  CheckBattery: boolean;
  LowBatteryBars: number;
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
    LowBatteryBars: ClampSetting(Cfg.LowBatteryBars, 0, 5, DEFAULTS.LowBatteryBars),
    LowBatteryMinutes: ClampSetting(Cfg.LowBatteryMinutes, 0, 1440, DEFAULTS.LowBatteryMinutes),
    RequireTransmitter: Cfg.RequireTransmitter === true,
    CheckMute: Cfg.CheckMute === true,
    CheckWarnings: Cfg.CheckWarnings === true,
  };
}

// --- Interpretation ---------------------------------------------------------

// `{Lead Vox      }` -> `Lead Vox`. Bare values are returned trimmed.
function Unquote(Value: string | undefined): string {
  if (Value == null) return '';
  const V = Value.trim();
  const Inner = V.startsWith('{') ? V.slice(1, V.endsWith('}') ? -1 : undefined) : V;
  return Inner.trim();
}

function IsUnknownText(Value: string): boolean {
  return /^(UNKN|UNKNOWN)$/i.test(Value.trim());
}

// A numeric report, or null when missing, non-numeric or one of the sentinels.
function ShureNumber(
  Value: string | undefined,
  Max: number,
  Sentinels: number[] = []
): number | null {
  if (Value == null) return null;
  const Trimmed = Value.trim();
  if (!/^-?\d+$/.test(Trimmed)) return null;
  const N = Number(Trimmed);
  if (Sentinels.includes(N) || N < 0 || N > Max) return null;
  return N;
}

export interface ShureChannel {
  Number: number;
  Name: string;
  FrequencyMHz: number | null;
  // true = receiving a transmitter; false = the receiver says none; null = not reported.
  TxPresent: boolean | null;
  TxType: string | null;
  TxDeviceId: string | null;
  BatteryBars: number | null;
  BatteryPercent: number | null;
  BatteryMinutes: number | null;
  BatteryCalculating: boolean;
  BatteryCommWarning: boolean;
  BatteryType: string | null;
  TxMuted: boolean | null;
  RxMuted: boolean | null;
  Interference: boolean | null;
  EncryptionError: boolean | null;
  UnregisteredTx: boolean | null;
  SignalQuality: number | null;
  RfLevelsDbm: number[];
  Antenna: string | null;
}

export interface ShureDevice {
  Model: string | null;
  Family: string;
  DeviceId: string | null;
  Firmware: string | null;
  Channels: ShureChannel[];
}

function DetectFamily(Model: string | null, Snapshot: ShureSnapshot): string {
  const M = (Model || '').toUpperCase();
  if (M.startsWith('ULXD')) return 'ULX-D';
  if (M.startsWith('QLXD')) return 'QLX-D';
  if (M.startsWith('SLXD')) return 'SLX-D';
  if (M.startsWith('AD')) return 'Axient Digital';
  // No MODEL report (QLX-D firmware may not send one): infer from the keys only
  // one family uses.
  const Keys = new Set<string>(Object.keys(Snapshot.Device));
  for (const Ch of Object.values(Snapshot.Channels)) for (const K of Object.keys(Ch)) Keys.add(K);
  if (
    Keys.has('QUADVERSITY_MODE') ||
    Keys.has('CHAN_QUALITY') ||
    Keys.has('TX_BATT_CHARGE_PERCENT')
  )
    return 'Axient Digital';
  if (Keys.has('AUDIO_OUT_LVL_SWITCH') || Keys.has('LOCK_STATUS')) return 'SLX-D';
  if (Keys.has('BATT_BARS') || Keys.has('RF_INT_DET') || Keys.has('TX_TYPE'))
    return 'ULX-D / QLX-D';
  return 'Shure';
}

function InterpretChannel(
  Number_: number,
  Raw: Record<string, string>,
  Rssi: Record<number, string> | undefined
): ShureChannel {
  const Pick = (...Keys: string[]): string | undefined => {
    for (const K of Keys) if (Raw[K] != null) return Raw[K];
    return undefined;
  };

  const TxTypeRaw = Pick('TX_TYPE', 'TX_MODEL');
  const TxType =
    TxTypeRaw != null && Unquote(TxTypeRaw) && !IsUnknownText(Unquote(TxTypeRaw))
      ? Unquote(TxTypeRaw)
      : null;
  const BarsRaw = Pick('BATT_BARS', 'TX_BATT_BARS');
  const Bars = ShureNumber(BarsRaw, 5, [255]);
  const RuntimeRaw = ShureNumber(Pick('BATT_RUN_TIME', 'TX_BATT_MINS'), 65535);
  const BatteryTypeRaw = Unquote(Pick('BATT_TYPE', 'TX_BATT_TYPE'));
  const TxDeviceId = Unquote(Pick('TX_DEVICE_ID'));

  // A transmitter is present when the receiver names its model or reports a
  // battery level; TX_TYPE UNKN plus 255 bars is Shure's "no transmitter".
  let TxPresent: boolean | null = null;
  if (TxType || Bars != null) TxPresent = true;
  else if (TxTypeRaw != null || BarsRaw != null) TxPresent = false;

  const OnOff = (
    Value: string | undefined,
    OnValues: string[],
    OffValues: string[]
  ): boolean | null => {
    if (Value == null) return null;
    const V = Value.trim().toUpperCase();
    if (OnValues.includes(V)) return true;
    if (OffValues.includes(V)) return false;
    return null;
  };

  // ULXD6/8: TX_MUTE_STATUS ON/OFF. Axient: TX_MUTE_MODE_STATUS MUTE (switch off,
  // RF still on) vs ON (audio passing).
  const TxMuted =
    OnOff(Raw.TX_MUTE_STATUS, ['ON'], ['OFF']) ?? OnOff(Raw.TX_MUTE_MODE_STATUS, ['MUTE'], ['ON']);

  const Interference = (() => {
    const A = OnOff(Raw.RF_INT_DET, ['CRITICAL'], ['NONE']);
    const B = OnOff(Raw.INTERFERENCE_STATUS, ['DETECTED'], ['NONE']);
    const C = OnOff(Raw.INTERFERENCE_STATUS2, ['DETECTED'], ['NONE']);
    if (A === true || B === true || C === true) return true;
    if (A === false || B === false || C === false) return false;
    return null;
  })();

  const RfLevelsDbm: number[] = [];
  const UlxRf = ShureNumber(Raw.RX_RF_LVL, 255);
  if (UlxRf != null) RfLevelsDbm.push(UlxRf - 128);
  if (Rssi) {
    for (const Antenna of Object.keys(Rssi)
      .map(Number)
      .sort((A, B) => A - B)) {
      const V = ShureNumber(Rssi[Antenna], 120);
      if (V != null) RfLevelsDbm.push(V - 120);
    }
  }

  const FrequencyKhz = ShureNumber(Raw.FREQUENCY, 9_999_999, [0]);
  const Antenna = Unquote(Pick('RF_ANTENNA', 'ANTENNA_STATUS'));

  return {
    Number: Number_,
    Name: Unquote(Raw.CHAN_NAME),
    FrequencyMHz: FrequencyKhz != null ? FrequencyKhz / 1000 : null,
    TxPresent,
    TxType,
    TxDeviceId: TxDeviceId || null,
    BatteryBars: Bars,
    BatteryPercent: ShureNumber(Pick('BATT_CHARGE', 'TX_BATT_CHARGE_PERCENT'), 100, [255]),
    BatteryMinutes: RuntimeRaw != null && RuntimeRaw <= 65532 ? RuntimeRaw : null,
    BatteryCalculating: RuntimeRaw === 65534,
    BatteryCommWarning: RuntimeRaw === 65533,
    BatteryType: BatteryTypeRaw && !IsUnknownText(BatteryTypeRaw) ? BatteryTypeRaw : null,
    TxMuted,
    RxMuted: OnOff(Raw.AUDIO_MUTE, ['ON'], ['OFF']),
    Interference,
    EncryptionError:
      OnOff(Raw.ENCRYPTION_WARNING, ['ON'], ['OFF']) ??
      OnOff(Raw.ENCRYPTION_STATUS, ['ERROR'], ['OK']),
    UnregisteredTx: OnOff(Raw.UNREGISTERED_TX_STATUS, ['ERROR'], ['OK']),
    SignalQuality: ShureNumber(Raw.CHAN_QUALITY, 5, [255]),
    RfLevelsDbm,
    Antenna: Antenna || null,
  };
}

function InterpretSnapshot(Snapshot: ShureSnapshot): ShureDevice {
  const Model = Unquote(Snapshot.Device.MODEL) || null;
  const Channels = Object.keys(Snapshot.Channels)
    .map(Number)
    .sort((A, B) => A - B)
    .map((N) => InterpretChannel(N, Snapshot.Channels[N] ?? {}, Snapshot.Rssi[N]));
  return {
    Model,
    Family: DetectFamily(Model, Snapshot),
    DeviceId: Unquote(Snapshot.Device.DEVICE_ID) || null,
    Firmware: Unquote(Snapshot.Device.FW_VER) || null,
    Channels,
  };
}

// --- Evaluation -------------------------------------------------------------

// The battery part of a channel's reason, or null when the battery is fine (or
// unknown; unknown is never treated as low).
function BatteryIssue(Ch: ShureChannel, Options: EvaluateOptions): string | null {
  const Parts: string[] = [];
  if (
    Options.LowBatteryBars > 0 &&
    Ch.BatteryBars != null &&
    Ch.BatteryBars <= Options.LowBatteryBars
  ) {
    Parts.push(`${Ch.BatteryBars}/5 bars`);
  }
  if (
    Options.LowBatteryMinutes > 0 &&
    Ch.BatteryMinutes != null &&
    Ch.BatteryMinutes <= Options.LowBatteryMinutes
  ) {
    Parts.push(`${Ch.BatteryMinutes} min left`);
  }
  if (Parts.length) return `battery ${Parts.join(', ')}`;
  if (Ch.BatteryCommWarning) return 'battery communication warning';
  return null;
}

// Issues for one channel, per the enabled options. Pure.
function ChannelIssues(Ch: ShureChannel, Options: EvaluateOptions): string[] {
  const Issues = TransmitterIssues(Ch, Options, BatteryIssue);
  if (Options.CheckWarnings) {
    if (Ch.Interference === true) Issues.push('RF interference detected');
    if (Ch.EncryptionError === true) Issues.push('encryption mismatch');
    if (Ch.UnregisteredTx === true) Issues.push('unregistered transmitter');
  }
  return Issues;
}

// Turn an interpreted receiver into reasons (see EvaluateChannels). Pure.
function EvaluateShure(Device: ShureDevice, Options: EvaluateOptions): Evaluation {
  return EvaluateChannels(Device.Channels, Options, ChannelIssues);
}

// --- Run --------------------------------------------------------------------

export interface ShureChannelResult extends ShureChannel {
  Monitored: boolean;
  Issues: string[];
}

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };

  const Probe = await ProbeShure(Config);
  if (!Probe.Ok) {
    return { Success: false, ...(Probe.Refused ? { Degraded: true } : {}), Error: Probe.Error };
  }
  if (Probe.Snapshot.ReportCount === 0) {
    return {
      Success: true,
      Degraded: true,
      DegradedReason: 'Connected, but the device sent no Shure reports',
      LatencyMs: null,
    };
  }

  const Device = InterpretSnapshot(Probe.Snapshot);
  const Base: MonitoringResult = {
    Success: true,
    LatencyMs: Probe.LatencyMs,
    Model: Device.Model,
    Family: Device.Family,
    DeviceId: Device.DeviceId,
    Firmware: Device.Firmware,
    Partial: Probe.Partial,
  };
  if (!Device.Channels.length) {
    return {
      ...Base,
      Channels: [],
      Degraded: true,
      DegradedReason: 'Responded, but reported no wireless channels',
    };
  }

  const Options = ParseOptions(Target);
  const Eval = EvaluateShure(Device, Options);
  return ChannelsResult(Base, Device.Channels, Eval);
}

// --- Debug ------------------------------------------------------------------

function FormatBattery(Ch: ShureChannelResult): string {
  const Parts: string[] = [];
  if (Ch.BatteryBars != null) Parts.push(`${Ch.BatteryBars}/5 bars`);
  if (Ch.BatteryPercent != null) Parts.push(`${Ch.BatteryPercent}%`);
  if (Ch.BatteryMinutes != null) Parts.push(RuntimeLeft(Ch.BatteryMinutes));
  else if (Ch.BatteryCalculating) Parts.push('runtime calculating...');
  else if (Ch.BatteryCommWarning) Parts.push('communication warning');
  if (Ch.BatteryType) Parts.push(Ch.BatteryType);
  return Parts.length ? Parts.join(' · ') : '-';
}

function ChannelCard(Ch: ShureChannelResult): string {
  const Rf: string[] = [];
  if (Ch.RfLevelsDbm.length) Rf.push(Ch.RfLevelsDbm.map((V) => `${V} dBm`).join(' / '));
  if (Ch.Antenna) Rf.push(`antenna ${Ch.Antenna}`);
  if (Ch.SignalQuality != null) Rf.push(`quality ${Ch.SignalQuality}/5`);
  const Warnings: string[] = [];
  if (Ch.Interference) Warnings.push('interference');
  if (Ch.EncryptionError) Warnings.push('encryption mismatch');
  if (Ch.UnregisteredTx) Warnings.push('unregistered transmitter');
  return ReceiverChannelCard(Ch, {
    Transmitter:
      Ch.TxPresent === false
        ? 'None'
        : [Ch.TxType, Ch.TxDeviceId].filter(Boolean).join(' · ') ||
          (Ch.TxPresent ? 'Present' : '-'),
    Battery: FormatBattery,
    Rf,
    Warnings,
  });
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  return ReceiverDebug(Result, ParseConfig(Target), {
    HostSuffix: '',
    DeviceIdLabel: 'Device ID',
    PartialNote:
      'The receiver was still reporting when the timeout ended; readings may be incomplete.',
    ChannelCard,
  });
}

export const Name = 'Wireless Receiver (Shure)';
export const Description =
  'Reads every channel of a Shure ULX-D, QLX-D, SLX-D or Axient Digital receiver over its command-string port (TCP 2202): transmitter presence, battery bars and runtime, mute and RF warnings. It reports Degraded when a monitored channel’s battery is low. Read-only: it sends a single GET request.';
export const Group = 'Sound';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  SplitMessages,
  Tokenise,
  ParseReport,
  ParseCapture,
  Unquote,
  ShureNumber,
  InterpretSnapshot,
  InterpretChannel,
  DetectFamily,
  ParseChannelList,
  ParseOptions,
  ParseConfig,
  ChannelIssues,
  EvaluateShure,
  ProbeShure,
  QUIET_MS,
};
export { ID, Settings, Run, Debug };
