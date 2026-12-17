// Powersoft amplifier check over the amplifier's binary UDP control protocol.
//
// Protocol (Powersoft "Protocol for X Series Amplifiers" rev 0.16, the PDF
// `API_for_X_T_Canali-DSP_0.16.pdf` published in Bitfocus
// companion-module-powersoft-amplifiers/docs; cross-checked against that module's
// src/udp.ts and macoss/companion-module-powersoft-amplifier's protocol.js):
//   - The amplifier listens on UDP 1234 (broadcast and unicast) and answers the
//     sender's IP on the `answer_port` named in the request (1234 when that is 0).
//   - Every frame, request or answer:
//       STX 0x02 | cmd u8 | cookie u16LE | count u16LE | answer_port u16LE |
//       data[count] | crc16 u16LE | ~cmd u8 | ETX 0x03
//     Requests use cmd 0–127; the answer carries ~cmd (e.g. READGM 1 -> 254) and
//     echoes the cookie. The trailing byte is the complement of the frame's own
//     cmd, so an answer to READGM ends `.. 0x01 0x03`.
//   - crc16 is over the data field only (0 for empty data), polynomial
//     x^16+x^15+x^2+1 with the PDF's check value CRC("123456789") = 0xBB3D,
//     i.e. CRC-16/ARC. Every request this check sends has empty or all-zero data,
//     so its CRC is 0 either way. The PDF's own answer diagrams show CRC16 = 0 on
//     some answers (READALLALARMS2), so the answer CRC is deliberately NOT
//     verified; STX/ETX, length, cmd, ~cmd and cookie are.
//   - Commands read here (all read-only):
//       INFO (11)            -> 128 bytes: manufacturer, family, model, serial,
//                               each a NUL-terminated string in a 32-byte slot.
//       STANDBY (14) data [0,0,0,0] (0 = READ without changing the state)
//                            -> [answer_ok, ON_OFF, 0, 0]; ON_OFF 2 = standby OFF
//                               (operative), 1 = standby ON (not operative).
//       READGM (1)           -> answer_ok, num_channels, 0, 0, INGAIN0..7 i16LE,
//                               OUTGAIN0..7 i16LE (cents of dB), INMUTE0..7 u8,
//                               OUTMUTE0..7 u8; 52 bytes.
//       READALLALARMS2 (25)  -> answer_ok, gpio_alarms u8, 0 u16, global u32LE,
//                               channel 0..7 alarms u32LE; 40 bytes.
//     STANDBY with ON_OFF_READ 1 or 2 changes the power state, so this check
//     only ever sends it with 0.
//   - Commands only the operator's actions send (RunAction, never Run):
//       STANDBY (14) data [1,0,0,0] -> standby OFF (amplifier operative);
//                    data [2,0,0,0] -> standby ON (not operative).
//                    Answer [answer_ok, ON_OFF, 0, 0].
//       WRITEOUTMUTE (3) data [CHANNEL (0-based), OUTMUTE (1 mute, 0 unmute), 0, 0]
//                    -> [answer_ok, CHANNEL, OUTMUTE, 0]. "Way EQ" mute in
//                    Armonía, the same OUTMUTE that READGM reports.
//     These carry non-zero data, so their CRC is not 0. The CRC is computed as
//     the PDF defines it (CRC-16/ARC of the data field). The Companion module
//     forces CRC 0 for STANDBY because the amplifier ignored its computed CRC,
//     but that CRC covered the header too and started from 0xFFFF, which does
//     not match the PDF's own check value; with the PDF's CRC the read request
//     [0,0,0,0] has CRC 0 anyway. Not verified against hardware.
//     WRITEMULTI (8) could mute several outputs at once, but it also writes
//     every gain, so "all channels" is one WRITEOUTMUTE per channel instead.
//
// Coverage: the PDF covers the X Series and the "Canali" DSP family (Duecanali,
// Quattrocanali, Ottocanali DSP+D). Some alarm bits are marked "only X". The
// T Series and Mezzo are not named by the document; they are not claimed here.
//
// Design (mirrors x32-console.ts):
//   - One ephemeral connected UDP socket per probe; its local port is the
//     answer_port, so the amplifier replies straight back to it.
//   - UDP is lossy, so every unanswered request is re-sent on a short interval
//     with the SAME cookie until it is answered or the whole-probe deadline (the
//     configured Timeout) passes. Reads are idempotent.
//   - Answers are matched by cookie and answer cmd, never by arrival order.
//   - INFO is the fingerprint: a well-formed INFO answer means a Powersoft
//     protocol endpoint answered.
import { Card, Esc, FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import {
  BuildFrame,
  ChannelFaultNames,
  Crc16,
  DEFAULT_POWERSOFT_PORT,
  DEFAULT_TIMEOUT_MS,
  GlobalAlarmNames,
  ParseAlarms2,
  ParseConfig,
  ParseFrame,
  ParseInfo,
  ParseReadGm,
  ParseStandby,
  QueryPowersoft,
  type PowersoftChannel,
  type PowersoftSnapshot,
} from './_powersoft-amp-protocol';
import {
  Actions,
  DescribeAction,
  GetActionOptions,
  ParseChannelParam,
  RunAction,
} from './_powersoft-amp-actions';

const ID = 'powersoft-amp';

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'UDP port',
    Type: 'number',
    Default: DEFAULT_POWERSOFT_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'Powersoft amplifiers listen on UDP 1234.',
  },
  {
    Key: 'CheckStandby',
    Label: 'Check standby',
    Type: 'boolean',
    Default: true,
    Note: 'Enable to report Degraded while the amplifier is in standby.',
  },
  {
    Key: 'CheckFaults',
    Label: 'Check amplifier faults',
    Type: 'boolean',
    Default: true,
    Note: 'Enable to report Degraded on a mains phase error, converter fault, AUX voltage fault, over-temperature or fan fault.',
  },
  {
    Key: 'CheckChannelFaults',
    Label: 'Check channel faults',
    Type: 'boolean',
    Default: true,
    Note: 'Enable to report Degraded when an output channel reports over-temperature, a rail voltage fault, low load protection, thermal SOA, an AUX current fault or another fault.',
  },
  {
    Key: 'CheckClip',
    Label: 'Check input clip',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded while a channel reports input clip at the moment of the check.',
  },
  {
    Key: 'CheckMutes',
    Label: 'Check output mutes',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded while an output channel is muted.',
  },
  {
    Key: 'MonitoredChannels',
    Label: 'Output channels',
    Type: 'list',
    ItemType: 'number',
    Default: [],
    VisibleWhen: { Key: 'CheckMutes', Equals: true },
    Note: 'Channel numbers starting at 1. Leave empty to check every channel on the amplifier.',
  },
  {
    Key: 'CheckSerial',
    Label: 'Check serial number',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded when a different amplifier answers on this address.',
  },
  {
    Key: 'ExpectedSerial',
    Label: 'Expected serial number',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'CheckSerial', Equals: true },
    Note: 'The serial number shown in ArmoníaPlus. Not case-sensitive.',
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 500,
    Max: 30000,
    Advanced: true,
  },
];

// --- Options ----------------------------------------------------------------

interface HealthOptions {
  CheckStandby: boolean;
  CheckFaults: boolean;
  CheckChannelFaults: boolean;
  CheckClip: boolean;
  CheckMutes: boolean;
  Channels: number[];
  CheckSerial: boolean;
  ExpectedSerial: string;
}

// Unique positive integers in the order given. Numbers past the amplifier's
// channel count are kept and named by EvaluateHealth: only the probe knows the
// count.
function ParseChannelList(Value: unknown): number[] {
  const Raw = Array.isArray(Value) ? Value : Value == null || Value === '' ? [] : [Value];
  const Out: number[] = [];
  for (const Item of Raw) {
    const N = Number(String(Item == null ? '' : Item).trim());
    if (!Number.isInteger(N) || N < 1 || N > 999) continue;
    if (!Out.includes(N)) Out.push(N);
  }
  return Out;
}

// A toggle that defaults ON when the stored settings predate it.
function Toggle(Value: unknown, Default: boolean): boolean {
  return Value === undefined ? Default : !!Value;
}

function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  return {
    CheckStandby: Toggle(Cfg.CheckStandby, true),
    CheckFaults: Toggle(Cfg.CheckFaults, true),
    CheckChannelFaults: Toggle(Cfg.CheckChannelFaults, true),
    CheckClip: !!Cfg.CheckClip,
    CheckMutes: !!Cfg.CheckMutes,
    Channels: ParseChannelList(Cfg.MonitoredChannels),
    CheckSerial: !!Cfg.CheckSerial,
    ExpectedSerial: String(Cfg.ExpectedSerial || '').trim(),
  };
}

// --- Evaluation -------------------------------------------------------------

// The reasons a reachable amplifier is unhealthy, per the enabled toggles. Pure;
// exported via _internal for unit tests.
function EvaluateHealth(Snapshot: PowersoftSnapshot, Options: HealthOptions): string[] {
  if (!Snapshot.IsAmplifier) {
    return ['Responded, but does not look like a Powersoft amplifier'];
  }
  const Reasons: string[] = [];

  if (Options.CheckSerial && Options.ExpectedSerial) {
    const Actual = String(Snapshot.Serial || '').trim();
    if (Actual.toLowerCase() !== Options.ExpectedSerial.toLowerCase()) {
      Reasons.push(`Serial "${Actual || '(blank)'}" (expected "${Options.ExpectedSerial}")`);
    }
  }

  if (Options.CheckStandby) {
    if (Snapshot.Standby === true) Reasons.push('In standby');
    else if (Snapshot.Standby == null) Reasons.push('Failed to read the standby state');
  }

  const WantsAlarms = Options.CheckFaults || Options.CheckChannelFaults || Options.CheckClip;
  if (WantsAlarms && !Snapshot.AlarmsRead) {
    Reasons.push('Failed to read the alarms');
  } else {
    if (Options.CheckFaults) Reasons.push(...Snapshot.GlobalAlarms);
    for (const C of Snapshot.Channels) {
      const Parts: string[] = [];
      if (Options.CheckChannelFaults) Parts.push(...C.Faults);
      if (Options.CheckClip && C.Clip) Parts.push('input clip');
      if (Parts.length) Reasons.push(`Ch ${C.Channel}: ${Parts.join(', ')}`);
    }
  }

  if (Options.CheckMutes) {
    if (Snapshot.NumChannels == null) {
      Reasons.push('Failed to read the output mutes');
    } else {
      const Wanted = Options.Channels.length
        ? Options.Channels
        : Snapshot.Channels.map((C) => C.Channel);
      for (const Channel of Wanted) {
        const State = Snapshot.Channels.find((C) => C.Channel === Channel);
        if (!State) Reasons.push(`Ch ${Channel}: not on this amplifier`);
        else if (State.Muted === true) Reasons.push(`Ch ${Channel}: muted`);
      }
    }
  }

  return Reasons;
}

// --- Run / Debug ------------------------------------------------------------

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const Options = ParseHealthOptions(Target);

  const Outcome = await QueryPowersoft(Config, {
    Alarms: Options.CheckFaults || Options.CheckChannelFaults || Options.CheckClip,
  });
  if (!Outcome.Reachable) {
    return {
      Success: false,
      ...(Outcome.Refused ? { Degraded: true } : {}),
      Error: Outcome.Error,
    };
  }

  const Snap = Outcome.Snapshot;
  const Reasons = EvaluateHealth(Snap, Options);
  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs: Snap.LatencyMs,
    IsAmplifier: Snap.IsAmplifier,
    Manufacturer: Snap.Manufacturer,
    Family: Snap.Family,
    Model: Snap.Model,
    Serial: Snap.Serial,
    Standby: Snap.Standby,
    NumChannels: Snap.NumChannels,
    AlarmsRead: Snap.AlarmsRead,
    GlobalAlarms: Snap.GlobalAlarms,
    GpioAlarms: Snap.GpioAlarms,
    Channels: Snap.Channels,
  };
}

function ChannelBadge(C: PowersoftChannel): string {
  const Problems = [...(C.Faults || [])];
  if (C.Clip) Problems.push('input clip');
  if (Problems.length) return Pill('danger', Problems.join(', '));
  if (C.Muted === true) return Pill('warning', 'Muted');
  return Pill('success', 'OK');
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Reachable = !!(Result && Result.Success === true);
  const Identity = [Result && Result.Family, Result && Result.Model]
    .filter((Part) => Part != null && String(Part).trim() !== '')
    .join(' ');
  const GlobalAlarms = Array.isArray(Result && Result.GlobalAlarms)
    ? (Result.GlobalAlarms as string[])
    : [];

  const Head = Rows([
    TextRow('Host', `${Config.Address || '-'}:${Config.Port}`),
    Identity ? TextRow('Amplifier', Identity) : null,
    Reachable && Result.Serial ? TextRow('Serial', Result.Serial) : null,
    Row('Status', HealthPill(Result)),
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach the amplifier'),
    Reachable && Result.Standby != null
      ? Row('Power', Result.Standby ? Pill('warning', 'Standby') : Pill('success', 'Operative'))
      : null,
    Reachable && Result.AlarmsRead
      ? Row(
          'Amplifier alarms',
          GlobalAlarms.length
            ? GlobalAlarms.map((Name) => Pill('danger', Name)).join(' ')
            : Pill('success', 'None')
        )
      : null,
  ]);
  if (!Reachable) {
    return (
      Head +
      '<div class="mt-2">' +
      Note(
        `Failed to reach the amplifier on UDP ${Config.Port}. Check that ShowTrak can reach it on the network and that nothing blocks UDP ${Config.Port}.`
      ) +
      '</div>'
    );
  }

  const Channels = Array.isArray(Result.Channels) ? (Result.Channels as PowersoftChannel[]) : [];
  if (!Channels.length) return Head;
  const Cards = Channels.map((C) =>
    Card({
      Title: `Ch ${C.Channel}`,
      Badge: ChannelBadge(C),
      BodyHtml:
        C.GainDb != null
          ? `<div class="text-muted small">Output gain ${Esc(C.GainDb.toFixed(2))} dB</div>`
          : '',
    })
  ).join('');
  return Head + `<div class="d-grid gap-1 mt-2">${Cards}</div>`;
}

export const Name = 'Powersoft Amplifier';
export const Description =
  'Queries a Powersoft X Series or Canali DSP amplifier (Duecanali, Quattrocanali, Ottocanali) over its UDP control protocol (port 1234) for the model, serial, standby state, alarms and output mutes. Optionally flags standby, amplifier faults, channel faults, input clip, muted outputs or a different serial number. The check never changes a setting; the actions switch standby and mute or unmute outputs.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ParseHealthOptions,
  ParseChannelList,
  Crc16,
  BuildFrame,
  ParseFrame,
  ParseInfo,
  ParseStandby,
  ParseReadGm,
  ParseAlarms2,
  GlobalAlarmNames,
  ChannelFaultNames,
  EvaluateHealth,
  QueryPowersoft,
  ParseChannelParam,
};
export { ID, Settings, Actions, Run, RunAction, GetActionOptions, DescribeAction, Debug };
export {
  CMD,
  DEFAULT_POWERSOFT_PORT,
  ExchangePowersoft,
  QueryPowersoft,
  type PowersoftAlarms,
  type PowersoftChannel,
  type PowersoftConfig,
  type PowersoftExchange,
  type PowersoftFrame,
  type PowersoftGainsMutes,
  type PowersoftInfo,
  type PowersoftProbeOutcome,
  type PowersoftProbeWants,
  type PowersoftRequest,
  type PowersoftSnapshot,
} from './_powersoft-amp-protocol';
