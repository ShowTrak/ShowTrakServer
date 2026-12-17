// 7thSense Delta Media Server check, over Delta's external control Telnet
// interface (TCP 23, "Multi Telnet", up to 5 simultaneous connections by
// default; set in DeltaGUI under Configure > Preferences > Communication >
// Ethernet Configuration, "TCP External Control").
//
// Protocol (7thSense "External Control of Delta Media Servers > Return Codes",
// identical in the Delta 2.6 User Guide appendix):
//   - On connect Delta speaks first:
//       ApplicationName Deltaserver.exe
//       Welcome to the 7thSense Delta Telnet interface, Help[CR] for commands
//       SERVER: <PC name>
//       READY
//     Lines end CR LF. Commands are terminated by CR.
//   - An unrecognised command answers `BAD`; a recognised one answers `OK`
//     (parameters are not validated).
//   - `STATUS` answers `KEY : value` lines, a blank line, then `OK`:
//       SERVER  : ServerNode1 (Leader)      <- (Master) / (Slave) before the rename
//       FILE   : stratosphere show1.xml
//       MODE   : Stopped                    <- Stopped / Preparing to Play / Playing
//       CURRENTFRAME: 2646
//       FRAMERATE: 30.0
//       LICENCE : Permanent                 <- or a date for a time-limited licence
//       MOVIEDRIVES: C E
//       OTHERDRIVE: C                       <- OTHERDRIVES in another example
//       GRAPHICS: 1920 X 1080 60 HZ         <- with a non-breaking space in the PDF
//       SMPTE : OFF
//       AUDIOLEVEL: 100
//       VIDEOLEVEL: 100
//     The documented examples disagree on the padding around the colon, on
//     OTHERDRIVE vs OTHERDRIVES, and on whether the blank line is present, so
//     the reply is framed on the `OK` / `BAD` line alone and every key is
//     normalised (upper case, whitespace collapsed).
//   - `EXTCTRLCOMMS enable=false` makes every command answer "External Control
//     Comms disabled" instead; that is reported as its own reason.
//
// Design:
//   - One short session per probe: wait for READY, send `STATUS\r`, read to the
//     OK / BAD line, close. Nothing else is ever sent. In particular no "quit":
//     the interface documents none, and QUIT_APP closes Delta itself, so the
//     socket is simply closed.
//   - Only 5 Telnet clients are allowed at once and show-control systems hold
//     some of them, so concurrent checks on one server share one session per
//     tick through a short snapshot cache (as hyperdeck does).
//   - Any telnet IAC negotiation is stripped and never answered. The docs never
//     mention negotiation; a plain TCP client is what they describe.
//   - A server that sends no banner gets `STATUS` anyway after a short grace,
//     so a build that skips the banner is still read; the STATUS keys then
//     fingerprint it.
//   - Bytes are framed as latin1 (one char per byte, so IAC stripping and line
//     splitting never break a multi-byte character), then each complete line
//     is decoded as UTF-8 when valid and as latin1 otherwise (Delta is a
//     Windows application and may send ANSI show names).
//   - Timeline events can push arbitrary strings to Telnet clients. Lines that
//     are not `KEY : value` are ignored, so such a string cannot break a probe.
//
// Assertions (all opt-in): playing, frame advancing, expected show, expected
// role, licence, and GPU temperature. GPU temperature comes from DeltaMonitor's
// HTTP API (GET /api/deltamonitor/server/gputemp), fetched in parallel within
// the same Timeout; DeltaMonitor does not run on R-Series / P-Series servers,
// so its absence is a Degraded reason, never Offline.
import { Manager as CacheManager } from '../CacheManager';
import {
  IsRefusal,
  ResolveSnapshotTtlMs,
  ResolveTimeoutMs,
  TimeoutSetting,
} from './_blackmagic-shared';
import { Card, Esc, FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import {
  Clock,
  DecodeLine,
  LineReader,
  NormaliseKey,
  NormaliseMode,
  NormaliseRole,
  ParseServerValue,
  ParseStatus,
  ParseStatusFields,
  QueryDelta,
  SetClock,
  TelnetFilter,
  type DeltaSnapshot,
} from './_7thsense-delta-status';
import {
  FetchGpuTemps,
  GPU_MISSING,
  ParseGpuTemps,
  type GpuReading,
  type GpuSnapshot,
} from './_7thsense-delta-gpu';
import {
  AdvanceFrame,
  AssessLicence,
  DEFAULT_LICENCE_WARN_DAYS,
  DEFAULT_MAX_GPU_TEMP_C,
  EvaluateHealth,
  MIN_ADVANCE_WINDOW_MS,
  NormaliseShowName,
  ParseHealthOptions,
  ParseLicenceDate,
  ShowMatches,
  type AdvanceVerdict,
  type FrameSample,
} from './_7thsense-delta-health';

const ID = '7thsense-delta';
const DEFAULT_PORT = 23;
const DEFAULT_HTTP_PORT = 80;
// Bounded so a server probing many short-lived checks cannot grow it forever.
const MAX_REMEMBERED_CHECKS = 256;

const CLOSED_EARLY_REASON =
  'Delta accepted the connection but closed it at once; all Telnet connections may be in use';

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'Port',
    Type: 'number',
    Default: DEFAULT_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'TCP External Control port, set in DeltaGUI under Configure > Preferences > Communication. Delta allows 5 Telnet connections at once by default.',
  },
  {
    Key: 'CheckPlaying',
    Label: 'Check playing',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded unless the mode is Playing. Preparing to Play counts as not playing, so a server stuck cueing is flagged; a normal cue lasts only a moment.',
  },
  {
    Key: 'CheckAdvancing',
    Label: 'Check frame advancing',
    Type: 'boolean',
    Default: false,
    Note: 'While playing, Degraded when the current frame has not changed since the previous check. A timeline held on a frame on purpose (a hold or pause marker) also trips it.',
  },
  {
    Key: 'CheckShow',
    Label: 'Check show',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded unless the expected show file is loaded.',
  },
  {
    Key: 'ExpectedShow',
    Label: 'Expected show',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'CheckShow', Equals: true },
    Note: 'Show file name as Delta reports it, e.g. Main Show.xml. Case and the .xml extension are ignored.',
  },
  {
    Key: 'CheckRole',
    Label: 'Check role',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded unless the server has the expected role in its group, e.g. a leader that has become a follower.',
  },
  {
    Key: 'ExpectedRole',
    Label: 'Expected role',
    Type: 'select',
    Default: 'leader',
    Options: [
      { value: 'leader', label: 'Leader' },
      { value: 'follower', label: 'Follower' },
    ],
    VisibleWhen: { Key: 'CheckRole', Equals: true },
    Note: 'Older Delta versions report Master and Slave; they are read as Leader and Follower.',
  },
  {
    Key: 'CheckLicence',
    Label: 'Check licence',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded when the licence is a date that has passed or falls within the warning period, or is neither Permanent nor a date.',
  },
  {
    Key: 'LicenceWarnDays',
    Label: 'Licence warning (days)',
    Type: 'number',
    Default: DEFAULT_LICENCE_WARN_DAYS,
    Min: 0,
    Max: 365,
    VisibleWhen: { Key: 'CheckLicence', Equals: true },
    Note: 'Days before a time-limited licence date to start warning. 0 warns on the day itself.',
  },
  {
    Key: 'CheckGpuTemp',
    Label: 'Check GPU temperature',
    Type: 'boolean',
    Default: false,
    Note: "Reads GPU temperatures from DeltaMonitor's web API. Not available on R-Series and P-Series servers, which do not run DeltaMonitor.",
  },
  {
    Key: 'MaxGpuTempC',
    Label: 'Maximum GPU temperature (°C)',
    Type: 'number',
    Default: DEFAULT_MAX_GPU_TEMP_C,
    Min: 30,
    Max: 120,
    VisibleWhen: { Key: 'CheckGpuTemp', Equals: true },
  },
  {
    Key: 'HttpPort',
    Label: 'DeltaMonitor HTTP port',
    Type: 'number',
    Default: DEFAULT_HTTP_PORT,
    Min: 1,
    Max: 65535,
    Advanced: true,
    VisibleWhen: { Key: 'CheckGpuTemp', Equals: true },
    Note: "7thSense documents the API at http://<server>/api/deltamonitor/. The ports list gives DeltaMonitor's own port as 7790; try it if port 80 does not answer.",
  },
  TimeoutSetting(),
];

// --- Caches -------------------------------------------------------------------
//
// Delta allows 5 Telnet clients at once and show control holds some of them,
// so every check on one server shares one session per tick.

const SNAPSHOT_CACHE = CacheManager.GetBucket('MonitoringMethods:7thSenseDelta', {
  defaultTtlMs: 1000,
  maxEntries: 500,
});
const GPU_CACHE = CacheManager.GetBucket('MonitoringMethods:7thSenseDeltaGpu', {
  defaultTtlMs: 1000,
  maxEntries: 500,
});

// --- Settings ---------------------------------------------------------------------

export interface DeltaConfig {
  Address: string;
  Port: number;
  HttpPort: number;
  TimeoutMs: number;
}

function PortOr(Value: unknown, Fallback: number): number {
  const N = Number(Value);
  return Number.isFinite(N) && N > 0 ? N | 0 : Fallback;
}

function ParseConfig(Target: MonitoringTargetLike): DeltaConfig {
  const Cfg = (Target && Target.Settings) || {};
  return {
    Address: Target && Target.Address ? String(Target.Address).trim() : '',
    Port: PortOr(Cfg.Port, DEFAULT_PORT),
    HttpPort: PortOr(Cfg.HttpPort, DEFAULT_HTTP_PORT),
    TimeoutMs: ResolveTimeoutMs(Cfg.Timeout),
  };
}

// --- Frame advance (per check) --------------------------------------------------------
//
// Keyed per CHECK (the check instance passed to Run carries its CheckID), so
// two checks on the same server never compare against each other's sample. A
// probe with no check id (the editor's test run) falls back to address:port.

const Samples = new Map<string, FrameSample>();

function CheckIdOf(Target: MonitoringTargetLike): number | null {
  const Raw = Target ? (Target as { CheckID?: unknown }).CheckID : null;
  return typeof Raw === 'number' && Number.isInteger(Raw) && Raw > 0 ? Raw : null;
}

function SampleKey(Target: MonitoringTargetLike, Config: DeltaConfig): string {
  const CheckID = CheckIdOf(Target);
  return CheckID != null
    ? `check:${CheckID}`
    : `addr:${Config.Address.toLowerCase()}:${Config.Port}`;
}

function RememberSample(Key: string, Sample: FrameSample | null): void {
  Samples.delete(Key); // re-insert so the Map's order is least-recent first
  if (!Sample) return;
  Samples.set(Key, Sample);
  while (Samples.size > MAX_REMEMBERED_CHECKS) {
    const Oldest = Samples.keys().next();
    if (Oldest.done) break;
    Samples.delete(Oldest.value);
  }
}

// The registry caches a probe result by Address + Settings. Run's result also
// depends on this check's previous sample, so the check id joins the key and
// two identical checks each keep their own.
function GetRunCacheKeyExtra(Target: MonitoringTargetLike): unknown {
  return CheckIdOf(Target);
}

function ClearCaches(): void {
  SNAPSHOT_CACHE.Clear();
  GPU_CACHE.Clear();
}

function ResetState(): void {
  Samples.clear();
  ClearCaches();
}

// --- Run --------------------------------------------------------------------------------

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const Options = ParseHealthOptions(Target);
  const HttpPortValid = Config.HttpPort >= 1 && Config.HttpPort <= 65535;
  const Address = Config.Address.toLowerCase();

  const [Snap, Gpu] = await Promise.all([
    SNAPSHOT_CACHE.GetOrCreate(
      `${Address}|${Config.Port}|${Config.TimeoutMs}`,
      () => QueryDelta(Config.Address, Config.Port, Config.TimeoutMs),
      { ttlMs: ResolveSnapshotTtlMs(Config.TimeoutMs) }
    ) as Promise<DeltaSnapshot>,
    !Options.CheckGpuTemp
      ? Promise.resolve(null)
      : !HttpPortValid
        ? Promise.resolve<GpuSnapshot>({
            Ok: false,
            Gpus: [],
            Error: `GPU temperature not available (invalid HTTP port ${Config.HttpPort})`,
          })
        : (GPU_CACHE.GetOrCreate(
            `${Address}|${Config.HttpPort}|${Config.TimeoutMs}`,
            () => FetchGpuTemps(Config.Address, Config.HttpPort, Config.TimeoutMs),
            { ttlMs: ResolveSnapshotTtlMs(Config.TimeoutMs) }
          ) as Promise<GpuSnapshot>),
  ]);

  // Accepted and then closed without a byte: the server completed the TCP
  // handshake, so it is up. The usual cause is Delta's Telnet connection limit
  // (5 by default) being held by show control, which is a fault worth seeing
  // but not an outage: Offline would hide a healthy, playing server.
  if (Snap.ClosedEarly) {
    return {
      Success: true,
      Degraded: true,
      DegradedReason: CLOSED_EARLY_REASON,
      LatencyMs: null,
      ConnectionClosedEarly: true,
    };
  }
  if (!Snap.Reachable) {
    const Message = Snap.Error || 'No reply from the Delta server';
    return { Success: false, ...(IsRefusal(Message) ? { Degraded: true } : {}), Error: Message };
  }

  const Status = Snap.Status;
  let Advance: AdvanceVerdict = null;
  const Key = SampleKey(Target, Config);
  if (Options.CheckAdvancing && Snap.IsDelta && Status.Recognised) {
    const Step = AdvanceFrame(Samples.get(Key) || null, {
      ShowFile: Status.ShowFile,
      Frame: Status.CurrentFrame,
      Playing: Status.Mode === 'Playing',
      At: Snap.TakenAt,
    });
    RememberSample(Key, Step.Next);
    Advance = Step.Verdict;
  } else {
    Samples.delete(Key);
  }

  const Reasons = EvaluateHealth(Snap, Gpu, Advance, Options, Clock());

  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs: Snap.LatencyMs ?? null,
    IsDelta: Snap.IsDelta,
    StatusReply: Snap.StatusReply,
    Incomplete: Snap.Incomplete,
    ServerName: Status.ServerName,
    Role: Status.Role,
    ShowFile: Status.ShowFile,
    Mode: Status.Mode,
    CurrentFrame: Status.CurrentFrame,
    FrameRate: Status.FrameRate,
    Licence: Status.Licence,
    Graphics: Status.Graphics,
    Smpte: Status.Smpte,
    MovieDrives: Status.MovieDrives,
    OtherDrives: Status.OtherDrives,
    AudioLevel: Status.AudioLevel,
    VideoLevel: Status.VideoLevel,
    FrameAdvancing: Advance == null ? null : Advance === 'advancing',
    StatusFields: Status.Fields,
    StatusLines: Snap.StatusLines,
    BannerLines: Snap.BannerLines,
    Gpus: Gpu && Gpu.Ok ? Gpu.Gpus : null,
    GpuError: Gpu && !Gpu.Ok ? Gpu.Error : null,
  };
}

// --- Debug --------------------------------------------------------------------------------

function ModePill(Mode: unknown): string {
  const Text = typeof Mode === 'string' && Mode ? Mode : '';
  if (!Text) return Pill('muted', 'Unknown');
  if (Text === 'Playing') return Pill('success', Text);
  if (Text === 'Preparing to Play') return Pill('warning', Text);
  return Pill('muted', Text);
}

function Mono(Value: unknown): string {
  return `<span class="font-monospace">${Esc(String(Value))}</span>`;
}

function StringList(Value: unknown): string[] {
  return Array.isArray(Value) ? Value.map((Item) => String(Item)) : [];
}

function RawLines(Title: string, Lines: string[]): string {
  if (!Lines.length) return '';
  return (
    `<div class="text-muted small mt-2 mb-1">${Esc(Title)}</div>` +
    '<div class="font-monospace small text-muted text-break">' +
    Lines.map((Line) => Esc(Line)).join('<br>') +
    '</div>'
  );
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Options = ParseHealthOptions(Target);
  const Reachable = !!(Result && Result.Success === true);

  const Head = Rows([
    TextRow('Host', `${Config.Address || '-'}:${Config.Port}`),
    Row('Status', HealthPill(Result, 'Healthy', false)),
    Reachable && Result.DegradedReason ? TextRow('Reason', String(Result.DegradedReason)) : null,
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach the Delta server'),
  ]);

  if (!Reachable) {
    return (
      Head +
      '<div class="mt-2">' +
      Note(
        `Failed to reach Delta's external control port (TCP ${Config.Port}). Check the address, the TCP External Control port in DeltaGUI, and that fewer than 5 Telnet clients are connected.`
      ) +
      '</div>'
    );
  }
  if (Result.ConnectionClosedEarly === true) {
    return (
      Head +
      '<div class="mt-2">' +
      Note(
        'Delta allows 5 Telnet connections at once by default. Close a control client that holds one open and is not needed.'
      ) +
      '</div>'
    );
  }
  if (Result.IsDelta === false) {
    return (
      Head +
      RawLines(
        'First lines received',
        [...StringList(Result.BannerLines), ...StringList(Result.StatusLines)].slice(0, 8)
      )
    );
  }

  const Frame =
    Result.CurrentFrame != null
      ? String(Result.CurrentFrame) +
        (Result.FrameAdvancing === true
          ? ' (advancing)'
          : Result.FrameAdvancing === false
            ? ' (not advancing)'
            : '')
      : null;

  const Identity = Rows([
    Result.ServerName ? TextRow('Server', String(Result.ServerName)) : null,
    Result.Role ? TextRow('Role', String(Result.Role)) : null,
    TextRow('Show', Result.ShowFile ? String(Result.ShowFile) : 'None'),
    Row('Mode', ModePill(Result.Mode)),
    Frame != null ? Row('Frame', Mono(Frame)) : null,
    Result.FrameRate != null ? Row('Frame rate', Mono(`${Result.FrameRate} fps`)) : null,
    Result.Graphics ? Row('Graphics', Mono(Result.Graphics)) : null,
    Result.Licence ? TextRow('Licence', String(Result.Licence)) : null,
    Result.Smpte ? TextRow('SMPTE', String(Result.Smpte)) : null,
  ]);

  let GpuHtml = '';
  if (Options.CheckGpuTemp) {
    const Gpus: GpuReading[] = Array.isArray(Result.Gpus) ? (Result.Gpus as GpuReading[]) : [];
    if (Result.GpuError) {
      GpuHtml = '<div class="mt-2">' + Note(String(Result.GpuError)) + '</div>';
    } else if (Gpus.length) {
      GpuHtml =
        `<div class="text-muted small mt-2 mb-1">GPUs (${Gpus.length})</div>` +
        '<div class="d-grid gap-1">' +
        Gpus.map((Gpu) => {
          const Temp = Gpu.TemperatureC;
          const Over = Temp != null && Temp > Options.MaxGpuTempC;
          return Card({
            Title: `GPU ${Gpu.Id}`,
            Badge:
              Temp == null
                ? Pill('muted', 'No reading')
                : Pill(Over ? 'warning' : 'success', `${Temp} °C`),
          });
        }).join('') +
        '</div>';
    }
  }

  return (
    Head +
    `<div class="mt-2">${Identity}</div>` +
    GpuHtml +
    RawLines('STATUS reply', StringList(Result.StatusLines))
  );
}

export const Name = '7thSense Delta';
export const Description =
  "Connects to a 7thSense Delta Media Server's external control Telnet port (TCP 23) and reads STATUS in one short session, sending nothing else: server name, leader / follower role, show file, play mode, current frame, frame rate, graphics mode and licence. Optionally flags a server that is not playing, a frame that has stopped advancing, the wrong show or role, an expiring licence, and GPU temperatures over a limit (from DeltaMonitor).";
export const Group = 'Video';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  TelnetFilter,
  LineReader,
  DecodeLine,
  NormaliseKey,
  ParseStatusFields,
  ParseServerValue,
  NormaliseRole,
  NormaliseMode,
  ParseStatus,
  ParseGpuTemps,
  NormaliseShowName,
  ShowMatches,
  ParseLicenceDate,
  AssessLicence,
  AdvanceFrame,
  ParseConfig,
  ParseHealthOptions,
  EvaluateHealth,
  QueryDelta,
  FetchGpuTemps,
  SampleKey,
  ClearCaches,
  ResetState,
  SetClock,
  Samples,
  MIN_ADVANCE_WINDOW_MS,
  GPU_MISSING,
  CLOSED_EARLY_REASON,
};
export { ID, Settings, Run, Debug, GetRunCacheKeyExtra };
export {
  DecodeLine,
  LineReader,
  NormaliseKey,
  NormaliseMode,
  NormaliseRole,
  ParseServerValue,
  ParseStatus,
  ParseStatusFields,
  QueryDelta,
  TelnetFilter,
  type DeltaRole,
  type DeltaSnapshot,
  type DeltaStatus,
} from './_7thsense-delta-status';
export {
  FetchGpuTemps,
  ParseGpuTemps,
  type GpuReading,
  type GpuSnapshot,
} from './_7thsense-delta-gpu';
export {
  AdvanceFrame,
  AssessLicence,
  NormaliseShowName,
  ParseLicenceDate,
  ShowMatches,
  type AdvanceVerdict,
  type DeltaOptions,
  type FrameSample,
} from './_7thsense-delta-health';
