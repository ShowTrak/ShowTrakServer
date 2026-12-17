// OptiTrack Motive (motion capture) check over NatNet, Motive's UDP streaming
// and remote-command protocol. Wire details live in _natnet-shared.ts.
//
// Protocol (OptiTrack NatNet SDK 4.5: PacketClient.cpp, PythonClient
// NatNetClient.py and NatNetTypes.h, plus the "NatNet: Remote Requests/Commands"
// page):
//   - Motive listens for commands on UDP 1510 (Settings → Streaming → Command
//     Port) and answers to the address and port the request came from.
//   - NAT_CONNECT -> NAT_SERVERINFO: host application name ("Motive"), its
//     version, its NatNet version and, from NatNet 3.0, the data port and
//     whether it streams multicast (and to which group).
//   - NAT_REQUEST "<command>" -> NAT_RESPONSE: CurrentMode (int, 0 = Live,
//     1 = Edit), FrameRate (float), CurrentSessionPath (string),
//     UnitsToMillimeters (float). An unknown command gets
//     NAT_UNRECOGNIZED_REQUEST. Responses do NOT name the command they answer.
//   - NAT_REQUEST_MODELDEF -> NAT_MODELDEF: the asset list (rigid body names and
//     streaming IDs).
//   - Frames (NAT_FRAMEOFDATA): in multicast mode Motive sends them once to the
//     group (default 239.255.42.99:1511); in unicast mode it sends them to the
//     socket that sent NAT_CONNECT; both official samples handle frames on the
//     command socket for that reason, and send NAT_KEEPALIVE in unicast mode.
//
// Design:
//   - One ephemeral UDP socket per probe, deliberately NOT connect()ed: unicast
//     frames may come from Motive's data socket rather than port 1510, and a
//     connected socket would have the kernel drop them.
//   - Commands run strictly one at a time. Responses carry no request id and
//     two of them are bare 4-byte numbers, so pipelining could mis-assign an
//     answer. Each request is re-sent a few times inside the whole-probe
//     deadline (UDP loss), and every answer is sanity-checked against its
//     command (a mode is a small int, a rate is a real float) so a late
//     duplicate of the previous answer is not taken for the next one.
//   - Rigid body tracking is sampled per probe, not by a process-wide listener:
//     frames arrive at 100+ Hz, so a few hundred ms is plenty; unicast frames
//     only ever reach the socket that sent NAT_CONNECT anyway; and a
//     permanently joined multicast group would mean decoding a high-rate,
//     potentially large stream around the clock for a check that runs every
//     few seconds. A body counts as tracked if ANY sampled frame has it tracked,
//     so a momentary occlusion does not flap the check.
//   - Read-only: nothing that changes Motive's state is ever sent. NAT_CONNECT
//     asks for bitstream 0.0.0.0 ("your current version"), so the stream other
//     clients receive is untouched. In unicast mode the probe ends with
//     NAT_DISCONNECT so Motive stops sending frames to a closed port.
import { DEFAULT_COMMAND_PORT } from './_natnet-shared';
import { QUERIES, QueryMotive } from './_motive-natnet-session';
import {
  ResolveRigidBodies,
  type FrameBodyStats,
  type MotiveConfig,
  type MotiveProbeOutcome,
  type MotiveProbeWants,
  type MotiveSnapshot,
  type RigidBodyState,
  type RigidBodyStatus,
} from './_motive-snapshot';
import {
  SetFrameListenerFactory,
  type FrameListener,
  type FrameListenerFactory,
} from './_motive-frame-listener';
import { Card, Esc, FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';

const ID = 'motive';

const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_EXPECTED_FRAME_RATE = 120;
const FRAME_RATE_TOLERANCE = 0.5;
const MAX_RIGID_BODY_ENTRIES = 64;

// The probe, its multicast frame listener and its result types live in
// ./_motive-natnet-session, ./_motive-frame-listener and ./_motive-snapshot;
// re-exported so importers of this module keep working.
export { QueryMotive };
export type {
  MotiveConfig,
  FrameListener,
  FrameListenerFactory,
  FrameBodyStats,
  MotiveSnapshot,
  MotiveProbeOutcome,
  MotiveProbeWants,
  RigidBodyState,
  RigidBodyStatus,
};

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'Command port',
    Type: 'number',
    Default: DEFAULT_COMMAND_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'Motive’s NatNet command port (Settings → Streaming → Command Port, an advanced setting). Default 1510.',
  },
  {
    Key: 'CheckLiveMode',
    Label: 'Check Live mode',
    Type: 'boolean',
    Default: true,
    Note: 'Report Degraded while Motive is in Edit mode. In Edit mode Motive plays back or edits a Take, so nothing live from the cameras is streamed.',
  },
  {
    Key: 'CheckFrameRate',
    Label: 'Check frame rate',
    Type: 'boolean',
    Default: false,
    Note: 'Report Degraded when Motive’s tracking frame rate differs from the expected rate.',
  },
  {
    Key: 'ExpectedFrameRate',
    Label: 'Expected frame rate (Hz)',
    Type: 'number',
    Default: DEFAULT_EXPECTED_FRAME_RATE,
    Min: 1,
    Max: 10000,
    VisibleWhen: { Key: 'CheckFrameRate', Equals: true },
    Note: 'The camera system frame rate set in Motive. A difference of up to 0.5 Hz is accepted.',
  },
  {
    Key: 'CheckRigidBodies',
    Label: 'Check rigid body tracking',
    Type: 'boolean',
    Default: false,
    Note: 'Report Degraded when a listed rigid body is not being tracked. Samples the live frame stream for up to half a second.',
  },
  {
    Key: 'TrackedRigidBodies',
    Label: 'Rigid bodies',
    Type: 'list',
    ItemType: 'string',
    Default: [],
    VisibleWhen: { Key: 'CheckRigidBodies', Equals: true },
    Note: 'Rigid body names as shown in Motive’s Assets pane, or their Streaming IDs. Needs Rigid Bodies turned on under Settings → Streaming. Skeleton bones are not covered.',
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

function ParseConfig(Target: MonitoringTargetLike): MotiveConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number(Cfg.Port);
  const Timeout = Number(Cfg.Timeout);
  return {
    Address: String((Target && Target.Address) || '').trim(),
    Port: Number.isFinite(Port) && Port > 0 ? Math.floor(Port) : DEFAULT_COMMAND_PORT,
    TimeoutMs: Number.isFinite(Timeout) && Timeout > 0 ? Math.floor(Timeout) : DEFAULT_TIMEOUT_MS,
  };
}

interface HealthOptions {
  CheckLiveMode: boolean;
  CheckFrameRate: boolean;
  ExpectedFrameRate: number;
  CheckRigidBodies: boolean;
  RigidBodies: string[];
}

// Trimmed, non-empty, de-duplicated (case-insensitively, as names are matched).
function ParseRigidBodyList(Value: unknown): string[] {
  const Raw = Array.isArray(Value) ? Value : Value == null || Value === '' ? [] : [Value];
  const Out: string[] = [];
  const Seen = new Set<string>();
  for (const Item of Raw) {
    const S = String(Item == null ? '' : Item).trim();
    if (!S || Seen.has(S.toLowerCase())) continue;
    Seen.add(S.toLowerCase());
    Out.push(S);
    if (Out.length >= MAX_RIGID_BODY_ENTRIES) break;
  }
  return Out;
}

function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  const Expected = Number(Cfg.ExpectedFrameRate);
  return {
    // Defaults ON: absent means the check predates the toggle or was never edited.
    CheckLiveMode: Cfg.CheckLiveMode === undefined ? true : !!Cfg.CheckLiveMode,
    CheckFrameRate: !!Cfg.CheckFrameRate,
    ExpectedFrameRate:
      Number.isFinite(Expected) && Expected > 0 ? Expected : DEFAULT_EXPECTED_FRAME_RATE,
    CheckRigidBodies: !!Cfg.CheckRigidBodies,
    RigidBodies: ParseRigidBodyList(Cfg.TrackedRigidBodies),
  };
}

// --- Evaluation -------------------------------------------------------------

function RigidBodyLabel(S: RigidBodyStatus): string {
  if (S.Name && S.Name.toLowerCase() === S.Entry.toLowerCase()) return S.Name;
  return S.Name ? `${S.Entry} (${S.Name})` : S.Entry;
}

function FormatNumber(N: number): string {
  return String(Math.round(N * 1000) / 1000);
}

// The reasons a reachable server is unhealthy, per the enabled toggles. Pure;
// exported via _internal for unit tests.
function EvaluateHealth(Snapshot: MotiveSnapshot, Options: HealthOptions): string[] {
  if (!Snapshot.IsNatNet) return ['Responded, but not with NatNet server info'];
  if (!Snapshot.IsMotive) {
    return [`NatNet server is "${Snapshot.AppName || '(unnamed)'}", not Motive`];
  }
  const Reasons: string[] = [];

  if (Options.CheckLiveMode) {
    if (Snapshot.Mode === 1) Reasons.push('Motive is in Edit mode');
    else if (Snapshot.Mode == null) Reasons.push('Failed to read Motive’s mode');
    else if (Snapshot.Mode !== 0) Reasons.push(`Motive reports an unknown mode (${Snapshot.Mode})`);
  }

  if (Options.CheckFrameRate) {
    if (Snapshot.FrameRate == null) {
      Reasons.push('Failed to read the frame rate');
    } else if (Math.abs(Snapshot.FrameRate - Options.ExpectedFrameRate) > FRAME_RATE_TOLERANCE) {
      Reasons.push(
        `Frame rate ${FormatNumber(Snapshot.FrameRate)} Hz (expected ${FormatNumber(Options.ExpectedFrameRate)})`
      );
    }
  }

  if (Options.CheckRigidBodies && Options.RigidBodies.length) {
    if (Snapshot.FrameError) {
      Reasons.push(`Rigid bodies: ${Snapshot.FrameError}`);
    } else {
      const Statuses = ResolveRigidBodies(Options.RigidBodies, Snapshot);
      if (Statuses.some((S) => S.State === 'no-list')) {
        Reasons.push('Failed to read Motive’s rigid body list');
      }
      for (const S of Statuses) {
        const Label = `Rigid body ${RigidBodyLabel(S)}`;
        if (S.State === 'not-tracked') Reasons.push(`${Label}: not tracked`);
        else if (S.State === 'not-streamed') Reasons.push(`${Label}: not streamed`);
        else if (S.State === 'not-found') Reasons.push(`${Label}: not found in Motive`);
        else if (S.State === 'unresolved') {
          Reasons.push(`${Label}: failed to resolve the name; use its Streaming ID`);
        } else if (S.State === 'no-frames') Reasons.push(`${Label}: no frame data received`);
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

  const Outcome = await QueryMotive(Config, {
    RigidBodies: Options.CheckRigidBodies ? Options.RigidBodies : [],
  });
  if (!Outcome.Reachable) return { Success: false, Error: Outcome.Error };

  const Snap = Outcome.Snapshot;
  const Reasons = EvaluateHealth(Snap, Options);
  const RigidBodies =
    Options.CheckRigidBodies && Options.RigidBodies.length && !Snap.FrameError && Snap.IsMotive
      ? ResolveRigidBodies(Options.RigidBodies, Snap)
      : [];
  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs: Snap.LatencyMs,
    IsNatNet: Snap.IsNatNet,
    IsMotive: Snap.IsMotive,
    AppName: Snap.AppName,
    AppVersion: Snap.AppVersion,
    NatNetVersion: Snap.NatNetVersion,
    ServerIp: Snap.ServerIp,
    Streaming: Snap.Streaming,
    Mode: Snap.Mode,
    ModeName: Snap.Mode === 0 ? 'Live' : Snap.Mode === 1 ? 'Edit' : null,
    FrameRate: Snap.FrameRate,
    UnitsToMillimeters: Snap.UnitsToMillimeters,
    SessionPath: Snap.SessionPath,
    Unsupported: Snap.Unsupported,
    FramesSampled: Snap.FramesSampled,
    FrameError: Snap.FrameError,
    RigidBodies,
  };
}

const RIGID_BODY_BADGES: Record<RigidBodyState, [string, string]> = {
  tracked: ['success', 'Tracked'],
  'not-tracked': ['warning', 'Not tracked'],
  'not-streamed': ['warning', 'Not streamed'],
  'not-found': ['warning', 'Not found'],
  'no-list': ['muted', 'Name not resolved'],
  unresolved: ['muted', 'Name not resolved'],
  'no-frames': ['muted', 'No frames'],
};

function StreamingText(Value: unknown): string | null {
  if (!Value || typeof Value !== 'object') return null;
  const S = Value as { Multicast?: unknown; Group?: unknown; DataPort?: unknown };
  return S.Multicast
    ? `Multicast ${String(S.Group)}:${String(S.DataPort)}`
    : `Unicast, data port ${String(S.DataPort)}`;
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Options = ParseHealthOptions(Target);
  const Reachable = !!(Result && Result.Success === true);
  const App = [Result && Result.AppName, Result && Result.AppVersion]
    .filter((Part) => Part != null && String(Part).trim() !== '')
    .join(' ');
  const Mode = Result && Result.ModeName;
  const Rate = Result && typeof Result.FrameRate === 'number' ? Result.FrameRate : null;
  const Units =
    Result && typeof Result.UnitsToMillimeters === 'number' ? Result.UnitsToMillimeters : null;

  const Head = Rows([
    TextRow('Host', `${Config.Address || '-'}:${Config.Port}`),
    App ? TextRow('Application', App) : null,
    Reachable && Result.NatNetVersion ? TextRow('NatNet', Result.NatNetVersion) : null,
    Row('Status', HealthPill(Result)),
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach Motive'),
    Reachable && Mode
      ? Row('Mode', Mode === 'Live' ? Pill('success', 'Live') : Pill('warning', 'Edit'))
      : null,
    Reachable && Rate != null ? TextRow('Frame rate', `${FormatNumber(Rate)} Hz`) : null,
    Reachable && Units != null ? TextRow('Units', `1 unit = ${FormatNumber(Units)} mm`) : null,
    Reachable && Result.SessionPath ? TextRow('Session folder', Result.SessionPath) : null,
    Reachable && StreamingText(Result.Streaming)
      ? TextRow('Streaming', StreamingText(Result.Streaming))
      : null,
    Reachable && Array.isArray(Result.Unsupported) && Result.Unsupported.length
      ? TextRow('Not supported', (Result.Unsupported as unknown[]).map(String).join(', '))
      : null,
  ]);
  if (!Reachable) {
    return (
      Head +
      '<div class="mt-2">' +
      Note(
        'Failed to reach Motive’s NatNet server. In Motive, open Settings → Streaming, turn on NatNet streaming (Enable, or Broadcast Frame Data in older versions) and set Local Interface to a network ShowTrak can reach. Loopback only works when ShowTrak runs on the Motive PC.'
      ) +
      '</div>'
    );
  }

  if (!Options.CheckRigidBodies || !Options.RigidBodies.length) return Head;
  if (Result.FrameError) {
    return Head + `<div class="mt-2">${Note(`Rigid bodies: ${String(Result.FrameError)}`)}</div>`;
  }
  const Statuses = Array.isArray(Result.RigidBodies)
    ? (Result.RigidBodies as RigidBodyStatus[])
    : [];
  if (!Statuses.length) return Head;
  const Cards = Statuses.map((S) => {
    const [Kind, Text] = RIGID_BODY_BADGES[S.State] || ['muted', 'Unknown'];
    const Detail = [
      S.Id != null ? `ID ${S.Id}` : null,
      S.Frames ? `tracked in ${S.TrackedFrames}/${S.Frames} frames` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    return Card({
      Title: RigidBodyLabel(S),
      Badge: Pill(Kind, Text),
      BodyHtml: Detail ? `<div class="text-muted small">${Esc(Detail)}</div>` : '',
    });
  }).join('');
  const Sampled = Number(Result.FramesSampled) || 0;
  return (
    Head +
    `<div class="d-grid gap-1 mt-2">${Cards}</div>` +
    `<div class="mt-1">${Note(`${Sampled} frame${Sampled === 1 ? '' : 's'} sampled.`)}</div>`
  );
}

export const Name = 'OptiTrack Motive';
export const Description =
  'Queries OptiTrack Motive over NatNet (UDP 1510) for its version, Live/Edit mode and frame rate. Flags Edit mode by default, and optionally a different frame rate or listed rigid bodies that are not being tracked. Read-only: it never changes a setting in Motive.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ParseHealthOptions,
  ParseRigidBodyList,
  ResolveRigidBodies,
  EvaluateHealth,
  QueryMotive,
  QUERIES,
  SetFrameListenerFactory,
};
export { ID, Settings, Run, Debug };
