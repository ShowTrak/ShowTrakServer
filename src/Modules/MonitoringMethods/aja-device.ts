// AJA device check over AJA's REST parameter API: the same `/config` interface
// on Ki Pro recorders, HELO / HELO Plus streamers, FS-series frame syncs and the
// other AJA network products. Built for "the recorder stopped and nobody saw"
// and for the alarms the device already raises on its own front panel.
//
// Protocol (AJA "REST API" docs, gitlab.aja.com/pub/rest_api, chapters 01, 02
// and 08, plus the HELO / Ki Pro chapters; cross-checked against Bitfocus
// companion-module-aja-kipro and companion-module-aja-helo):
//   - GET /config?action=get&paramid=eParamID_X answers one JSON object,
//       {"paramid":"33619978","name":"eParamID_VideoInSelect","value":"1","value_name":"HDMI"}
//     `value_name` is the enum text (a copy of the value for integers).
//   - GET /desc.json lists EVERY parameter descriptor the device has, as an
//     array of {param_id: "eParamID_...", param_name, string_attributes[], ...}.
//     Parameter sets vary per product and firmware, so the descriptors decide
//     which of the status parameters below are worth asking for at all.
//   - Alarms are parameters whose descriptor carries the string attributes
//     Content-Type = application/vnd.google.protobuf and protobuf_message =
//     "/alarm.proto". Their value is a base64 protobuf `Alarm` message:
//       state 1 (NORMAL 0 / ALARM 1), severity 2 (WARNING 0 / ERROR 1 /
//       FATAL 2), repeated error 3 { text 1, short_text 2 }.
//     The first error is the alarm's label ("Dropped Frames"); later ones
//     explain an active alarm. AJA also describes per-alarm "suppression"
//     parameters, but not the descriptor attribute that links an alarm to
//     its suppression control, so suppression is NOT honoured here: an alarm
//     the operator has suppressed on the device still shows (and degrades at
//     or above the chosen severity). AJA documents that these cover input signal
//     loss, temperature, media errors and the like, which is why this check
//     has no separate input-signal rule: the device's own alarm is the source
//     of truth, whatever the product calls it.
//   - Authentication, when turned on in the device: POST /authenticator/login
//     with `password_provided=...` answers {"login":"success"} and a session
//     cookie that every later request returns. Companion's HELO module notes a
//     404 is how an expired session shows, so a 401/403/404 with a cookie
//     triggers one fresh login.
//
// Status parameters read when the device has them (sources noted per entry in
// STATUS_PARAMS). Every request is `action=get`; nothing that changes device
// state is ever sent. The login POST creates a web session, nothing more.
//
// Not read: model and firmware. AJA documents no parameter for either, and
// parameter names are not guessed here.
//
// Actions (RunAction only; the check itself never sets anything), via the
// documented `/config?action=set` command parameters:
//   - Ki Pro family (Ki Pro GO / Ultra / Ultra Plus / Ultra 12G chapters):
//     eParamID_TransportCommand 1 Play, 3 Record, 4 Stop. AJA: "Stop: once to
//     pause, twice to stop (idle)"; either way a recording ends.
//   - HELO / HELO Plus (chapter 03): eParamID_ReplicatorCommand 1 Record,
//     2 Stop Recording, 3 Stream, 4 Stop Streaming.
//   The family is told apart by which command parameter the device describes
//   (cached desc.json) or, failing that, answers a plain `get` for. An action
//   the family has no command for is refused before anything is set.
//
// Assertions:
//   - CheckAlarms (default ON) + AlarmMinSeverity: an active device alarm at or
//     above the chosen severity, or a recorder / streamer that reports one of
//     its failure states.
//   - CheckRecording (default OFF): recorders sit idle between shows, so "must
//     be recording" is opted into for the show.
//   - CheckMediaRemaining (default OFF) + MinMediaPercent.
import { MonoRow, ResolveSnapshotTtlMs, TimeoutSetting } from './_blackmagic-shared';
import { Card, Esc, FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import {
  DecodeAlarm,
  ParseDescriptors,
  ParseParamReply,
  type AjaAlarm,
  type AjaParam,
} from './_aja-device-protocol';
import {
  CreateAjaClient,
  DEFAULT_PORT,
  DESC_CACHE,
  HostKey,
  ParseConfig,
  PasswordKey,
  QueryAja,
  SESSION_CACHE,
  SNAPSHOT_CACHE,
  type AjaConfig,
  type AjaSnapshot,
} from './_aja-device-client';
import { Actions, RunAction } from './_aja-device-actions';

export type { AjaAlarm, AjaDescriptors, AjaParam } from './_aja-device-protocol';
export type { AjaConfig, AjaSnapshot } from './_aja-device-client';
export { ParseParamReply, ParseDescriptors, DecodeAlarm, CreateAjaClient, QueryAja };

const ID = 'aja-device';
const DEFAULT_MIN_MEDIA_PERCENT = 10;

const SEVERITY_LABELS = ['Warning', 'Error', 'Fatal'];

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'HTTP port',
    Type: 'number',
    Default: DEFAULT_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
  },
  {
    Key: 'Password',
    Label: 'Password',
    Type: 'string',
    Default: '',
    Sensitive: true,
    Note: 'Only needed when authentication is turned on in the device. Leave it blank otherwise.',
  },
  {
    Key: 'CheckAlarms',
    Label: 'Check alarms',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded when the device raises an alarm (input loss, temperature, media and so on) or its recorder reports a failure.',
  },
  {
    Key: 'AlarmMinSeverity',
    Label: 'Lowest alarm severity',
    Type: 'select',
    Default: 'warning',
    Options: [
      { value: 'warning', label: 'Warning' },
      { value: 'error', label: 'Error' },
      { value: 'fatal', label: 'Fatal' },
    ],
    VisibleWhen: { Key: 'CheckAlarms', Equals: true },
    Note: 'Alarms below this severity are shown but do not degrade the check.',
  },
  {
    Key: 'CheckRecording',
    Label: 'Check recording',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded unless the device is recording. Enable it for the show, when the recorder should be rolling.',
  },
  {
    Key: 'CheckMediaRemaining',
    Label: 'Check media remaining',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when the free space on the current media drops below the minimum.',
  },
  {
    Key: 'MinMediaPercent',
    Label: 'Minimum media remaining (%)',
    Type: 'number',
    Default: DEFAULT_MIN_MEDIA_PERCENT,
    Min: 1,
    Max: 99,
    VisibleWhen: { Key: 'CheckMediaRemaining', Equals: true },
  },
  TimeoutSetting(),
];

// eParamID_TransportState numbering, from Companion aja-kipro (the AJA docs
// show only the parameters used to SET the transport). Used for the label only
// when the device sends no value_name, and for the recording / error tests.
// Companion leaves 4-7 and 9-13 out: they are the shuttle speeds, which it
// reads from eParamID_TransportCurrentSpeed instead, so those show the
// device's own value_name (or the bare number).
const KIPRO_TRANSPORT: Record<number, string> = {
  0: 'Unknown',
  1: 'Idle',
  2: 'Recording',
  3: 'Forward',
  8: 'Step forward',
  14: 'Step reverse',
  15: 'Paused',
  16: 'Idle error',
  17: 'Record error',
  18: 'Play error',
  19: 'Pause error',
  20: 'Shutdown',
};
const KIPRO_RECORDING = 2;
const KIPRO_ERRORS = new Set([16, 17, 18, 19]);

// eParamID_ReplicatorRecordState / StreamState (AJA HELO chapter 03). The
// device's own value_name is the enum identifier (`eRRSFailingInIdle`), so
// these tables are preferred over it for display.
const RECORD_STATES: Record<number, string> = {
  0: 'Uninitialized',
  1: 'Idle',
  2: 'Recording',
  3: 'Failing (idle)',
  4: 'Failing (recording)',
  5: 'Shutdown',
};
const STREAM_STATES: Record<number, string> = {
  ...RECORD_STATES,
  2: 'Streaming',
  4: 'Failing (streaming)',
};
const REPLICATOR_ACTIVE = 2;
const REPLICATOR_FAILING_ACTIVE = 4;
const REPLICATOR_FAILING = new Set([3, 4]);

// --- Settings / evaluation ----------------------------------------------------

export interface AjaOptions {
  CheckAlarms: boolean;
  /** 0 Warning, 1 Error, 2 Fatal. */
  AlarmMinSeverity: number;
  CheckRecording: boolean;
  CheckMediaRemaining: boolean;
  MinMediaPercent: number;
}

function ParseOptions(Target: MonitoringTargetLike): AjaOptions {
  const Cfg = (Target && Target.Settings) || {};
  const Min = Number(Cfg.MinMediaPercent);
  const Sev = String(Cfg.AlarmMinSeverity || 'warning').toLowerCase();
  return {
    // Default ON: an absent key still checks alarms.
    CheckAlarms: Cfg.CheckAlarms !== false,
    AlarmMinSeverity: Sev === 'fatal' ? 2 : Sev === 'error' ? 1 : 0,
    CheckRecording: Cfg.CheckRecording === true,
    CheckMediaRemaining: Cfg.CheckMediaRemaining === true,
    MinMediaPercent:
      Number.isFinite(Min) && Min > 0 ? Math.min(99, Min) : DEFAULT_MIN_MEDIA_PERCENT,
  };
}

const IntOf = (P: AjaParam | undefined): number | null => {
  if (!P || !/^-?\d+$/.test(P.Value.trim())) return null;
  return Number(P.Value.trim());
};

/** A display label for an enum parameter: the device's own text, else our table. */
function EnumLabel(
  P: AjaParam | undefined,
  Table: Record<number, string>,
  PreferTable = false
): string | null {
  if (!P) return null;
  const N = IntOf(P);
  const Named = P.ValueName && P.ValueName !== P.Value ? P.ValueName : '';
  const FromTable = N != null ? Table[N] || '' : '';
  return (PreferTable ? FromTable || Named : Named || FromTable) || P.Value || null;
}

/** True / false when a recorder state was read, null when the device has none. */
export function IsRecording(Snap: AjaSnapshot): boolean | null {
  const KiPro = IntOf(Snap.Params.eParamID_TransportState);
  const Replicator = IntOf(Snap.Params.eParamID_ReplicatorRecordState);
  if (KiPro == null && Replicator == null) return null;
  return (
    KiPro === KIPRO_RECORDING ||
    Replicator === REPLICATOR_ACTIVE ||
    Replicator === REPLICATOR_FAILING_ACTIVE
  );
}

/** The recorder / streamer failure states, as reasons. */
export function RecorderFaults(Snap: AjaSnapshot): string[] {
  const Out: string[] = [];
  const KiPro = IntOf(Snap.Params.eParamID_TransportState);
  if (KiPro != null && KIPRO_ERRORS.has(KiPro)) {
    Out.push(`Transport: ${EnumLabel(Snap.Params.eParamID_TransportState, KIPRO_TRANSPORT)}`);
  }
  const Rec = IntOf(Snap.Params.eParamID_ReplicatorRecordState);
  if (Rec != null && REPLICATOR_FAILING.has(Rec)) {
    Out.push(`Recorder: ${RECORD_STATES[Rec]}`);
  }
  const Stream = IntOf(Snap.Params.eParamID_ReplicatorStreamState);
  if (Stream != null && REPLICATOR_FAILING.has(Stream)) {
    Out.push(`Streamer: ${STREAM_STATES[Stream]}`);
  }
  return Out;
}

export function MediaPercent(Snap: AjaSnapshot): number | null {
  const N = IntOf(Snap.Params.eParamID_CurrentMediaAvailable);
  return N == null ? null : Math.max(0, Math.min(100, N));
}

function AlarmText(A: AjaAlarm): string {
  const Sev = SEVERITY_LABELS[A.Severity] || 'Warning';
  return `${A.Label} (${Sev.toLowerCase()})${A.Details.length ? `: ${A.Details.join('; ')}` : ''}`;
}

// The reasons a reachable device is unhealthy, per the enabled assertions.
function EvaluateHealth(Snap: AjaSnapshot, Options: AjaOptions): string[] {
  if (Snap.AuthFailed) return ['The device refused the password'];
  if (Snap.AuthRequired) return ['The device requires a password'];
  if (!Snap.IsAja) return ['Responded, but does not look like an AJA device'];

  const Reasons: string[] = [];
  if (Snap.Incomplete) Reasons.push(`Timed out reading ${Snap.Incomplete}`);

  if (Options.CheckAlarms) {
    for (const A of Snap.Alarms) {
      if (A.Active && A.Severity >= Options.AlarmMinSeverity) Reasons.push(AlarmText(A));
    }
    Reasons.push(...RecorderFaults(Snap));
  }

  if (Options.CheckRecording) {
    const Recording = IsRecording(Snap);
    if (Recording === null) {
      if (!Snap.Incomplete) Reasons.push('Failed to read the recording state');
    } else if (!Recording) {
      const DataLan = IntOf(Snap.Params.eParamID_MediaState) === 1;
      const State =
        EnumLabel(Snap.Params.eParamID_TransportState, KIPRO_TRANSPORT) ??
        EnumLabel(Snap.Params.eParamID_ReplicatorRecordState, RECORD_STATES, true);
      Reasons.push(
        `Not recording (${State ? `state ${State}` : 'idle'}${DataLan ? ', media in Data - LAN mode' : ''})`
      );
    }
  }

  if (Options.CheckMediaRemaining) {
    const Pct = MediaPercent(Snap);
    if (Pct === null) {
      if (!Snap.Incomplete) Reasons.push('Failed to read media remaining');
    } else if (Pct < Options.MinMediaPercent) {
      Reasons.push(`${Pct}% media remaining (minimum ${Options.MinMediaPercent}%)`);
    }
  }
  return Reasons;
}

// --- Run ------------------------------------------------------------------------

const SnapshotKey = (Config: AjaConfig) =>
  `${HostKey(Config.Address, Config.Port)}|${PasswordKey(Config.Password)}|${Config.TimeoutMs}`;

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };

  const Snap = (await SNAPSHOT_CACHE.GetOrCreate(
    SnapshotKey(Config),
    () => QueryAja(Config.Address, Config.Port, Config.Password, Config.TimeoutMs),
    { ttlMs: ResolveSnapshotTtlMs(Config.TimeoutMs) }
  )) as AjaSnapshot;

  if (!Snap.Reachable) {
    return { Success: false, Error: Snap.Error || 'No reply from the AJA device' };
  }

  const Options = ParseOptions(Target);
  const Reasons = EvaluateHealth(Snap, Options);
  const P = Snap.Params;

  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs: Snap.LatencyMs ?? null,
    IsAja: Snap.IsAja,
    AuthFailed: Snap.AuthFailed,
    AuthRequired: Snap.AuthRequired,
    HaveDescriptors: Snap.HaveDescriptors,
    SystemName: P.eParamID_SysName ? P.eParamID_SysName.Value : null,
    Transport: EnumLabel(P.eParamID_TransportState, KIPRO_TRANSPORT),
    RecordState: EnumLabel(P.eParamID_ReplicatorRecordState, RECORD_STATES, true),
    StreamState: EnumLabel(P.eParamID_ReplicatorStreamState, STREAM_STATES, true),
    Recording: IsRecording(Snap),
    MediaState: P.eParamID_MediaState
      ? P.eParamID_MediaState.ValueName || P.eParamID_MediaState.Value
      : null,
    MediaRemainingPercent: MediaPercent(Snap),
    VideoInput: P.eParamID_VideoInSelect
      ? P.eParamID_VideoInSelect.ValueName || P.eParamID_VideoInSelect.Value
      : null,
    CurrentClip: P.eParamID_CurrentClip ? P.eParamID_CurrentClip.Value || null : null,
    Timecode: P.eParamID_DisplayTimecode ? P.eParamID_DisplayTimecode.Value || null : null,
    Temperature: P.eParamID_Temperature ? P.eParamID_Temperature.Value : null,
    Alarms: Snap.Alarms,
    ActiveAlarms: Snap.Alarms.filter((A) => A.Active).length,
    Incomplete: Snap.Incomplete,
  };
}

// --- Actions --------------------------------------------------------------------
//
// The action list and RunAction live in _aja-device-actions.ts.

// A transport command has just changed what the cached snapshot describes.
function InvalidateCaches(Target: MonitoringTargetLike): void {
  const Config = ParseConfig(Target);
  SNAPSHOT_CACHE.Delete(SnapshotKey(Config));
}

// --- Debug ----------------------------------------------------------------------

function AlarmPill(A: AjaAlarm): string {
  if (A.Undecodable) return Pill('muted', 'Unreadable');
  if (!A.Active) return Pill('success', 'Normal');
  if (A.Severity >= 1) return Pill('danger', SEVERITY_LABELS[A.Severity] || 'Error');
  return Pill('warning', 'Warning');
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Options = ParseOptions(Target);
  const Reachable = !!(Result && Result.Success === true);

  const Head = Rows([
    TextRow('Host', `${Config.Address || '-'}:${Config.Port}`),
    Reachable && Result.SystemName ? TextRow('Name', String(Result.SystemName)) : null,
    Row('Status', HealthPill(Result, 'Healthy', false)),
    Reachable && Result.DegradedReason ? TextRow('Reason', String(Result.DegradedReason)) : null,
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach the AJA device'),
  ]);

  if (!Reachable) {
    return (
      Head +
      '<div class="mt-2">' +
      Note(
        `Failed to reach the AJA REST API (HTTP ${Config.Port}). Check the address and that the device's web interface is reachable.`
      ) +
      '</div>'
    );
  }
  if (Result.AuthFailed || Result.AuthRequired || Result.IsAja === false) return Head;

  const Status = Rows([
    Result.Transport ? TextRow('Transport', String(Result.Transport)) : null,
    Result.RecordState ? TextRow('Recorder', String(Result.RecordState)) : null,
    Result.StreamState ? TextRow('Streamer', String(Result.StreamState)) : null,
    Result.Recording != null
      ? Row(
          'Recording',
          Pill(Result.Recording ? 'danger' : 'muted', Result.Recording ? 'Yes' : 'No')
        )
      : null,
    Result.MediaState ? TextRow('Media mode', String(Result.MediaState)) : null,
    typeof Result.MediaRemainingPercent === 'number'
      ? MonoRow(
          'Media remaining',
          `${Result.MediaRemainingPercent}%${Options.CheckMediaRemaining ? ` (minimum ${Options.MinMediaPercent}%)` : ''}`
        )
      : null,
    Result.VideoInput ? TextRow('Video input', String(Result.VideoInput)) : null,
    Result.CurrentClip ? TextRow('Clip', String(Result.CurrentClip)) : null,
    Result.Timecode ? MonoRow('Timecode', String(Result.Timecode)) : null,
    Result.Temperature != null ? MonoRow('Temperature', String(Result.Temperature)) : null,
  ]);

  const Alarms: AjaAlarm[] = Array.isArray(Result.Alarms) ? (Result.Alarms as AjaAlarm[]) : [];
  // Active alarms first; within each group keep the device's own order.
  const Ordered = [...Alarms.filter((A) => A.Active), ...Alarms.filter((A) => !A.Active)];
  const AlarmCards = Ordered.map((A) =>
    Card({
      Title: A.Label,
      Badge: AlarmPill(A),
      BodyHtml: A.Details.length
        ? `<div class="text-muted small text-break">${A.Details.map(Esc).join(' · ')}</div>`
        : '',
    })
  ).join('');

  return (
    Head +
    `<div class="mt-2">${Status}</div>` +
    (Alarms.length
      ? `<div class="text-muted small mt-2 mb-1">Alarms (${Number(Result.ActiveAlarms) || 0} active of ${Alarms.length})</div>` +
        `<div class="d-grid gap-1">${AlarmCards}</div>`
      : '<div class="mt-2">' +
        Note(
          Result.HaveDescriptors
            ? 'This device reports no alarm parameters.'
            : 'Alarms could not be listed because the device did not return its parameter descriptors (desc.json).'
        ) +
        '</div>')
  );
}

export const Name = 'AJA Device';
export const Description =
  "Reads an AJA Ki Pro, HELO, FS-series frame sync or other AJA network device over AJA's REST parameter API, sending queries only. Degraded when the device raises an alarm or its recorder reports a failure; optionally also when it is not recording or media remaining drops below a minimum.";
export const Group = 'Video';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseParamReply,
  ParseDescriptors,
  DecodeAlarm,
  ParseConfig,
  ParseOptions,
  IsRecording,
  RecorderFaults,
  MediaPercent,
  EvaluateHealth,
  QueryAja,
  DESC_CACHE,
  SESSION_CACHE,
  SNAPSHOT_CACHE,
};
export { ID, Settings, Actions, Run, RunAction, InvalidateCaches, Debug };
