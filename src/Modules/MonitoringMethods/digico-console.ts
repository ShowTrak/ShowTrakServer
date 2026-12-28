// DiGiCo SD / Quantum mixing console health over the console's OSC remote
// interface (the "DiGiCo Pad" external-control device the iPad app uses).
//
// Protocol (Bitfocus Companion's companion-module-digico-osc, whose command table
// was captured from consoles running the iPad v2 command files; DiGiCo has not
// published the iPad protocol itself):
//   - OSC over UDP. A query is the parameter address with "/?" appended and no
//     arguments, e.g. `/Console/Name/?`. The console answers with the parameter
//     address and its value, e.g. `/Console/Name ,s "SD12"`.
//   - The console sends every reply to the IP address and "Send" port set on the
//     DiGiCo Pad device in System > External Control, NOT to the port a query
//     came from. So this method listens on that fixed port; the operator must
//     add a DiGiCo Pad device pointing at ShowTrak and load the iPad command
//     file ("Commands Allowed"), or the console stays silent.
//   - Read here, all documented as readable (R) in that table:
//       /Console/Name                    string  console name
//       /Console/Session/Filename        string  loaded session file
//       /Console/Input_Channels          int     number of input channels
//       /Snapshots/Current_Snapshot      int     index of the current snapshot
//                                                (-1 when none)
//       /Input_Channels/N/mute           0 | 1   (sent as a float) 1 = muted
//       /Input_Channels/N/Channel_Input/name  string
//
// Design (mirrors x32-console.ts):
//   - UDP is lossy, so every unanswered query is re-sent on a short interval
//     until answered or the whole-probe budget (the configured Timeout) passes.
//     Reads are idempotent, so a duplicate is harmless.
//   - Replies are matched by OSC address, never by arrival order, and only from
//     the console's own IP.
//   - One process-wide UDP socket per listen port is shared by every DiGiCo
//     check (two consoles can feed the same port). Queries go out from that same
//     socket. Only Run() keeps it alive: a sweep closes a port nobody has probed
//     within MONITORING_INTEREST_TTL_MS.
//   - Run() never sets anything: it only sends "/?" queries. The operator
//     actions below are the only messages that change the console, and each is
//     sent ONCE (never re-sent like a query), after a query round has proved
//     the console is answering.
//
// Actions (same command table, both marked writable there):
//   /Snapshots/Recall_Snapshot/<index>   no arguments   recall that snapshot
//   /Input_Channels/N/mute               float 1 | 0    mute / unmute input N
// The snapshot index is the same list index /Snapshots/Current_Snapshot
// reports, not the number shown on the surface.
//
// Inferred, not documented: the "/?" query form and the reply shape come from
// Companion's module rather than from DiGiCo. Current_Snapshot is the snapshot's
// list index, not the number shown on the surface, so it is reported but not
// asserted on.
import { EncodeOscMessage } from './_osc-shared';
import { ErrorMessage } from './_tcp-session';
import { Card, FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type {
  MonitoringActionDef,
  MonitoringActionResult,
  MonitoringResult,
  MonitoringSettingField,
  MonitoringTargetLike,
} from './types';
import {
  DEFAULT_CONSOLE_PORT,
  DEFAULT_LISTEN_PORT,
  DEFAULT_TIMEOUT_MS,
  DigicoReceiver,
  MutePath,
  ParseConfig,
  ParseMute,
  QueryDigico,
  QueryPacket,
  SendDigico,
  type DigicoChannelState,
  type DigicoConfig,
  type DigicoProbeOutcome,
  type DigicoSnapshot,
} from './_digico-console-probe';
import { ParseNumberList, ParseWhole } from './_whole-number-params';

const ID = 'digico-console';

const MAX_CHANNELS = 64;
// Pause before re-reading a mute that came back unchanged after an action.
const READBACK_RETRY_MS = 300;
// How long a fired snapshot may take to show as the current one.
const SNAPSHOT_CONFIRM_MS = 2000;

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'Console receive port',
    Type: 'number',
    Default: DEFAULT_CONSOLE_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'The Rcv port of the DiGiCo Pad device in External Control. ShowTrak sends its queries here.',
  },
  {
    Key: 'ListenPort',
    Label: 'Listen port',
    Type: 'number',
    Default: DEFAULT_LISTEN_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'The Send port of the same DiGiCo Pad device. The console sends its replies to this port on this computer, so it must not be used by another program here.',
  },
  {
    Key: 'CheckSession',
    Label: 'Check session',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded when a different session file is loaded.',
  },
  {
    Key: 'ExpectedSession',
    Label: 'Expected session',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'CheckSession', Equals: true },
    Note: 'The session file name. Not case-sensitive, and the file extension may be left off.',
  },
  {
    Key: 'CheckChannelMutes',
    Label: 'Check channel mutes',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded while any listed input channel is muted.',
  },
  {
    Key: 'MonitoredChannels',
    Label: 'Input channels',
    Type: 'list',
    ItemType: 'number',
    Default: [],
    VisibleWhen: { Key: 'CheckChannelMutes', Equals: true },
    Note: 'Input channel numbers as shown on the console. Control group mutes are not reflected.',
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 500,
    Max: 30000,
    Advanced: true,
    Note: 'Budget for the whole probe, every query included.',
  },
];

// --- Options ---------------------------------------------------------------------

interface HealthOptions {
  CheckSession: boolean;
  ExpectedSession: string;
  CheckChannelMutes: boolean;
  Channels: number[];
}

function ParseChannelList(Value: unknown): number[] {
  return ParseNumberList(Value, MAX_CHANNELS);
}

function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  return {
    CheckSession: Cfg.CheckSession === true,
    ExpectedSession: String(Cfg.ExpectedSession == null ? '' : Cfg.ExpectedSession).trim(),
    CheckChannelMutes: Cfg.CheckChannelMutes === true,
    Channels: ParseChannelList(Cfg.MonitoredChannels),
  };
}

// --- Evaluation -----------------------------------------------------------------

// Session names compared without regard to case or file extension.
function NormalizeSession(Value: unknown): string {
  return String(Value == null ? '' : Value)
    .trim()
    .toLowerCase()
    .replace(/\.[a-z0-9]{1,6}$/, '');
}

function ChannelLabel(State: DigicoChannelState): string {
  return State.Name ? `Ch ${State.Channel} (${State.Name})` : `Ch ${State.Channel}`;
}

// The reasons a reachable console is unhealthy, per the enabled toggles. Pure;
// exported via _internal for unit tests.
function EvaluateHealth(Snapshot: DigicoSnapshot, Options: HealthOptions): string[] {
  const Reasons: string[] = [];

  if (Options.CheckSession && Options.ExpectedSession) {
    if (Snapshot.Session == null) Reasons.push('Session not reported');
    else if (NormalizeSession(Snapshot.Session) !== NormalizeSession(Options.ExpectedSession)) {
      Reasons.push(`Session "${Snapshot.Session}" (expected "${Options.ExpectedSession}")`);
    }
  }

  if (Options.CheckChannelMutes) {
    for (const Channel of Options.Channels) {
      const State = Snapshot.Channels.find((C) => C.Channel === Channel) || {
        Channel,
        Supported: true,
        Name: null,
        Muted: null,
      };
      if (!State.Supported) Reasons.push(`Ch ${Channel}: not on this console`);
      else if (State.Muted === true) Reasons.push(`${ChannelLabel(State)}: muted`);
      else if (State.Muted == null)
        Reasons.push(`${ChannelLabel(State)}: failed to read mute state`);
    }
  }
  return Reasons;
}

// Shared by Run and RunAction: the reason a config cannot be used, or null.
function ValidateConfig(Config: DigicoConfig): string | null {
  if (!Config.Address) return 'No address configured';
  for (const P of [Config.Port, Config.ListenPort]) {
    if (P < 1 || P > 65535) return `Invalid port: ${P}`;
  }
  return null;
}

// --- Actions -------------------------------------------------------------------------
//
// Params carry no Default, Min or Max on purpose: the shared normaliser would
// otherwise turn a missing or out-of-range number into a real snapshot or
// channel instead of letting RunAction refuse it.

const CHANNEL_PARAM: MonitoringSettingField = {
  Key: 'Channel',
  Label: 'Input channel',
  Type: 'number',
  Required: true,
  Note: 'The input channel number as shown on the console.',
};

const Actions: MonitoringActionDef[] = [
  {
    ID: 'snapshot.fire',
    Label: 'Fire Snapshot',
    Icon: 'collection-play',
    Group: 'Snapshots',
    Destructive: true,
    Params: [
      {
        Key: 'Snapshot',
        Label: 'Snapshot index',
        Type: 'number',
        Required: true,
        Note: 'The snapshot’s position in the console’s list, the same number this check shows as Current snapshot. It is not the number shown on the surface.',
      },
    ],
    Note: 'Recalls the snapshot at that position in the list. Sent once, then the current snapshot is read back.',
  },
  {
    ID: 'mute.on',
    Label: 'Mute Input',
    Icon: 'mic-mute',
    Group: 'Mute',
    Destructive: true,
    Params: [CHANNEL_PARAM],
    Note: 'Mutes one input channel, then reads the mute back to confirm it.',
  },
  {
    ID: 'mute.off',
    Label: 'Unmute Input',
    Icon: 'mic',
    Group: 'Mute',
    Params: [CHANNEL_PARAM],
    Note: 'Unmutes one input channel. Control group mutes still apply.',
  },
];

function SnapshotRecallPacket(Index: number): Buffer {
  return EncodeOscMessage(`/Snapshots/Recall_Snapshot/${Index}`);
}

// The table types mute as a float, so it is always sent as one (1.0 / 0.0).
function MuteSetPacket(Channel: number, Mute: boolean): Buffer {
  return EncodeOscMessage(MutePath(Channel), [{ Float: Mute ? 1 : 0 }]);
}

async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown>
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  const ConfigError = ValidateConfig(Config);
  if (ConfigError) return { Success: false, Error: ConfigError };

  if (ActionID === 'snapshot.fire') {
    const Index = ParseWhole(Params && Params.Snapshot, 0, 9999);
    if (Index == null) return { Success: false, Error: 'Snapshot index must be 0 to 9999' };
    // A UDP send cannot fail on its own, so prove the console is answering
    // first; otherwise the press would report success to a silent desk.
    const Pre = await QueryDigico(Config, { Channels: [] });
    if (!Pre.Reachable) return { Success: false, Error: `${Pre.Error} Nothing was sent.` };
    const SendError = await SendDigico(Config, SnapshotRecallPacket(Index));
    if (SendError) return { Success: false, Error: SendError };
    // The console never confirms a recall, so watch its current snapshot.
    const Before = Pre.Snapshot.CurrentSnapshot;
    const Until = Date.now() + SNAPSHOT_CONFIRM_MS;
    let Now: number | null = null;
    for (;;) {
      const Post = await QueryDigico(Config, { Channels: [] });
      if (Post.Reachable && Post.Snapshot.CurrentSnapshot != null) {
        Now = Post.Snapshot.CurrentSnapshot;
      }
      if (Now === Index || (Now != null && Now !== Before) || Date.now() >= Until) break;
      await new Promise((Res) => setTimeout(Res, READBACK_RETRY_MS));
    }
    if (Now === Index) {
      return {
        Success: true,
        Detail:
          Now === Before
            ? `Snapshot ${Index} sent. It was already the current snapshot`
            : `Snapshot ${Index} fired`,
      };
    }
    if (Now == null) {
      return { Success: true, Detail: `Snapshot ${Index} sent, not confirmed by the console` };
    }
    const Reported = Now < 0 ? 'no snapshot' : `snapshot ${Now}`;
    if (Now !== Before) {
      return { Success: true, Detail: `Snapshot ${Index} sent. The console reports ${Reported}` };
    }
    return {
      Success: false,
      Error: `Snapshot ${Index} was sent, but the console still reports ${Reported}`,
    };
  }

  if (ActionID === 'mute.on' || ActionID === 'mute.off') {
    const Channel = ParseWhole(Params && Params.Channel, 1, 999);
    if (Channel == null) return { Success: false, Error: 'Input channel must be a whole number' };
    const Mute = ActionID === 'mute.on';
    const Pre = await QueryDigico(Config, { Channels: [Channel] });
    if (!Pre.Reachable) return { Success: false, Error: `${Pre.Error} Nothing was sent.` };
    const Before = Pre.Snapshot.Channels[0];
    if (Before && !Before.Supported) {
      return {
        Success: false,
        Error: `Ch ${Channel} is not on this console (it has ${Pre.Snapshot.InputCount} inputs)`,
      };
    }
    const SendError = await SendDigico(Config, MuteSetPacket(Channel, Mute));
    if (SendError) return { Success: false, Error: SendError };
    // Read the mute back. Only a definite opposite answer is a failure; a lost
    // read-back still reports what was sent. A reply to one of the first
    // round's re-sent queries can still be in flight carrying the OLD state,
    // so a mismatch is read once more after a pause before it counts.
    const ReadBack = async (): Promise<DigicoChannelState | undefined> => {
      const Post = await QueryDigico(Config, { Channels: [Channel] });
      return Post.Reachable ? Post.Snapshot.Channels[0] : undefined;
    };
    let After = await ReadBack();
    if (After && After.Muted != null && After.Muted !== Mute) {
      await new Promise((Res) => setTimeout(Res, READBACK_RETRY_MS));
      After = await ReadBack();
    }
    const Label = ChannelLabel(
      After || Before || { Channel, Supported: true, Name: null, Muted: null }
    );
    if (After && After.Muted != null && After.Muted !== Mute) {
      return {
        Success: false,
        Error: `The console still reports ${Label} as ${After.Muted ? 'muted' : 'unmuted'}. Check that the iPad command file under Commands Allowed permits mute changes.`,
      };
    }
    if (!After || After.Muted == null) {
      return {
        Success: true,
        Detail: `${Mute ? 'Mute' : 'Unmute'} sent to ${Label}, not confirmed by the console`,
      };
    }
    return { Success: true, Detail: `${Label} ${Mute ? 'muted' : 'unmuted'}` };
  }

  return { Success: false, Error: `Unknown DiGiCo action "${ActionID}"` };
}

// Bind the snapshot or channel into a favourite's label.
function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  if (ActionID === 'snapshot.fire') {
    const Index = ParseWhole(Params && Params.Snapshot, 0, 9999);
    return Index == null ? null : `Fire Snapshot (index ${Index})`;
  }
  if (ActionID === 'mute.on' || ActionID === 'mute.off') {
    const Channel = ParseWhole(Params && Params.Channel, 1, 999);
    if (Channel == null) return null;
    return `${ActionID === 'mute.on' ? 'Mute' : 'Unmute'} Ch ${Channel}`;
  }
  return null;
}

// --- Run / Debug --------------------------------------------------------------------

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const ConfigError = ValidateConfig(Config);
  if (ConfigError) return { Success: false, Error: ConfigError };
  const Options = ParseHealthOptions(Target);

  let Outcome: DigicoProbeOutcome;
  try {
    Outcome = await QueryDigico(Config, {
      Channels: Options.CheckChannelMutes ? Options.Channels : [],
    });
  } catch (Err) {
    return { Success: false, Error: ErrorMessage(Err) };
  }
  if (!Outcome.Reachable) return { Success: false, Error: Outcome.Error };

  const Snap = Outcome.Snapshot;
  const Reasons = EvaluateHealth(Snap, Options);
  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs: Snap.LatencyMs,
    ConsoleName: Snap.ConsoleName,
    Session: Snap.Session,
    InputCount: Snap.InputCount,
    CurrentSnapshot: Snap.CurrentSnapshot,
    Channels: Snap.Channels,
  };
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Options = ParseHealthOptions(Target);
  const Reachable = !!(Result && Result.Success === true);
  const Snapshot =
    Result && typeof Result.CurrentSnapshot === 'number' ? Result.CurrentSnapshot : null;

  const Head = Rows([
    TextRow(
      'Host',
      `${Config.Address || '-'}:${Config.Port} (replies to port ${Config.ListenPort})`
    ),
    Reachable && Result.ConsoleName ? TextRow('Console', String(Result.ConsoleName)) : null,
    Row('Status', HealthPill(Result)),
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach the console'),
    Reachable && Result.Session != null
      ? TextRow(
          'Session',
          String(Result.Session) +
            (Options.CheckSession && Options.ExpectedSession
              ? ` (expected ${Options.ExpectedSession})`
              : '')
        )
      : null,
    Reachable && Snapshot != null
      ? TextRow('Current snapshot', Snapshot < 0 ? 'None' : `Index ${Snapshot}`)
      : null,
    Reachable && typeof Result.InputCount === 'number'
      ? TextRow('Input channels', String(Result.InputCount))
      : null,
  ]);
  if (!Reachable) {
    return (
      Head +
      '<div class="mt-2">' +
      Note(
        `The console only replies to a DiGiCo Pad device configured in External Control, sending to this computer on port ${Config.ListenPort}.`
      ) +
      '</div>'
    );
  }

  const Channels = Array.isArray(Result.Channels) ? (Result.Channels as DigicoChannelState[]) : [];
  if (!Options.CheckChannelMutes || !Channels.length) return Head;
  const Cards = Channels.map((C) =>
    Card({
      Title: ChannelLabel(C),
      Badge: !C.Supported
        ? Pill('warning', 'Not on this console')
        : C.Muted === false
          ? Pill('success', 'On')
          : C.Muted === true
            ? Pill('warning', 'Muted')
            : Pill('muted', 'No reply'),
    })
  ).join('');
  return Head + `<div class="d-grid gap-1 mt-2">${Cards}</div>`;
}

export const Name = 'DiGiCo SD / Quantum';
export const Description =
  'Queries a DiGiCo SD or Quantum console over its DiGiCo Pad OSC interface for the console name, loaded session and current snapshot. Optionally flags a different session or muted input channels. The check itself only sends queries; snapshot recall and input mute are separate operator actions.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ParseHealthOptions,
  ParseChannelList,
  ParseMute,
  NormalizeSession,
  QueryPacket,
  SnapshotRecallPacket,
  MuteSetPacket,
  ParseWhole,
  EvaluateHealth,
  QueryDigico,
  DigicoReceiver,
};
export { ID, Settings, Actions, Run, RunAction, DescribeAction, Debug };
export { NormalizeAddress } from './_osc-reply-port';
export {
  DEFAULT_CONSOLE_PORT,
  DEFAULT_LISTEN_PORT,
  QueryDigico,
  SendDigico,
  type DigicoChannelState,
  type DigicoConfig,
  type DigicoProbeOutcome,
  type DigicoProbeWants,
  type DigicoSnapshot,
} from './_digico-console-probe';
