// d&b audiotechnik amplifier health over AES70 / OCP.1 (see ./_aes70-shared).
// One short-lived session per probe, every command a read (only RunAction,
// below, ever sends a Set):
//
//   1. Device Manager (ONo 1, the fixed AES70 manager): GetModelDescription
//      (3.6: manufacturer, model, firmware), GetDeviceName (3.4),
//      GetSerialNumber (3.3) and GetState (3.13, the OcaDeviceState bitset).
//   2. The amplifier's own objects, addressed by fixed object numbers:
//        Settings_PwrOn     OcaSwitch         GetPosition 4.1   0 = standby, >0 = on
//        Config_Mute (n)    OcaMute           GetState    4.1   1 = muted, 2 = unmuted
//        ChStatus_Isp (n)   OcaBooleanSensor  GetReading  5.1   input signal present
//        ChStatus_Gr (n)    OcaBooleanSensor  GetReading  5.1   gain reduction (limiter)
//        ChStatus_Ovl (n)   OcaBooleanSensor  GetReading  5.1   overload
//
// d&b does not publish its amplifier object tree. The object names, numbers
// and value meanings come from two public open-source clients:
//   - ChristianAhrens/NanoOcp (LGPL-3.0) Source/Ocp1ObjectDefinitions.h and
//     AmpController.cpp: the ONo layout and the numbers above, per family:
//       D20 / D80 / 10D / 30D ("Dx") and D40 / 40D ("Dy"): PwrOn 0x100,
//         Isp 0x400, Gr 0x401, Ovl 0x402;
//       5D: PwrOn 0x101, Isp 0x401, Gr 0x402, Ovl 0x403;
//       all: Config_Mute 0x205.
//     ONo = type(1) << 28 | record(0) << 20 | channel << 15 | boxAndObject,
//     channel 1–4.
//   - bitfocus/companion-module-dbaudiotechnik-amps (MIT) main.js: the OCP.1
//     ports: 30013 for D20, D80, 10D and 30D; 50014 for D40, 40D and 5D.
// Inferred, not documented anywhere: that channel 1–4 are the A–D an operator
// sees; that the family can be told from the model name ("5D" or not). The
// two clients disagree on the 5D power reading (NanoOcp: >0 = on; the
// Companion module inverts it for the 5D only, while its own Set uses 1 = on
// for every model), so >0 = on is used throughout.
//
// Temperatures, mains voltage and protection/fault codes are NOT read: no
// public source names the objects that carry them.
//
// Actions write the same objects the check reads, with the setters both
// clients use (method IDs cross-checked against DeutscheSoft AES70.js
// src/controller/ControlClasses):
//   Settings_PwrOn  OcaSwitch.SetPosition 4.2 (u16)  1 = on, 0 = standby
//                   (NanoOcp AmpController::setPower; Companion power_action)
//   Config_Mute     OcaMute.SetState      4.2 (u8)   1 = muted, 2 = unmuted
//                   (NanoOcp AmpController::setChannelMute; Companion
//                   mute_action / unmute_action)
import { DeviceStateFlags } from './_aes70-shared';
import { Card, Esc, FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import {
  AmpONo,
  CHANNEL_LETTERS,
  CONFIG_MUTE,
  DEFAULT_TIMEOUT_MS,
  DetectFamily,
  FamilyFor,
  JoinLetters,
  OBJECTS,
  ParseConfig,
  PortsFor,
  PowerError,
  QueryAmp,
  type AmpSnapshot,
  type ChannelReading,
  type Family,
  type Reading,
} from './_dbaudio-amp-protocol';
import { Actions, DescribeAction, ParseChannelParam, RunAction } from './_dbaudio-amp-actions';

const ID = 'dbaudio-amp';

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Model',
    Label: 'Amplifier model',
    Type: 'select',
    Default: 'auto',
    Options: [
      { value: 'auto', label: 'Detect automatically' },
      { value: 'dx', label: 'D20, D80, 10D or 30D' },
      { value: 'dy', label: 'D40 or 40D' },
      { value: '5d', label: '5D' },
    ],
    Note: 'Picks the network port and the amplifier’s object layout. Detect tries port 30013, then 50014, and reads the model from the amplifier.',
  },
  {
    Key: 'Port',
    Label: 'OCP.1 port',
    Type: 'number',
    Default: 0,
    Min: 0,
    Max: 65535,
    Advanced: true,
    Note: 'Leave at 0 to use the model’s usual port: 30013 for D20, D80, 10D and 30D, 50014 for D40, 40D and 5D.',
  },
  {
    Key: 'RequirePowerOn',
    Label: 'Require power on',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded while the amplifier is in standby.',
  },
  {
    Key: 'CheckDeviceState',
    Label: 'Check device state',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded when the amplifier reports an error, or that it is disabled, starting up or updating firmware.',
  },
  {
    Key: 'CheckOverload',
    Label: 'Check for overload',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded when a channel shows its overload (OVL) indicator. The indicator is momentary, so this only catches overloads that are happening as the check runs.',
  },
  {
    Key: 'CheckMute',
    Label: 'Check for muted channels',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when a channel is muted.',
  },
  {
    Key: 'CheckGainReduction',
    Label: 'Check for limiting',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when a channel’s limiter is reducing gain (GR indicator).',
  },
  {
    Key: 'RequireSignal',
    Label: 'Require input signal',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when a channel has no input signal (ISP indicator off). Not checked while the amplifier is in standby.',
  },
  {
    Key: 'Channels',
    Label: 'Channels to check',
    Type: 'list',
    ItemType: 'string',
    Default: ['A', 'B', 'C', 'D'],
    Note: 'The channels the overload, mute, limiting and signal checks look at, as letters A to D. Leave empty to check all four.',
  },
  {
    Key: 'CheckName',
    Label: 'Check device name',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when the amplifier’s name is not the expected one, which catches a swapped or re-addressed amplifier.',
  },
  {
    Key: 'ExpectedName',
    Label: 'Expected device name',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'CheckName', Equals: true },
    Note: 'The name set in d&b R1. Matched without regard to case.',
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 500,
    Max: 30000,
    Advanced: true,
    Note: 'Budget for the whole check, including trying the second port when the model is detected.',
  },
];

// --- Options -----------------------------------------------------------------

interface HealthOptions {
  RequirePowerOn: boolean;
  CheckDeviceState: boolean;
  CheckOverload: boolean;
  CheckMute: boolean;
  CheckGainReduction: boolean;
  RequireSignal: boolean;
  // Channel numbers 1–4.
  Channels: number[];
  CheckName: boolean;
  ExpectedName: string;
}

function ParseChannels(Input: unknown): number[] {
  const List = Array.isArray(Input) ? Input : [];
  const Found = new Set<number>();
  for (const Raw of List) {
    const Letter = String(Raw == null ? '' : Raw)
      .trim()
      .toUpperCase();
    const Index = CHANNEL_LETTERS.indexOf(Letter);
    if (Index >= 0) Found.add(Index + 1);
  }
  return Found.size ? Array.from(Found).sort((A, B) => A - B) : [1, 2, 3, 4];
}

function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  return {
    // Default ON: absent means enabled, so only an explicit false turns it off.
    RequirePowerOn: Cfg.RequirePowerOn !== false,
    CheckDeviceState: Cfg.CheckDeviceState !== false,
    CheckOverload: Cfg.CheckOverload !== false,
    CheckMute: Cfg.CheckMute === true,
    CheckGainReduction: Cfg.CheckGainReduction === true,
    RequireSignal: Cfg.RequireSignal === true,
    Channels: ParseChannels(Cfg.Channels),
    CheckName: Cfg.CheckName === true,
    ExpectedName: String(Cfg.ExpectedName == null ? '' : Cfg.ExpectedName).trim(),
  };
}

// --- Evaluation ----------------------------------------------------------------

// The reasons a reachable amplifier is unhealthy, per the enabled options.
// Pure: exported via _internal for unit tests.
function EvaluateHealth(
  Probe: { IsAes70: boolean; Incomplete: boolean; Snapshot: AmpSnapshot },
  Options: HealthOptions
): string[] {
  if (!Probe.IsAes70) return ['Responded, but not as an AES70 (OCA) device'];
  const Snap = Probe.Snapshot;
  const Reasons: string[] = [];
  if (Probe.Incomplete) Reasons.push('The amplifier did not answer every read in time');

  if (Options.CheckDeviceState && Snap.DeviceState != null) {
    const Flags = DeviceStateFlags(Snap.DeviceState);
    if (Flags.includes('Error')) Reasons.push('Amplifier reports an error');
    if (Flags.includes('Disabled')) Reasons.push('Amplifier is disabled');
    if (Flags.includes('Initializing')) Reasons.push('Amplifier is starting up');
    if (Flags.includes('Updating')) Reasons.push('Amplifier is updating firmware');
  }

  if (Options.CheckName) {
    const Name = (Snap.DeviceName || '').trim();
    if (!Options.ExpectedName) {
      if (!Name) Reasons.push('Amplifier has no device name');
    } else if (Name.toLowerCase() !== Options.ExpectedName.toLowerCase()) {
      Reasons.push(`Device name "${Name}" (expected "${Options.ExpectedName}")`);
    }
  }

  const PoweredOff = Snap.Power.Value === false;
  if (Options.RequirePowerOn) {
    if (PoweredOff) Reasons.push('Amplifier is in standby');
    else if (Snap.Power.Value == null && !Probe.Incomplete) {
      Reasons.push(`Power state not readable (${PowerError(Snap.Power.Error || 'no reply')})`);
    }
  }

  const Checked = Snap.Channels.filter((C) =>
    Options.Channels.includes(CHANNEL_LETTERS.indexOf(C.Channel) + 1)
  );
  // One reason per check: which channels are bad, and which could not be read.
  const Check = (
    Enabled: boolean,
    Pick: (C: ChannelReading) => Reading<boolean>,
    IsBad: (Value: boolean) => boolean,
    Describe: (Letters: string) => string,
    What: string
  ): void => {
    if (!Enabled) return;
    const Bad = Checked.filter((C) => {
      const R = Pick(C);
      return R.Value != null && IsBad(R.Value);
    }).map((C) => C.Channel);
    if (Bad.length) Reasons.push(Describe(JoinLetters(Bad)));
    if (Probe.Incomplete) return;
    const Unread = Checked.filter((C) => Pick(C).Value == null);
    const First = Unread[0];
    if (First) {
      const Err = Pick(First).Error || 'no reply';
      Reasons.push(`${What} not readable on ${JoinLetters(Unread.map((C) => C.Channel))} (${Err})`);
    }
  };

  Check(
    Options.CheckMute,
    (C) => C.Muted,
    (V) => V,
    (L) => `Muted: ${L}`,
    'Mute'
  );
  // The status indicators mean nothing in standby, which RequirePowerOn reports.
  if (!PoweredOff) {
    Check(
      Options.CheckOverload,
      (C) => C.Overload,
      (V) => V,
      (L) => `Overload on ${L}`,
      'Overload'
    );
    Check(
      Options.CheckGainReduction,
      (C) => C.GainReduction,
      (V) => V,
      (L) => `Limiting on ${L}`,
      'Limiter state'
    );
    Check(
      Options.RequireSignal,
      (C) => C.SignalPresent,
      (V) => !V,
      (L) => `No input signal on ${L}`,
      'Input signal'
    );
  }
  return Reasons;
}

function PlainChannel(C: ChannelReading): Record<string, unknown> {
  return {
    Channel: C.Channel,
    Muted: C.Muted.Value,
    SignalPresent: C.SignalPresent.Value,
    GainReduction: C.GainReduction.Value,
    Overload: C.Overload.Value,
    Errors: [
      C.Muted.Error && `Mute: ${C.Muted.Error}`,
      C.SignalPresent.Error && `Signal: ${C.SignalPresent.Error}`,
      C.GainReduction.Error && `Limiter: ${C.GainReduction.Error}`,
      C.Overload.Error && `Overload: ${C.Overload.Error}`,
    ].filter(Boolean),
  };
}

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  if (!Config.Address) return { Success: false, Error: 'No address configured' };
  if (Config.Port > 65535) return { Success: false, Error: `Invalid port: ${Config.Port}` };
  const Options = ParseHealthOptions(Target);

  const Probe = await QueryAmp(Config);
  if (!Probe.Reachable) {
    return { Success: false, ...(Probe.Refused ? { Degraded: true } : {}), Error: Probe.Error };
  }

  const Snap = Probe.Snapshot;
  const Reasons = EvaluateHealth(Probe, Options);
  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs: Probe.LatencyMs,
    Port: Probe.Port,
    IsAes70: Probe.IsAes70,
    Manufacturer: Snap.Manufacturer,
    Model: Snap.Model,
    FirmwareVersion: Snap.FirmwareVersion,
    DeviceName: Snap.DeviceName,
    SerialNumber: Snap.SerialNumber,
    DeviceState: Snap.DeviceState,
    DeviceStateFlags: Snap.DeviceState == null ? null : DeviceStateFlags(Snap.DeviceState),
    Family: Snap.Family,
    PowerOn: Snap.Power.Value,
    PowerError: Snap.Power.Value == null ? Snap.Power.Error || null : null,
    Channels: Snap.Channels.map(PlainChannel),
  };
}

// --- Debug panel -----------------------------------------------------------------

const FAMILY_LABELS: Record<Family, string> = {
  dxdy: 'D20 / D40 / D80 / 10D / 30D / 40D layout',
  '5d': '5D layout',
};

function YesNo(Value: unknown): string {
  return Value === true ? 'yes' : Value === false ? 'no' : '-';
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Options = ParseHealthOptions(Target);
  const Reachable = !!(Result && Result.Success === true);
  const StatePill = HealthPill(Result, 'Healthy');
  const PortText =
    Reachable && Result.Port != null ? String(Result.Port) : PortsFor(Config).join(' or ');

  const Head = [
    TextRow('Host', `${Config.Address || '-'}:${PortText}`),
    Row('Status', StatePill),
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach the amplifier'),
  ];
  if (!Reachable) {
    return (
      Rows(Head) +
      '<div class="mt-2">' +
      Note(`Failed to reach AES70 (OCP.1) on TCP ${PortText}`) +
      '</div>'
    );
  }
  if (Result.IsAes70 === false) {
    return (
      Rows(Head) +
      '<div class="mt-2">' +
      Note('The device answered, but not as an AES70 (OCA) device') +
      '</div>'
    );
  }

  const Flags = Array.isArray(Result.DeviceStateFlags)
    ? (Result.DeviceStateFlags as string[])
    : null;
  const StateBad =
    !!Flags &&
    Flags.some(
      (F) => F === 'Error' || F === 'Disabled' || F === 'Initializing' || F === 'Updating'
    );
  const Power = Result.PowerOn;

  const Body = [
    ...Head,
    Result.Model ? TextRow('Model', String(Result.Model)) : null,
    Result.Manufacturer ? TextRow('Manufacturer', String(Result.Manufacturer)) : null,
    Result.FirmwareVersion ? TextRow('Firmware', String(Result.FirmwareVersion)) : null,
    Result.DeviceName != null
      ? TextRow(
          'Device name',
          (String(Result.DeviceName) || '(none)') +
            (Options.CheckName && Options.ExpectedName
              ? ` (expected "${Options.ExpectedName}")`
              : '')
        )
      : null,
    Result.SerialNumber ? TextRow('Serial number', String(Result.SerialNumber)) : null,
    Flags
      ? Row(
          'Device state',
          Pill(StateBad ? 'warning' : 'success', Flags.length ? Flags.join(', ') : 'None reported')
        )
      : null,
    Row(
      'Power',
      Power === true
        ? Pill('success', 'On')
        : Power === false
          ? Pill('warning', 'Standby')
          : Pill('muted', Result.PowerError ? `Unknown (${String(Result.PowerError)})` : 'Unknown')
    ),
    Result.Family
      ? TextRow('Objects', FAMILY_LABELS[Result.Family as Family] || String(Result.Family))
      : null,
  ];

  const Channels = Array.isArray(Result.Channels)
    ? (Result.Channels as Array<Record<string, unknown>>)
    : [];
  const Cards = Channels.map((C) => {
    const Letter = String(C.Channel);
    const IsChecked = Options.Channels.includes(CHANNEL_LETTERS.indexOf(Letter) + 1);
    const Bad =
      IsChecked &&
      ((Options.CheckMute && C.Muted === true) ||
        (Options.CheckOverload && C.Overload === true) ||
        (Options.CheckGainReduction && C.GainReduction === true) ||
        (Options.RequireSignal && Power !== false && C.SignalPresent === false));
    const Badge =
      C.Muted === true
        ? Pill(Bad ? 'warning' : 'muted', 'Muted')
        : C.Muted === false
          ? Pill(Bad ? 'warning' : 'success', 'Unmuted')
          : Pill('muted', 'Unknown');
    const Errors = Array.isArray(C.Errors) ? (C.Errors as string[]) : [];
    const Detail =
      `Signal ${YesNo(C.SignalPresent)} · Limiting ${YesNo(C.GainReduction)} · Overload ${YesNo(C.Overload)}` +
      (IsChecked ? '' : ' · not checked');
    return Card({
      Title: `Channel ${Letter}`,
      Badge,
      Highlight: IsChecked && !Bad && C.Muted === false,
      BodyHtml:
        `<div class="text-muted small text-break">${Esc(Detail)}</div>` +
        (Errors.length
          ? `<div class="text-muted small text-break">${Esc(Errors.join(' · '))}</div>`
          : ''),
    });
  }).join('');

  return Rows(Body) + (Cards ? `<div class="mt-2 d-grid gap-1">${Cards}</div>` : '');
}

export const Name = 'd&b Amplifier';
export const Description =
  'Connects to a d&b audiotechnik amplifier (D20, D40, D80, 10D, 30D, 40D, 5D) over AES70 / OCP.1 and reads its model, firmware, name, device state, power and per-channel mute, signal, limiter and overload indicators, without changing anything. Reports Degraded when the amplifier is in standby, reports an error or a channel is in overload, and optionally when channels are muted, limiting or have no input signal. Actions: power on, standby, and mute or unmute a channel.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ParseHealthOptions,
  ParseChannels,
  PortsFor,
  AmpONo,
  DetectFamily,
  FamilyFor,
  EvaluateHealth,
  QueryAmp,
  ParseChannelParam,
  OBJECTS,
  CONFIG_MUTE,
};
export { ID, Settings, Actions, Run, RunAction, DescribeAction, Debug };
export {
  AmpONo,
  type AmpProbe,
  type AmpSnapshot,
  type ChannelReading,
  type Reading,
} from './_dbaudio-amp-protocol';
