// Behringer WING / WING Rack / WING Compact console check over the console's
// native OSC-over-UDP remote protocol.
//
// Protocol (Patrick-Gilles Maillot, "WING Remote Protocols" V3.0.5-1, for WING
// FW 3.0.5 and above, cross-checked against Bitfocus
// companion-module-behringer-wing):
//   - OSC is served on UDP 2223 only. The console replies to the IP and port the
//     request came FROM, so one ephemeral socket per probe is enough and two
//     checks (or Companion on the same host) never fight over a port.
//   - `/?` (no args) -> `/? ,s "WING,<ip>,<name>,<model>,<serial>,<firmware>"`,
//     the same signature the native `WING?` discovery on UDP 2222 returns, e.g.
//     `WING,192.168.1.71,PGM,ngc-full,NO_SERIAL,1.08.1-0-g33e69f88:release`.
//     The model is `ngc-full` on the full-size desk; `wing-rack`,
//     `wing-compact` and `wing-bk` are documented for /$syscfg/$cnsmdl.
//   - Any leaf address sent with no arguments is a READ. Strings and enums
//     answer `,s <text>`; ints `,sfi <text> <raw 0..1> <value>`; floats
//     `,sff <text> <raw 0..1> <value>`. A fader at -oo answers text `-oo` and
//     value -144.
//   - `/<strip>/<n>/mute` is an int, 1 = muted, for ch 1-40, aux 1-8, bus 1-16,
//     main 1-4, mtx 1-8, dca 1-16 and mgrp 1-8. `/<strip>/<n>/fdr` is the fader
//     in dB (-144..10) on every strip but mute groups. `$name` is the read-only
//     name as shown on the scribble strip (ch/aux/bus/main/mtx); DCAs and mute
//     groups only have `name`.
//   - Status: `/$stat/lock` (int, clock lock), `/$stat/A|B|C/stat` (AES50 port:
//     `-`, OK, ERR, UPD), `/$stat/A|B|C/dev` (device on the port),
//     `/$stat/sc_stat` (StageConnect: OK, ERR); `/$globals/clkrate` (48000.0,
//     44100.0) and `/$globals/clksrc` (INT, A, B, C, AES, CARD, MOD).
//   - Library: `/$ctl/lib/$actshow` (open show, e.g. `I:SHOW2`) and
//     `/$ctl/lib/$active` (active scene, e.g. `I:SHOW2/scene_1.snap`).
//   - Writes are the same address with a typed argument. WING does NOT echo a
//     write over UDP, so every action reads the value back.
//   - Scene recall (Companion's "Recall Scene by Number"):
//     `/$ctl/lib/$actionidx ,i <n>` then `/$ctl/lib/$action ,s GO`; GONEXT and
//     GOPREV step through the open show. A show must be open.
//
// Design:
//   - One probe = one short exchange: `/?` first (the fingerprint and the reply
//     time), then every enabled read is sent at once, each as its own datagram
//     (WING does not accept OSC bundles). UDP is lossy, so unanswered reads are
//     re-sent on a short interval until answered or the probe deadline passes.
//     Reads are idempotent, so a duplicate is harmless.
//   - Replies are matched by OSC address, never by arrival order.
//   - No subscription (`/*s`, `/*S`, `/*b`) is ever sent: WING allows only one
//     subscriber, and taking it would steal Companion's or a tablet's feed.
//     Nothing outlives the probe, so no interest TTL is needed.
//   - Run() never writes. Only RunAction, reached by an operator's press, does.
import { Card, FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WING_OSC_PORT,
  FADER_MINUS_INF_DB,
  ModelLabel,
  ParseAes50Ports,
  ParseConfig,
  ParseDb,
  ParseIntValue,
  ParseSampleRate,
  ParseStrip,
  ParseStripList,
  ParseSwitch,
  ParseWingInfo,
  STRIP_KINDS,
  StripKey,
  StripLabel,
  StripPath,
  ValidateConfig,
  type Aes50Port,
  type StripRef,
} from './_behringer-wing-protocol';
import {
  FollowupPaths,
  OpenWingSession,
  QueryWing,
  type WingAes50State,
  type WingSnapshot,
  type WingStripState,
} from './_behringer-wing-session';
import { Actions, DescribeAction, GetActionOptions, RunAction } from './_behringer-wing-actions';

const ID = 'behringer-wing';

const CLOCK_SOURCES = ['INT', 'A', 'B', 'C', 'AES', 'CARD', 'MOD'];

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'OSC port',
    Type: 'number',
    Default: DEFAULT_WING_OSC_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'WING consoles answer OSC on UDP 2223.',
  },
  {
    Key: 'CheckName',
    Label: 'Check console name',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded when a different console answers on this address.',
  },
  {
    Key: 'ExpectedName',
    Label: 'Expected console name',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'CheckName', Equals: true },
    Note: 'The console name shown in the console’s Setup screen. Not case-sensitive.',
  },
  {
    Key: 'CheckClock',
    Label: 'Check clock',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded while the console clock is not locked.',
  },
  {
    Key: 'ExpectedClockSource',
    Label: 'Expected clock source',
    Type: 'select',
    Default: '',
    Options: [
      { value: '', label: 'Any' },
      { value: 'INT', label: 'Internal' },
      { value: 'A', label: 'AES50 A' },
      { value: 'B', label: 'AES50 B' },
      { value: 'C', label: 'AES50 C' },
      { value: 'AES', label: 'AES/EBU' },
      { value: 'CARD', label: 'Card' },
      { value: 'MOD', label: 'Module' },
    ],
    VisibleWhen: { Key: 'CheckClock', Equals: true },
    Note: 'Reports Degraded when the master clock source is different.',
  },
  {
    Key: 'ExpectedSampleRate',
    Label: 'Expected sample rate',
    Type: 'select',
    Default: '',
    Options: [
      { value: '', label: 'Any' },
      { value: '48000', label: '48 kHz' },
      { value: '44100', label: '44.1 kHz' },
    ],
    VisibleWhen: { Key: 'CheckClock', Equals: true },
  },
  {
    Key: 'CheckAes50',
    Label: 'Check AES50 links',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded while a listed AES50 port has no healthy link.',
  },
  {
    Key: 'Aes50Ports',
    Label: 'AES50 ports',
    Type: 'list',
    Default: ['A'],
    VisibleWhen: { Key: 'CheckAes50', Equals: true },
    Note: 'A, B or C. Each listed port must report OK.',
  },
  {
    Key: 'CheckStageConnect',
    Label: 'Check StageConnect',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded while StageConnect reports an error.',
  },
  {
    Key: 'CheckShow',
    Label: 'Check show and scene',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded when a different show or scene is loaded.',
  },
  {
    Key: 'ExpectedShow',
    Label: 'Expected show',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'CheckShow', Equals: true },
    Note: 'The show name, e.g. SHOW2. Leave blank to accept any show. Not case-sensitive.',
  },
  {
    Key: 'ExpectedScene',
    Label: 'Expected scene',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'CheckShow', Equals: true },
    Note: 'The scene name, e.g. scene_1. Leave blank to accept any scene. Not case-sensitive.',
  },
  {
    Key: 'CheckStrips',
    Label: 'Check strips',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded while any listed strip is muted.',
  },
  {
    Key: 'MonitoredStrips',
    Label: 'Strips',
    Type: 'list',
    Default: [],
    VisibleWhen: { Key: 'CheckStrips', Equals: true },
    Note: 'For example Main 1, Ch 12, Bus 3, Aux 2, Mtx 1, DCA 4 or Mgrp 1 (a mute group is flagged while engaged). Up to 32.',
  },
  {
    Key: 'CheckFaders',
    Label: 'Flag faders at −∞',
    Type: 'boolean',
    Default: false,
    VisibleWhen: { Key: 'CheckStrips', Equals: true },
    Note: 'Also report Degraded while a listed strip’s fader is fully down. Mute groups have no fader.',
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

// --- Options ---------------------------------------------------------------

interface HealthOptions {
  CheckName: boolean;
  ExpectedName: string;
  CheckClock: boolean;
  ExpectedClockSource: string;
  ExpectedSampleRate: number | null;
  CheckAes50: boolean;
  Aes50Ports: Aes50Port[];
  InvalidAes50: string[];
  CheckStageConnect: boolean;
  CheckShow: boolean;
  ExpectedShow: string;
  ExpectedScene: string;
  CheckStrips: boolean;
  Strips: StripRef[];
  InvalidStrips: string[];
  CheckFaders: boolean;
}

function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  const Source = String(Cfg.ExpectedClockSource || '')
    .trim()
    .toUpperCase();
  const Rate = Number(Cfg.ExpectedSampleRate);
  const Aes = ParseAes50Ports(Cfg.Aes50Ports);
  const StripList = ParseStripList(Cfg.MonitoredStrips);
  return {
    CheckName: !!Cfg.CheckName,
    ExpectedName: String(Cfg.ExpectedName || '').trim(),
    CheckClock: !!Cfg.CheckClock,
    ExpectedClockSource: CLOCK_SOURCES.includes(Source) ? Source : '',
    ExpectedSampleRate: Rate === 48000 || Rate === 44100 ? Rate : null,
    CheckAes50: !!Cfg.CheckAes50,
    Aes50Ports: Aes.Ports,
    InvalidAes50: Aes.Invalid,
    CheckStageConnect: !!Cfg.CheckStageConnect,
    CheckShow: !!Cfg.CheckShow,
    ExpectedShow: String(Cfg.ExpectedShow || '').trim(),
    ExpectedScene: String(Cfg.ExpectedScene || '').trim(),
    CheckStrips: !!Cfg.CheckStrips,
    Strips: StripList.Strips,
    InvalidStrips: StripList.Invalid,
    CheckFaders: !!Cfg.CheckFaders,
  };
}

// --- Evaluation -------------------------------------------------------------

// A show or scene name as an operator would type it: `I:SHOW2/scene_1.snap`
// -> `scene_1`, `I:SHOW2` -> `show2`.
function LibraryBaseName(Value: string): string {
  const Last =
    Value.trim()
      .replace(/^[A-Za-z]:/, '')
      .split(/[\\/]/)
      .filter(Boolean)
      .pop() || '';
  return Last.replace(/\.[A-Za-z0-9]+$/, '').toLowerCase();
}

function LibraryNameMatches(Actual: string | null, Expected: string): boolean {
  const A = String(Actual || '').trim();
  if (!A) return false;
  if (A.toLowerCase() === Expected.toLowerCase()) return true;
  return LibraryBaseName(A) === LibraryBaseName(Expected);
}

function FormatRate(Rate: number): string {
  return Rate === 44100 ? '44.1 kHz' : `${Rate / 1000} kHz`;
}

function FormatDb(Db: number | null): string {
  if (Db == null) return '-';
  if (Db <= FADER_MINUS_INF_DB) return '−∞ dB';
  return `${Db.toFixed(1)} dB`;
}

const AES50_STATE_LABELS: Record<string, string> = {
  '-': 'no link',
  ERR: 'error',
  UPD: 'updating',
};

// The reasons a reachable console is unhealthy, per the enabled toggles. Pure,
// exported via _internal for unit tests.
function EvaluateHealth(Snapshot: WingSnapshot, Options: HealthOptions): string[] {
  if (!Snapshot.IsConsole) {
    return ['Responded, but does not look like a Behringer WING'];
  }
  const Reasons: string[] = [];

  if (Options.CheckName && Options.ExpectedName) {
    const Actual = String((Snapshot.Info && Snapshot.Info.Name) || '').trim();
    if (Actual.toLowerCase() !== Options.ExpectedName.toLowerCase()) {
      Reasons.push(`Name "${Actual || '(blank)'}" (expected "${Options.ExpectedName}")`);
    }
  }

  if (Options.CheckClock) {
    if (Snapshot.ClockLocked === false) Reasons.push('Clock not locked');
    else if (Snapshot.ClockLocked == null) Reasons.push('Failed to read the clock lock state');
    if (Options.ExpectedClockSource) {
      if (Snapshot.ClockSource == null) Reasons.push('Failed to read the clock source');
      else if (Snapshot.ClockSource !== Options.ExpectedClockSource) {
        Reasons.push(
          `Clock source ${Snapshot.ClockSource} (expected ${Options.ExpectedClockSource})`
        );
      }
    }
    if (Options.ExpectedSampleRate != null) {
      if (Snapshot.SampleRate == null) Reasons.push('Failed to read the sample rate');
      else if (Snapshot.SampleRate !== Options.ExpectedSampleRate) {
        Reasons.push(
          `Sample rate ${FormatRate(Snapshot.SampleRate)} (expected ${FormatRate(Options.ExpectedSampleRate)})`
        );
      }
    }
  }

  if (Options.CheckAes50) {
    for (const Bad of Options.InvalidAes50) Reasons.push(`Unknown AES50 port "${Bad}"`);
    for (const Port of Options.Aes50Ports) {
      const State = Snapshot.Aes50.find((P) => P.Port === Port);
      const Value = State ? State.State : null;
      if (Value == null) Reasons.push(`Failed to read AES50 ${Port}`);
      else if (Value.toUpperCase() !== 'OK') {
        Reasons.push(`AES50 ${Port}: ${AES50_STATE_LABELS[Value.toUpperCase()] || Value}`);
      }
    }
  }

  if (Options.CheckStageConnect) {
    if (Snapshot.StageConnect == null) Reasons.push('Failed to read the StageConnect status');
    else if (Snapshot.StageConnect.toUpperCase() !== 'OK') {
      Reasons.push(
        `StageConnect: ${Snapshot.StageConnect.toUpperCase() === 'ERR' ? 'error' : Snapshot.StageConnect}`
      );
    }
  }

  if (Options.CheckShow) {
    if (Options.ExpectedShow && !LibraryNameMatches(Snapshot.ShowName, Options.ExpectedShow)) {
      Reasons.push(
        Snapshot.ShowName
          ? `Show "${Snapshot.ShowName}" (expected "${Options.ExpectedShow}")`
          : `No show open (expected "${Options.ExpectedShow}")`
      );
    }
    if (Options.ExpectedScene && !LibraryNameMatches(Snapshot.SceneName, Options.ExpectedScene)) {
      Reasons.push(
        Snapshot.SceneName
          ? `Scene "${Snapshot.SceneName}" (expected "${Options.ExpectedScene}")`
          : `No scene loaded (expected "${Options.ExpectedScene}")`
      );
    }
  }

  if (Options.CheckStrips) {
    for (const Bad of Options.InvalidStrips) Reasons.push(`Unknown strip "${Bad}"`);
    for (const Ref of Options.Strips) {
      const Key = StripKey(Ref);
      const State = Snapshot.Strips.find((S) => S.Strip === Key) || {
        Strip: Key,
        Name: null,
        Muted: null,
        FaderDb: null,
      };
      const Label = StripLabel(State);
      if (State.Muted === true)
        Reasons.push(`${Label}: ${Ref.Kind === 'mgrp' ? 'engaged' : 'muted'}`);
      else if (State.Muted == null) Reasons.push(`${Label}: failed to read mute state`);
      if (Options.CheckFaders && STRIP_KINDS[Ref.Kind].HasFader) {
        if (State.FaderDb == null) Reasons.push(`${Label}: failed to read fader`);
        else if (State.FaderDb <= FADER_MINUS_INF_DB) Reasons.push(`${Label}: fader at −∞`);
      }
    }
  }

  return Reasons;
}

// --- Run / Debug ------------------------------------------------------------

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const ConfigError = ValidateConfig(Config);
  if (ConfigError) return { Success: false, Error: ConfigError };
  const Options = ParseHealthOptions(Target);

  const Outcome = await QueryWing(Config, {
    Aes50Ports: Options.CheckAes50 ? Options.Aes50Ports : [],
    StageConnect: Options.CheckStageConnect,
    Strips: Options.CheckStrips ? Options.Strips : [],
    Faders: Options.CheckStrips && Options.CheckFaders,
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
  const Info = Snap.Info;
  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs: Snap.LatencyMs,
    IsConsole: Snap.IsConsole,
    Model: Info ? Info.Model || null : null,
    ModelLabel: ModelLabel(Info ? Info.Model : null),
    ConsoleName: Info ? Info.Name || null : null,
    Serial: Info ? Info.Serial || null : null,
    Firmware: Info ? Info.Firmware || null : null,
    ReportedIp: Info ? Info.Ip || null : null,
    ClockLocked: Snap.ClockLocked,
    ClockSource: Snap.ClockSource,
    SampleRate: Snap.SampleRate,
    ShowName: Snap.ShowName,
    SceneName: Snap.SceneName,
    StageConnect: Snap.StageConnect,
    Aes50: Snap.Aes50,
    Strips: Snap.Strips,
    ConsoleError: Snap.ConsoleError,
  };
}

function Aes50Pill(State: string | null): string {
  if (State == null) return Pill('muted', 'No reply');
  const Upper = State.toUpperCase();
  if (Upper === 'OK') return Pill('success', 'OK');
  return Pill('warning', AES50_STATE_LABELS[Upper] || State);
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Reachable = !!(Result && Result.Success === true);
  const Identity = [Result && (Result.ModelLabel || Result.Model), Result && Result.ConsoleName]
    .filter((Part) => Part != null && String(Part).trim() !== '')
    .join(' · ');
  const Clock = [
    typeof Result.SampleRate === 'number' ? FormatRate(Result.SampleRate) : null,
    Result.ClockSource ? `source ${Result.ClockSource}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const Head = Rows([
    TextRow('Host', `${Config.Address || '-'}:${Config.Port}`),
    Identity ? TextRow('Console', Identity) : null,
    Reachable && Result.Serial ? TextRow('Serial', Result.Serial) : null,
    Reachable && Result.Firmware ? TextRow('Firmware', Result.Firmware) : null,
    Reachable && Result.ReportedIp ? TextRow('Reported IP', Result.ReportedIp) : null,
    Row('Status', HealthPill(Result)),
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach the console'),
    Reachable && Clock ? TextRow('Clock', Clock) : null,
    Reachable && Result.ClockLocked != null
      ? Row(
          'Clock lock',
          Result.ClockLocked ? Pill('success', 'Locked') : Pill('warning', 'Not locked')
        )
      : null,
    Reachable && Result.ShowName ? TextRow('Show', Result.ShowName) : null,
    Reachable && Result.SceneName ? TextRow('Scene', Result.SceneName) : null,
    Reachable && Result.StageConnect != null
      ? Row(
          'StageConnect',
          String(Result.StageConnect).toUpperCase() === 'OK'
            ? Pill('success', 'OK')
            : Pill('warning', Result.StageConnect)
        )
      : null,
  ]);
  if (!Reachable) {
    return (
      Head +
      '<div class="mt-2">' +
      Note(`Failed to reach the console over OSC. WING answers on UDP ${DEFAULT_WING_OSC_PORT}.`) +
      '</div>'
    );
  }

  const Aes50 = Array.isArray(Result.Aes50) ? (Result.Aes50 as WingAes50State[]) : [];
  const Strips = Array.isArray(Result.Strips) ? (Result.Strips as WingStripState[]) : [];
  const Cards = [
    ...Aes50.map((P) =>
      Card({
        Title: P.Device ? `AES50 ${P.Port} (${P.Device})` : `AES50 ${P.Port}`,
        Badge: Aes50Pill(P.State),
      })
    ),
    ...Strips.map((S) =>
      Card({
        Title: StripLabel(S),
        Badge:
          (S.FaderDb != null
            ? `<span class="text-muted small font-monospace me-2">${FormatDb(S.FaderDb)}</span>`
            : '') +
          (S.Muted === false
            ? Pill('success', S.Kind === 'mgrp' ? 'Released' : 'On')
            : S.Muted === true
              ? Pill('warning', S.Kind === 'mgrp' ? 'Engaged' : 'Muted')
              : Pill('muted', 'No reply')),
      })
    ),
  ].join('');
  const ErrorNote = Result.ConsoleError
    ? '<div class="mt-2">' +
      Note(`The console answered: ${String(Result.ConsoleError)}.`) +
      '</div>'
    : '';
  return (Cards ? Head + `<div class="d-grid gap-1 mt-2">${Cards}</div>` : Head) + ErrorNote;
}

export const Name = 'Behringer WING';
export const Description =
  'Queries a Behringer WING, WING Rack or WING Compact over its OSC remote protocol (UDP 2223) for the model, name, serial and firmware. Optionally flags a different console name, an unlocked or unexpected clock, AES50 or StageConnect faults, a different show or scene, or muted listed strips. Mute and scene actions are available from the monitor.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ValidateConfig,
  ParseHealthOptions,
  ParseStrip,
  ParseStripList,
  ParseAes50Ports,
  StripKey,
  StripPath,
  ParseWingInfo,
  ModelLabel,
  ParseIntValue,
  ParseSwitch,
  ParseDb,
  ParseSampleRate,
  LibraryBaseName,
  LibraryNameMatches,
  FollowupPaths,
  EvaluateHealth,
  QueryWing,
  OpenWingSession,
};
export { ID, Settings, Actions, Run, RunAction, GetActionOptions, DescribeAction, Debug };
export {
  DEFAULT_WING_OSC_PORT,
  MAX_MONITORED_STRIPS,
  type StripKind,
  type StripRef,
  type WingConfig,
  type WingInfo,
} from './_behringer-wing-protocol';
export {
  QueryWing,
  type WingAes50State,
  type WingProbeOutcome,
  type WingProbeWants,
  type WingSession,
  type WingSnapshot,
  type WingStripState,
} from './_behringer-wing-session';
