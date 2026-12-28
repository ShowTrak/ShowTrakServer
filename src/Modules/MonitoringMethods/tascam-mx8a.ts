// TASCAM MX-8A matrix mixer health over TEAC's RS-232C/ETHERNET protocol
// ("TASCAM MX-8A/DCP Series ... protocol specifications", v1.00): plain text on
// TCP 54726 (fixed), every command and reply ending in CR+LF. One short-lived
// session per probe, one command in flight at a time:
//
//   1. CR+LF                → `Enter Password`, then the password (blank when
//                             none is set) + CR+LF → `Login Successful`. A unit
//                             that already has a controller connected answers
//                             `Another User Already Connected` and hangs up.
//   2. `GET DEVICE/MODELNAME DEVICE/NAME DEVICE/VER/SYSTEM DEVICE/SERIAL
//       DEVICE/SAMPLE TESTTONE/ENABLE`
//                           → `OK GET DEVICE/MODELNAME:"MX-8A" ...`, one
//                             `Key:Value` per key asked; a key the unit cannot
//                             answer reads `Key:ERR<n>`.
//   3. `GET ANLGOUT/<n>/TESTTONE ...` for outputs 1-8, only while the test tone is
//      on, to say which outputs it is reaching.
//   4. `GET ANLGIN/<n>/MUTE MIX/<n>/MUTE ANLGOUT/<n>/MUTE ...` for the listed
//      channels. Channel names come from the check's settings, not the unit.
//
// NOTIFY (setting changes) and METER lines can arrive at any time and are
// skipped wherever they land. Nothing in Run() changes the unit: it never
// turns NOTIFY or meters on, since that would be a SET.
//
// The unit accepts ONE Ethernet connection. While TASCAM MX Connect or a
// control system holds it, this check reads `Another User Already Connected`:
// the unit is alive, so the check is online, but nothing else can be read.
// The other way round, a controller that tries to connect during this probe's
// short session is turned away and has to retry. Every session here is closed
// the moment it settles (see RunTcpSession).
//
// The protocol has no fault, temperature or power status, so health is what the
// unit's settings say: a test tone left on, and muted channels that should not
// be.
import { Card, Esc, Note, Pill, Row, Rows, TextRow } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringTargetLike } from './types';
import { DebugHead, HeadAndNote, ReachedResult, UnreachableResult } from './_dsp-console-shared';
import {
  CHANNELS,
  ConfigProblem,
  ParseConfig,
  ParseHealthOptions,
  ParseLabelOverrides,
  Settings,
  type HealthOptions,
} from './_tascam-mx8a-settings';
import {
  ChannelLabel,
  FormatFirmware,
  NextReplyLine,
  ParseReply,
  SplitParams,
} from './_tascam-mx8a-protocol';
import { MeterToDb, ParseLevelsWanted } from './_tascam-mx8a-levels';
import { LiveSessions, UNANSWERED_ERROR } from './_tascam-mx8a-unit';
import { QueryUnit, type MuteReading, type MxSnapshot } from './_tascam-mx8a-probe';
import {
  GetTileWidget,
  HasLiveLevels,
  RetryLiveLevels,
  SetLiveLevel,
  StartLiveLevels,
} from './_tascam-mx8a-live';
import { Actions, BuildActionCommand, DescribeAction, RunAction } from './_tascam-mx8a-actions';

export type { ChannelKind, MonitoredChannel } from './_tascam-mx8a-settings';
export type { LoginState, ParsedReply } from './_tascam-mx8a-protocol';
export type { LevelsWanted } from './_tascam-mx8a-levels';
export type { MuteReading, MxProbe, MxSnapshot } from './_tascam-mx8a-probe';

const ID = 'tascam-mx8a';

// --- Evaluation ----------------------------------------------------------------------

// The reasons a reachable unit is unhealthy, per the enabled options. Pure;
// exported via _internal for unit tests.
function EvaluateHealth(Snapshot: MxSnapshot, Options: HealthOptions): string[] {
  if (Snapshot.Login === 'unanswered') return [UNANSWERED_ERROR];
  if (Snapshot.Login === 'unexpected') return ['Responded, but not as a TASCAM MX-8A control port'];
  if (Snapshot.Login === 'refused') {
    return [
      `The unit refused the password${Snapshot.LoginReply ? ` ("${Snapshot.LoginReply}")` : ''}`,
    ];
  }
  // Another controller holds the only connection: the unit is alive, and what it
  // would say about its settings is unknown, not faulty.
  if (Snapshot.Login === 'busy') return [];

  const Reasons: string[] = [];
  if (Snapshot.Incomplete) Reasons.push(Snapshot.Incomplete);

  if (Options.CheckTestTone && Snapshot.TestTone) {
    const Outputs = Snapshot.TestToneOutputs || [];
    Reasons.push(
      Outputs.length
        ? `Test tone is on (output${Outputs.length === 1 ? '' : 's'} ${Outputs.join(', ')})`
        : 'Test tone is on'
    );
  }

  if (Options.CheckMutes) {
    for (const Entry of Options.InvalidChannels) {
      Reasons.push(`Invalid channel "${Entry}" (use 1 to ${CHANNELS})`);
    }
    for (const Reading of Snapshot.Mutes || []) {
      if (Reading.Muted) Reasons.push(`${ChannelLabel(Reading)} is muted`);
      else if (Reading.Muted == null) {
        Reasons.push(`${ChannelLabel(Reading)} mute not read (${Reading.Error || 'No answer'})`);
      }
    }
  }
  return Reasons;
}

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const Problem = ConfigProblem(Config);
  if (Problem) return { Success: false, Error: Problem };
  const Options = ParseHealthOptions(Target);

  const Probe = await QueryUnit(Config, Options.Channels);
  if (!Probe.Reachable) return UnreachableResult(Probe);

  const { Snapshot } = Probe;
  const Overrides = ParseLabelOverrides(Target);
  for (const Reading of Snapshot.Mutes || []) {
    Reading.Name = Overrides[Reading.Kind].get(Reading.Channel) ?? Reading.Name;
  }
  const Reasons = EvaluateHealth(Snapshot, Options);
  return {
    ...ReachedResult(Reasons, Probe.LatencyMs),
    Login: Snapshot.Login,
    LoginReply: Snapshot.LoginReply,
    Model: Snapshot.Model,
    DeviceName: Snapshot.DeviceName,
    Firmware: Snapshot.Firmware,
    Serial: Snapshot.Serial,
    SampleRate: Snapshot.SampleRate,
    TestTone: Snapshot.TestTone,
    TestToneOutputs: Snapshot.TestToneOutputs,
    Mutes: Snapshot.Mutes,
  };
}

// --- Debug panel -----------------------------------------------------------------------

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Options = ParseHealthOptions(Target);
  const Reachable = !!(Result && Result.Success === true);
  const Head = DebugHead(Result, Config, 'Failed to reach the unit');
  if (!Reachable) {
    return HeadAndNote(Head, `Failed to reach the MX-8A control port on TCP ${Config.Port}`);
  }
  if (Result.Login === 'busy') {
    return HeadAndNote(
      Head,
      'Another controller (MX Connect, a control system or another ShowTrak) holds the unit’s only control connection. The unit answered, so it is online, but its settings could not be read.'
    );
  }
  if (Result.Login === 'unanswered') {
    return HeadAndNote(
      Head,
      'The unit accepts a connection but does not answer on it, so nothing could be read. If this lasts, the unit needs a restart.'
    );
  }
  if (Result.Login !== 'ok') {
    return HeadAndNote(
      Head,
      Result.Login === 'refused'
        ? `The unit refused the password${Result.LoginReply ? `: "${String(Result.LoginReply)}"` : ''}`
        : Result.LoginReply
          ? `The device answered "${String(Result.LoginReply)}", not as an MX-8A control port`
          : 'The device answered, but not as an MX-8A control port'
    );
  }

  const Outputs = Array.isArray(Result.TestToneOutputs) ? (Result.TestToneOutputs as number[]) : [];
  const ToneText =
    Result.TestTone == null
      ? 'Not read'
      : Result.TestTone
        ? Outputs.length
          ? `On (output${Outputs.length === 1 ? '' : 's'} ${Outputs.join(', ')})`
          : 'On'
        : 'Off';
  const Body = [
    ...Head,
    Result.Model ? TextRow('Model', String(Result.Model)) : null,
    Result.DeviceName ? TextRow('Device name', String(Result.DeviceName)) : null,
    Result.Firmware ? TextRow('Firmware', FormatFirmware(String(Result.Firmware))) : null,
    Result.Serial ? TextRow('Serial', String(Result.Serial)) : null,
    Result.SampleRate ? TextRow('Sample rate', `${Number(Result.SampleRate) / 1000} kHz`) : null,
    Options.CheckTestTone
      ? Row('Test tone', Pill(Result.TestTone ? 'warning' : 'success', ToneText))
      : TextRow('Test tone', ToneText),
  ];

  let MutesHtml = '';
  if (Options.CheckMutes && Options.Channels.length) {
    const Readings = Array.isArray(Result.Mutes) ? (Result.Mutes as MuteReading[]) : null;
    if (!Readings) {
      MutesHtml = Note('Mutes not read');
    } else {
      MutesHtml = Readings.map((Reading) => {
        const Ok = Reading.Muted === false;
        const Badge =
          Reading.Muted == null
            ? Pill('danger', 'Not read')
            : Pill(Ok ? 'success' : 'warning', Ok ? 'Unmuted' : 'Muted');
        return Card({
          Title: ChannelLabel(Reading),
          Badge,
          Highlight: Ok,
          BodyHtml: Reading.Error
            ? `<div class="text-muted small text-break">${Esc(Reading.Error)}</div>`
            : '',
        });
      }).join('');
    }
    MutesHtml = `<div class="mt-2 d-grid gap-1">${MutesHtml}</div>`;
  }

  return Rows(Body) + MutesHtml;
}

export const Name = 'TASCAM MX-8A';
export const Description =
  'Logs in to a TASCAM MX-8A matrix mixer on its Ethernet control port (TCP 54726) and confirms it answers, reading its model, firmware, serial number and sample rate (read-only). Reports Degraded while the test tone is on, and optionally while listed inputs, mix buses or outputs are muted.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ParseHealthOptions,
  NextReplyLine,
  SplitParams,
  ParseReply,
  FormatFirmware,
  EvaluateHealth,
  QueryUnit,
  BuildActionCommand,
  MeterToDb,
  ParseLevelsWanted,
  ParseLabelOverrides,
  LiveSessions,
};
export {
  ID,
  Settings,
  Actions,
  Run,
  RunAction,
  DescribeAction,
  Debug,
  HasLiveLevels,
  GetTileWidget,
  StartLiveLevels,
  RetryLiveLevels,
  SetLiveLevel,
};
