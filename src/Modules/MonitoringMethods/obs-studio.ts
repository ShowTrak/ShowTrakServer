// OBS Studio check over obs-websocket 5 (built into OBS 28+; Tools →
// WebSocket Server Settings).
//
// Protocol (obsproject/obs-websocket docs/generated/protocol.md):
//   - WebSocket, default port 4455, JSON text frames by default. Every message
//     is { op, d }.
//   - The server speaks first: Hello (op 0) { obsStudioVersion,
//     obsWebSocketVersion, rpcVersion, authentication?: { challenge, salt } }.
//   - The client answers Identify (op 1) { rpcVersion, authentication?,
//     eventSubscriptions }. With authentication present, the string is
//     base64(sha256(base64(sha256(password + salt)) + challenge)). A wrong or
//     missing password closes the socket with code 4009 (AuthenticationFailed).
//   - Identified (op 2) → the client may send a RequestBatch (op 8) and gets one
//     RequestBatchResponse (op 9) whose results carry each request's requestId,
//     requestStatus { result, code, comment } and responseData.
//
// Design:
//   - One short-lived connection per probe; eventSubscriptions 0 so OBS never
//     pushes events at us; one batch of five read-only requests (GetVersion,
//     GetStreamStatus, GetRecordStatus, GetStats, GetCurrentProgramScene); a
//     normal 1000 close. The configured Timeout bounds the WHOLE probe.
//   - Node's global WebSocket (Node 22+, Electron's main process): no
//     dependency. The constructor is swappable through _internal for tests.
//   - A rejected password is a configuration fault on a reachable OBS, so it is
//     Degraded with a clear reason rather than Offline.
//   - Dropped frames are judged over the DELTA since a per-check baseline
//     (a module-level map; see "Dropped-frame deltas"), not OBS's since-launch
//     totals;
//     otherwise one bad minute an hour ago would degrade the check forever.
//     OBS keeps three separate counters, matching its Stats dock, and each is
//     judged on its own against the same percentage:
//       network  : GetStreamStatus outputSkippedFrames / outputTotalFrames
//                  ("Dropped frames (network)"; only while the stream is live)
//       encoding : GetStats outputSkippedFrames / outputTotalFrames
//                  ("Skipped frames due to encoding lag")
//       rendering: GetStats renderSkippedFrames / renderTotalFrames
//                  ("Frames missed due to rendering lag")
//     Summing them would mix frames of different meaning (a rendered frame is
//     not a sent frame), and naming which one is failing is the useful part.
//     The first probe, an OBS restart or an output restart (a counter going
//     backwards) and a window under 5 s or 60 frames give no verdict.
import { Esc, FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import {
  BuildAuthString,
  BuildUrl,
  QueryObs,
  SetWebSocketImpl,
  type ObsConfig,
} from './_obs-studio-session';
import { ParseBatchResults, type ObsSnapshot } from './_obs-studio-snapshot';
import {
  AdvanceDropBaseline,
  BaselineKey,
  Baselines,
  CountersOf,
  GetRunCacheKeyExtra,
  MIN_DROP_FRAMES,
  MIN_DROP_WINDOW_MS,
  ResetBaselines,
  SetClock,
  StepDropBaseline,
  type DropDelta,
  type DropDeltas,
} from './_obs-studio-drops';

export type { ObsConfig, WebSocketCtor, WebSocketLike } from './_obs-studio-session';
export type { ObsCounters, ObsProbeOutcome, ObsSnapshot } from './_obs-studio-snapshot';
export type { DropBaseline, DropDelta, DropDeltas } from './_obs-studio-drops';
export { QueryObs };

const ID = 'obs-studio';

export const DEFAULT_OBS_PORT = 4455;
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_MAX_DROPPED_PERCENT = 1;

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'WebSocket port',
    Type: 'number',
    Default: DEFAULT_OBS_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'Server Port under Tools → WebSocket Server Settings in OBS.',
  },
  {
    Key: 'Password',
    Label: 'Password',
    Type: 'string',
    Default: '',
    Sensitive: true,
    Note: 'Server Password from the same dialog. Leave blank when authentication is turned off.',
  },
  {
    Key: 'CheckStreaming',
    Label: 'Check streaming',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded unless OBS is streaming, and while the stream is reconnecting.',
  },
  {
    Key: 'CheckRecording',
    Label: 'Check recording',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded unless OBS is recording. A paused recording counts as Degraded.',
  },
  {
    Key: 'CheckDroppedFrames',
    Label: 'Check dropped frames',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded when network drops, encoding lag or rendering lag exceed the limit since the last verdict.',
  },
  {
    Key: 'MaxDroppedPercent',
    Label: 'Maximum dropped frames (%)',
    Type: 'number',
    Default: DEFAULT_MAX_DROPPED_PERCENT,
    Min: 0,
    Max: 100,
    VisibleWhen: { Key: 'CheckDroppedFrames', Equals: true },
    Note: 'Applied to each counter separately over at least 5 seconds and 60 frames since the last verdict. The first check after OBS starts gives no verdict.',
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

// --- Config -----------------------------------------------------------------

function ParseConfig(Target: MonitoringTargetLike): ObsConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number(Cfg.Port);
  const Timeout = Number(Cfg.Timeout);
  return {
    Address: String((Target && Target.Address) || '').trim(),
    Port: Number.isFinite(Port) && Port > 0 ? Math.floor(Port) : DEFAULT_OBS_PORT,
    TimeoutMs: Number.isFinite(Timeout) && Timeout > 0 ? Math.floor(Timeout) : DEFAULT_TIMEOUT_MS,
    // Not trimmed: a password may legitimately start or end with a space.
    Password: Cfg.Password == null ? '' : String(Cfg.Password),
  };
}

interface HealthOptions {
  CheckStreaming: boolean;
  CheckRecording: boolean;
  CheckDroppedFrames: boolean;
  MaxDroppedPercent: number;
}

function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  const Max = Number(Cfg.MaxDroppedPercent);
  return {
    CheckStreaming: !!Cfg.CheckStreaming,
    CheckRecording: !!Cfg.CheckRecording,
    CheckDroppedFrames: !!Cfg.CheckDroppedFrames,
    MaxDroppedPercent:
      Cfg.MaxDroppedPercent != null && Cfg.MaxDroppedPercent !== '' && Number.isFinite(Max)
        ? Math.max(0, Math.min(100, Max))
        : DEFAULT_MAX_DROPPED_PERCENT,
  };
}

// --- Evaluation -------------------------------------------------------------

function FormatPercent(Value: number): string {
  return `${Math.round(Value * 10) / 10}%`;
}

// The reasons a reachable OBS is unhealthy, per the enabled toggles. Pure;
// exported via _internal for unit tests.
function EvaluateHealth(
  Snapshot: ObsSnapshot,
  Deltas: DropDeltas,
  Options: HealthOptions
): string[] {
  const Reasons: string[] = [];

  if (Options.CheckStreaming) {
    if (!Snapshot.Stream) Reasons.push('Failed to read the stream status');
    else if (Snapshot.Stream.Reconnecting) Reasons.push('Stream reconnecting');
    else if (!Snapshot.Stream.Active) Reasons.push('Not streaming');
  }

  if (Options.CheckRecording) {
    if (!Snapshot.Record) Reasons.push('Failed to read the recording status');
    else if (!Snapshot.Record.Active) Reasons.push('Not recording');
    else if (Snapshot.Record.Paused) Reasons.push('Recording paused');
  }

  if (Options.CheckDroppedFrames) {
    const Limit = Options.MaxDroppedPercent;
    const Judge = (Delta: DropDelta | null, Label: string): void => {
      if (Delta && Delta.Skipped > 0 && Delta.Percent > Limit) {
        Reasons.push(`${Label} ${FormatPercent(Delta.Percent)} (limit ${Limit}%)`);
      }
    };
    Judge(Deltas.Network, 'Dropped frames (network)');
    Judge(Deltas.Encoding, 'Encoding lag');
    Judge(Deltas.Rendering, 'Rendering lag');
  }

  return Reasons;
}

// --- Run / Debug ------------------------------------------------------------

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const Options = ParseHealthOptions(Target);
  const Outcome = await QueryObs(Config);

  if (Outcome.Kind === 'offline') return { Success: false, Error: Outcome.Error };
  if (Outcome.Kind === 'not-obs') {
    return {
      Success: true,
      Degraded: true,
      DegradedReason: Outcome.Reason,
      LatencyMs: Outcome.LatencyMs,
    };
  }
  if (Outcome.Kind === 'auth-failed') {
    return {
      Success: true,
      Degraded: true,
      DegradedReason: Outcome.Reason,
      AuthFailed: true,
      ...Outcome.Snapshot,
    };
  }

  const Snap = Outcome.Snapshot;
  const Deltas = StepDropBaseline(BaselineKey(Target, Config), Snap);
  const Reasons = EvaluateHealth(Snap, Deltas, Options);

  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs: Snap.LatencyMs,
    ObsVersion: Snap.ObsVersion,
    WebSocketVersion: Snap.WebSocketVersion,
    RpcVersion: Snap.RpcVersion,
    Platform: Snap.Platform,
    PlatformDescription: Snap.PlatformDescription,
    AuthRequired: Snap.AuthRequired,
    StreamActive: Snap.Stream ? Snap.Stream.Active : null,
    StreamReconnecting: Snap.Stream ? Snap.Stream.Reconnecting : null,
    StreamTimecode: Snap.Stream ? Snap.Stream.Timecode : null,
    StreamDurationMs: Snap.Stream ? Snap.Stream.DurationMs : null,
    StreamCongestion: Snap.Stream ? Snap.Stream.Congestion : null,
    StreamBytes: Snap.Stream ? Snap.Stream.Bytes : null,
    StreamSkippedFrames: Snap.Stream ? Snap.Stream.SkippedFrames : null,
    StreamTotalFrames: Snap.Stream ? Snap.Stream.TotalFrames : null,
    RecordActive: Snap.Record ? Snap.Record.Active : null,
    RecordPaused: Snap.Record ? Snap.Record.Paused : null,
    RecordTimecode: Snap.Record ? Snap.Record.Timecode : null,
    RecordDurationMs: Snap.Record ? Snap.Record.DurationMs : null,
    RecordBytes: Snap.Record ? Snap.Record.Bytes : null,
    CpuUsage: Snap.Stats ? Snap.Stats.CpuUsage : null,
    MemoryUsage: Snap.Stats ? Snap.Stats.MemoryUsage : null,
    AvailableDiskSpace: Snap.Stats ? Snap.Stats.AvailableDiskSpace : null,
    ActiveFps: Snap.Stats ? Snap.Stats.ActiveFps : null,
    AverageFrameRenderTime: Snap.Stats ? Snap.Stats.AverageFrameRenderTime : null,
    RenderSkippedFrames: Snap.Stats ? Snap.Stats.RenderSkippedFrames : null,
    RenderTotalFrames: Snap.Stats ? Snap.Stats.RenderTotalFrames : null,
    OutputSkippedFrames: Snap.Stats ? Snap.Stats.OutputSkippedFrames : null,
    OutputTotalFrames: Snap.Stats ? Snap.Stats.OutputTotalFrames : null,
    ProgramScene: Snap.ProgramScene,
    DropDeltas: Deltas,
    RequestErrors: Snap.RequestErrors,
  };
}

function MonoRow(Label: string, Value: string): string {
  return Row(Label, `<span class="font-monospace">${Value}</span>`);
}

function FormatBytes(Value: unknown): string {
  const N = Number(Value);
  if (Value == null || !Number.isFinite(N)) return '-';
  const Units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let V = N;
  let I = 0;
  while (V >= 1024 && I < Units.length - 1) {
    V /= 1024;
    I++;
  }
  return `${I === 0 ? V : V.toFixed(1)} ${Units[I]}`;
}

function OutputPill(Active: unknown, Warn: boolean, WarnText: string): string {
  if (Active == null) return Pill('muted', 'Unknown');
  if (Warn) return Pill('warning', WarnText);
  return Active ? Pill('success', 'Live') : Pill('muted', 'Off');
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Reachable = !!(Result && Result.Success === true);
  const Num1 = (Value: unknown, Suffix = ''): string =>
    Value == null || !Number.isFinite(Number(Value))
      ? '-'
      : `${Math.round(Number(Value) * 10) / 10}${Suffix}`;
  const Frames = (Skipped: unknown, Total: unknown): string =>
    Skipped == null || Total == null ? '-' : `${Number(Skipped)} / ${Number(Total)}`;

  const Identity = [
    Result && Result.ObsVersion ? `OBS ${Result.ObsVersion}` : null,
    Result && Result.WebSocketVersion ? `obs-websocket ${Result.WebSocketVersion}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const Rows0: Array<string | null> = [
    TextRow('Host', `${Config.Address || '-'}:${Config.Port}`),
    Identity ? TextRow('Version', Identity) : null,
    Reachable && Result.PlatformDescription
      ? TextRow('Platform', Result.PlatformDescription)
      : null,
    Row('Status', HealthPill(Result)),
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach OBS'),
  ];

  if (Reachable && Result.ProgramScene != null) {
    Rows0.push(TextRow('Program scene', Result.ProgramScene));
  }
  if (Reachable && Result.StreamActive !== undefined) {
    Rows0.push(
      Row(
        'Stream',
        OutputPill(Result.StreamActive, !!Result.StreamReconnecting, 'Reconnecting') +
          (Result.StreamActive
            ? ` <span class="font-monospace">${Esc(Result.StreamTimecode || '')} · ${Esc(FormatBytes(Result.StreamBytes))}</span>`
            : '')
      )
    );
    Rows0.push(
      MonoRow(
        'Dropped (network)',
        Esc(Frames(Result.StreamSkippedFrames, Result.StreamTotalFrames))
      )
    );
  }
  if (Reachable && Result.RecordActive !== undefined) {
    Rows0.push(
      Row(
        'Recording',
        OutputPill(Result.RecordActive, !!(Result.RecordActive && Result.RecordPaused), 'Paused') +
          (Result.RecordActive
            ? ` <span class="font-monospace">${Esc(Result.RecordTimecode || '')} · ${Esc(FormatBytes(Result.RecordBytes))}</span>`
            : '')
      )
    );
  }
  if (Reachable && Result.CpuUsage !== undefined) {
    Rows0.push(MonoRow('CPU', Esc(Num1(Result.CpuUsage, '%'))));
    Rows0.push(MonoRow('Active FPS', Esc(Num1(Result.ActiveFps))));
    Rows0.push(MonoRow('Render time', Esc(Num1(Result.AverageFrameRenderTime, ' ms'))));
    Rows0.push(
      MonoRow('Encoding lag', Esc(Frames(Result.OutputSkippedFrames, Result.OutputTotalFrames)))
    );
    Rows0.push(
      MonoRow('Rendering lag', Esc(Frames(Result.RenderSkippedFrames, Result.RenderTotalFrames)))
    );
  }
  const Deltas = Result && (Result.DropDeltas as DropDeltas | undefined);
  if (Reachable && Deltas) {
    const Show = (Delta: DropDelta | null): string =>
      Delta
        ? `${FormatPercent(Delta.Percent)} (${Delta.Skipped} / ${Delta.Total} over ${Math.round(Delta.WindowMs / 1000)} s)`
        : '-';
    Rows0.push(
      MonoRow(
        'Drop window',
        Esc(
          `network ${Show(Deltas.Network)} · encoding ${Show(Deltas.Encoding)} · rendering ${Show(Deltas.Rendering)}`
        )
      )
    );
  }

  const Head = Rows(Rows0);
  if (!Reachable) {
    return (
      Head +
      '<div class="mt-2">' +
      Note('Failed to reach OBS. Enable the server under Tools → WebSocket Server Settings.') +
      '</div>'
    );
  }
  return Head;
}

export const Name = 'OBS Studio';
export const Description =
  'Connects to OBS Studio over obs-websocket 5 (default port 4455) and reads the OBS and plugin versions, stream and recording state, program scene and performance stats. Optionally flags a stream or recording that is not running and dropped frames since the previous check. Read-only: it only sends Get requests.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ParseHealthOptions,
  BuildUrl,
  BuildAuthString,
  ParseBatchResults,
  CountersOf,
  AdvanceDropBaseline,
  BaselineKey,
  EvaluateHealth,
  QueryObs,
  SetWebSocketImpl,
  ResetBaselines,
  SetClock,
  Baselines,
  MIN_DROP_WINDOW_MS,
  MIN_DROP_FRAMES,
};
export { ID, Settings, Run, Debug, GetRunCacheKeyExtra };
