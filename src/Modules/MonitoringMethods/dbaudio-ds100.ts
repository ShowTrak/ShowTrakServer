// d&b audiotechnik DS100 / DS100M Signal Engine (the d&b Soundscape processor:
// En-Scene and En-Space) health over the device's OSC remote interface.
//
// Protocol (d&b "OSC Protocol document for DS100", DOC05325 v1.3.12):
//   - OSC 1.0 over UDP. The DS100 listens on port 50010 and sends its replies
//     to port 50011 (3 "Description"). The d&b Soundscape DAW plug-in
//     (dbaudio-soundscape/db-Soundscape-DAW-Plugins, Controller.cpp) confirms
//     the reading: it sends to 50010 and binds 50011 as "UDP port to which the
//     DS100 will send OSC replies". So this method listens on that fixed port.
//   - Every address starts `/dbaudio1`. An address sent with no arguments is a
//     READ; the device answers with the same address and the value (3.1).
//   - Read here (all marked readable in the document):
//       /settings/devicename            ,s   device name (4.1)
//       /fixed/firmwareversion          ,s   "DS100 V3.02.02" (4.2; added in
//                                            v1.3.12 of the document, so older
//                                            firmware may not answer it)
//       /error/gnrlerr                  ,i   0 = no error, 1 = general error (4.3)
//       /error/errortext                ,s   error string (4.3)
//       /status/statustext              ,s   status string (4.4)
//       /status/audionetworksamplestatus ,i  4 = 48 kHz, 6 = 96 kHz, 1 = not in
//                                            sync / unsupported rate (4.4)
//       /status/matrixinputcount        ,i   licensed inputs (4.4; DS100 V3.00.01+)
//       /status/matrixoutputcount       ,i   licensed outputs (4.4; DS100 V3.00.01+)
//       /scene/sceneindex               ,s   "major.minor" (4.14)
//       /scene/scenename                ,s   name of the loaded scene (4.14)
//       /matrixsettings/reverbroomid    ,i   En-Space room, 0 = off (4.9; only
//                                            with the En-Space option)
//       /matrixoutput/mute/N            ,i   0 = unmuted, 1 = muted (4.7)
//       /matrixoutput/channelname/N     ,s   output name (4.7)
//
// Design (mirrors digico-console.ts, which has the same fixed reply port):
//   - One process-wide UDP socket per reply port, shared by every DS100 check.
//     Queries go out from that same socket, so the replies come back to it
//     whichever way the device addresses them. Only Run() keeps it alive: a
//     sweep closes a port nobody has probed within MONITORING_INTEREST_TTL_MS.
//   - The socket binds the port exclusively. Another OSC controller on this
//     computer that already holds 50011 (the Soundscape plug-in, Companion's
//     d&b DSP module, a second ShowTrak) makes the check fail with a clear
//     reason instead of silently taking the replies from that controller.
//   - UDP is lossy, so every unanswered query is re-sent on a short interval
//     until it is answered or the whole-probe budget (the configured Timeout)
//     passes. Reads are idempotent, so a duplicate is harmless. Replies are
//     matched by address, only from the device's own IP.
//   - Firmware, matrix size, scene and En-Space room are "optional" reads: on
//     firmware or licences without them the device stays silent, so they are
//     never waited for unless a check asks to assert on them.
//
// Actions (4.14, all writes; scenes are created in d&b R1):
//   /scene/recall ,i major | ,ii major minor   recall that scene
//   /scene/next, /scene/previous               no arguments
// /device/clear (factory reset) is deliberately not offered.
//
// Inferred, not documented: the sceneindex reply is typed ,s "major.minor" but
// the document's example shows `777 95`, so a string with a dot or a blank, two
// ints, or one int are all accepted. Status text and error text contents are
// not enumerated anywhere, so they are reported verbatim and never matched.
import { ErrorMessage } from './_tcp-session';
import { Card, FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import {
  DEFAULT_DEVICE_PORT,
  DEFAULT_REPLY_PORT,
  DEFAULT_TIMEOUT_MS,
  Ds100Receiver,
  FormatScene,
  ParseConfig,
  ParseSceneReply,
  ParseSceneText,
  QueryDs100,
  SameScene,
  ValidateConfig,
  type Ds100OutputState,
  type Ds100ProbeOutcome,
  type Ds100Snapshot,
  type SceneIndex,
} from './_dbaudio-ds100-probe';
import {
  Actions,
  DescribeAction,
  ParseWhole,
  RunAction,
  SceneRecallPacket,
} from './_dbaudio-ds100-actions';

const ID = 'dbaudio-ds100';

const MAX_OUTPUTS = 64;

// The En-Space rooms the document lists for reverbroomid (4.9).
export const ENSPACE_ROOMS: Record<number, string> = {
  0: 'Off',
  1: 'Modern – small (Blaibach Concert Hall)',
  2: 'Classic – small (Schubert-Saal, Vienna Concert Hall)',
  3: 'Modern – medium (Angelika-Kauffmann-Saal, Schwarzenberg)',
  4: 'Classic – medium (Mozart-Saal, Vienna Concert Hall)',
  5: 'Modern – large (KKL Luzern)',
  6: 'Classic – large (Großer Saal, Vienna Concert Hall)',
  7: 'Modern – medium (Bing Concert Hall, Stanford)',
  8: 'Theatre – small (Alighieri Theatre, Ravenna)',
  9: 'Cathedral (San Vitale, Ravenna)',
  101: 'Custom room 1',
  102: 'Custom room 2',
  103: 'Custom room 3',
};

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'OSC port',
    Type: 'number',
    Default: DEFAULT_DEVICE_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'The DS100 listens for OSC on UDP 50010.',
  },
  {
    Key: 'CheckError',
    Label: 'Check error state',
    Type: 'boolean',
    Default: true,
    Note: 'Enable to report Degraded while the DS100 raises its general error flag.',
  },
  {
    Key: 'CheckSync',
    Label: 'Check audio network sync',
    Type: 'boolean',
    Default: true,
    Note: 'Enable to report Degraded while the audio network is not in sync or runs at an unsupported sample rate.',
  },
  {
    Key: 'CheckName',
    Label: 'Check device name',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded when a different DS100 answers on this address.',
  },
  {
    Key: 'ExpectedName',
    Label: 'Expected device name',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'CheckName', Equals: true },
    Note: 'The device name set in d&b R1. Not case-sensitive.',
  },
  {
    Key: 'CheckScene',
    Label: 'Check scene',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded when a different scene is loaded.',
  },
  {
    Key: 'ExpectedScene',
    Label: 'Expected scene',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'CheckScene', Equals: true },
    Note: 'The scene number as shown in R1, e.g. 7 or 12.05. Give the minor number as two digits.',
  },
  {
    Key: 'CheckRoom',
    Label: 'Check En-Space room',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded when a different En-Space room is selected. Needs the En-Space option.',
  },
  {
    Key: 'ExpectedRoom',
    Label: 'Expected En-Space room',
    Type: 'select',
    Default: '0',
    Options: Object.entries(ENSPACE_ROOMS).map(([value, label]) => ({ value, label })),
    VisibleWhen: { Key: 'CheckRoom', Equals: true },
  },
  {
    Key: 'CheckOutputMutes',
    Label: 'Check output mutes',
    Type: 'boolean',
    Default: false,
    Note: 'Enable to report Degraded while any listed matrix output is muted.',
  },
  {
    Key: 'MonitoredOutputs',
    Label: 'Matrix outputs',
    Type: 'list',
    ItemType: 'number',
    Default: [],
    VisibleWhen: { Key: 'CheckOutputMutes', Equals: true },
    Note: 'Matrix output numbers: 1–24 or 1–64, depending on the licence.',
  },
  {
    Key: 'ReplyPort',
    Label: 'Reply port',
    Type: 'number',
    Default: DEFAULT_REPLY_PORT,
    Min: 1,
    Max: 65535,
    Advanced: true,
    Note: 'The DS100 sends its replies to UDP 50011 on this computer, so no other program here may use that port.',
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
  CheckError: boolean;
  CheckSync: boolean;
  CheckName: boolean;
  ExpectedName: string;
  CheckScene: boolean;
  ExpectedScene: SceneIndex | null;
  ExpectedSceneRaw: string;
  CheckRoom: boolean;
  ExpectedRoom: number | null;
  CheckOutputMutes: boolean;
  Outputs: number[];
}

// Unique output numbers in the order given. Numbers past the licensed size are
// kept: only the probe knows the size, and EvaluateHealth says so by name.
function ParseOutputList(Value: unknown): number[] {
  const Raw = Array.isArray(Value) ? Value : Value == null || Value === '' ? [] : [Value];
  const Out: number[] = [];
  for (const Item of Raw) {
    const N = Number(String(Item == null ? '' : Item).trim());
    if (!Number.isInteger(N) || N < 1 || N > 999) continue;
    if (!Out.includes(N)) Out.push(N);
    if (Out.length >= MAX_OUTPUTS) break;
  }
  return Out;
}

function ParseRoomId(Value: unknown): number | null {
  if (Value == null || Value === '' || typeof Value === 'boolean') return null;
  const N = Number(typeof Value === 'string' ? Value.trim() : Value);
  return Number.isInteger(N) && N >= 0 && N <= 103 ? N : null;
}

function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  const SceneRaw = String(Cfg.ExpectedScene == null ? '' : Cfg.ExpectedScene).trim();
  return {
    // Error and sync default ON: a stored check from before they existed, or a
    // target with no settings, still gets the device's own fault reporting.
    CheckError: Cfg.CheckError !== false,
    CheckSync: Cfg.CheckSync !== false,
    CheckName: Cfg.CheckName === true,
    ExpectedName: String(Cfg.ExpectedName == null ? '' : Cfg.ExpectedName).trim(),
    CheckScene: Cfg.CheckScene === true,
    ExpectedScene: ParseSceneText(SceneRaw),
    ExpectedSceneRaw: SceneRaw,
    CheckRoom: Cfg.CheckRoom === true,
    ExpectedRoom: ParseRoomId(Cfg.ExpectedRoom == null ? '0' : Cfg.ExpectedRoom),
    CheckOutputMutes: Cfg.CheckOutputMutes === true,
    Outputs: ParseOutputList(Cfg.MonitoredOutputs),
  };
}

// --- Value helpers ------------------------------------------------------------------

function RoomLabel(Room: number | null | undefined): string {
  if (Room == null) return '-';
  return ENSPACE_ROOMS[Room] || `Room ${Room}`;
}

function SampleRateLabel(Status: number | null | undefined): string {
  if (Status === 4) return '48 kHz';
  if (Status === 6) return '96 kHz';
  if (Status === 1) return 'Not in sync';
  return Status == null ? '-' : `Status ${Status}`;
}

// "DS100 V3.02.02" split into the device type and the version.
function ParseFirmware(Text: string | null): { Model: string | null; Version: string | null } {
  if (!Text) return { Model: null, Version: null };
  const M = /^(\S+)\s+(.+)$/.exec(Text.trim());
  if (!M) return { Model: null, Version: Text.trim() || null };
  return { Model: M[1] || null, Version: M[2]!.trim() || null };
}

// --- Evaluation -----------------------------------------------------------------

function OutputLabel(State: Ds100OutputState): string {
  return State.Name ? `Output ${State.Output} (${State.Name})` : `Output ${State.Output}`;
}

// The reasons a reachable DS100 is unhealthy, per the enabled toggles. Pure;
// exported via _internal for unit tests.
function EvaluateHealth(Snapshot: Ds100Snapshot, Options: HealthOptions): string[] {
  const Reasons: string[] = [];

  if (Options.CheckError) {
    if (Snapshot.GeneralError === true) {
      const Text = Snapshot.ErrorText && Snapshot.ErrorText.toLowerCase() !== 'ok';
      Reasons.push(Text ? `General error: ${Snapshot.ErrorText}` : 'General error');
    } else if (Snapshot.GeneralError == null) {
      Reasons.push('Failed to read the error state');
    }
  }

  if (Options.CheckSync && Snapshot.SampleStatus === 1) {
    Reasons.push('Audio network not in sync or at an unsupported sample rate');
  }

  if (Options.CheckName && Options.ExpectedName) {
    const Actual = String(Snapshot.DeviceName || '').trim();
    if (Actual.toLowerCase() !== Options.ExpectedName.toLowerCase()) {
      Reasons.push(`Name "${Actual || '(blank)'}" (expected "${Options.ExpectedName}")`);
    }
  }

  if (Options.CheckScene && Options.ExpectedSceneRaw) {
    if (!Options.ExpectedScene) {
      Reasons.push(`Expected scene "${Options.ExpectedSceneRaw}" is not a scene number`);
    } else if (!Snapshot.Scene) {
      Reasons.push('Failed to read the current scene');
    } else if (!SameScene(Snapshot.Scene, Options.ExpectedScene)) {
      const Name = Snapshot.SceneName ? ` "${Snapshot.SceneName}"` : '';
      Reasons.push(
        `Scene ${FormatScene(Snapshot.Scene)}${Name} (expected ${FormatScene(Options.ExpectedScene)})`
      );
    }
  }

  if (Options.CheckRoom && Options.ExpectedRoom != null) {
    if (Snapshot.Room == null) {
      Reasons.push('Failed to read the En-Space room');
    } else if (Snapshot.Room !== Options.ExpectedRoom) {
      Reasons.push(
        `En-Space room ${RoomLabel(Snapshot.Room)} (expected ${RoomLabel(Options.ExpectedRoom)})`
      );
    }
  }

  if (Options.CheckOutputMutes) {
    for (const Output of Options.Outputs) {
      const State = Snapshot.Outputs.find((O) => O.Output === Output) || {
        Output,
        Supported: true,
        Name: null,
        Muted: null,
      };
      if (!State.Supported) {
        Reasons.push(`Output ${Output}: not on this DS100 (${Snapshot.OutputCount} outputs)`);
      } else if (State.Muted === true) {
        Reasons.push(`${OutputLabel(State)}: muted`);
      } else if (State.Muted == null) {
        Reasons.push(`${OutputLabel(State)}: failed to read mute state`);
      }
    }
  }
  return Reasons;
}

// --- Run / Debug --------------------------------------------------------------------

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const ConfigError = ValidateConfig(Config);
  if (ConfigError) return { Success: false, Error: ConfigError };
  const Options = ParseHealthOptions(Target);

  let Outcome: Ds100ProbeOutcome;
  try {
    Outcome = await QueryDs100(Config, {
      Scene: Options.CheckScene && !!Options.ExpectedScene,
      Room: Options.CheckRoom && Options.ExpectedRoom != null,
      Outputs: Options.CheckOutputMutes ? Options.Outputs : [],
    });
  } catch (Err) {
    return { Success: false, Error: ErrorMessage(Err) };
  }
  if (!Outcome.Reachable) return { Success: false, Error: Outcome.Error };

  const Snap = Outcome.Snapshot;
  const Reasons = EvaluateHealth(Snap, Options);
  const Firmware = ParseFirmware(Snap.Firmware);
  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs: Snap.LatencyMs,
    DeviceName: Snap.DeviceName,
    Model: Firmware.Model,
    Firmware: Firmware.Version,
    GeneralError: Snap.GeneralError,
    ErrorText: Snap.ErrorText,
    StatusText: Snap.StatusText,
    SampleStatus: Snap.SampleStatus,
    SampleRate: SampleRateLabel(Snap.SampleStatus),
    InputCount: Snap.InputCount,
    OutputCount: Snap.OutputCount,
    Scene: Snap.Scene ? FormatScene(Snap.Scene) : null,
    SceneName: Snap.SceneName,
    Room: Snap.Room,
    RoomName: Snap.Room == null ? null : RoomLabel(Snap.Room),
    Outputs: Snap.Outputs,
  };
}

function Present(Value: unknown): boolean {
  return Value != null && String(Value).trim() !== '';
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Options = ParseHealthOptions(Target);
  const Reachable = !!(Result && Result.Success === true);
  const Identity = [Result && Result.Model, Result && Result.DeviceName]
    .filter(Present)
    .join(' · ');
  const MatrixSize =
    typeof Result.InputCount === 'number' && typeof Result.OutputCount === 'number'
      ? `${Result.InputCount} × ${Result.OutputCount}`
      : null;

  const Head = Rows([
    TextRow(
      'Host',
      `${Config.Address || '-'}:${Config.Port} (replies to port ${Config.ReplyPort})`
    ),
    Reachable && Identity ? TextRow('Device', Identity) : null,
    Reachable && Present(Result.Firmware) ? TextRow('Firmware', String(Result.Firmware)) : null,
    Row('Status', HealthPill(Result)),
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach the DS100'),
    Reachable && Result.GeneralError != null
      ? Row(
          'Error flag',
          Result.GeneralError ? Pill('warning', 'General error') : Pill('success', 'None')
        )
      : null,
    Reachable && Present(Result.ErrorText) ? TextRow('Error text', String(Result.ErrorText)) : null,
    Reachable && Present(Result.StatusText)
      ? TextRow('Status text', String(Result.StatusText))
      : null,
    Reachable && Result.SampleStatus != null
      ? Row(
          'Audio network',
          Result.SampleStatus === 1
            ? Pill('warning', 'Not in sync')
            : Pill('success', String(Result.SampleRate || ''))
        )
      : null,
    Reachable && MatrixSize ? TextRow('Matrix', MatrixSize) : null,
    Reachable && Present(Result.Scene)
      ? TextRow(
          'Scene',
          (Present(Result.SceneName)
            ? `${String(Result.Scene)} (${String(Result.SceneName)})`
            : String(Result.Scene)) +
            (Options.CheckScene && Options.ExpectedScene
              ? ` (expected ${FormatScene(Options.ExpectedScene)})`
              : '')
        )
      : null,
    Reachable && Present(Result.RoomName)
      ? TextRow('En-Space room', String(Result.RoomName))
      : null,
  ]);
  if (!Reachable) {
    return (
      Head +
      '<div class="mt-2">' +
      Note(
        `The DS100 sends its replies to UDP ${Config.ReplyPort} on this computer, so a firewall must allow it and no other OSC program here may hold that port.`
      ) +
      '</div>'
    );
  }

  const Outputs = Array.isArray(Result.Outputs) ? (Result.Outputs as Ds100OutputState[]) : [];
  if (!Options.CheckOutputMutes || !Outputs.length) return Head;
  const Cards = Outputs.map((O) =>
    Card({
      Title: OutputLabel(O),
      Badge: !O.Supported
        ? Pill('warning', 'Not on this DS100')
        : O.Muted === false
          ? Pill('success', 'On')
          : O.Muted === true
            ? Pill('warning', 'Muted')
            : Pill('muted', 'No reply'),
    })
  ).join('');
  return Head + `<div class="d-grid gap-1 mt-2">${Cards}</div>`;
}

export const Name = 'd&b DS100 Signal Engine';
export const Description =
  'Queries a d&b audiotechnik DS100 or DS100M Signal Engine (d&b Soundscape) over its OSC interface (UDP 50010, replies to UDP 50011) for the device name, firmware, error flag, status text and audio network sync. Optionally flags a different device name, scene or En-Space room, or muted matrix outputs. The check itself only reads; scene recall is a separate operator action.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ParseHealthOptions,
  ParseOutputList,
  ParseSceneText,
  ParseSceneReply,
  ParseFirmware,
  FormatScene,
  SampleRateLabel,
  RoomLabel,
  SceneRecallPacket,
  ParseWhole,
  EvaluateHealth,
  QueryDs100,
  Ds100Receiver,
};
export { ID, Settings, Actions, Run, RunAction, DescribeAction, Debug };
export { NormalizeAddress } from './_osc-reply-port';
export {
  DEFAULT_DEVICE_PORT,
  DEFAULT_REPLY_PORT,
  QueryDs100,
  SendDs100,
  type Ds100Config,
  type Ds100OutputState,
  type Ds100ProbeOutcome,
  type Ds100ProbeWants,
  type Ds100Snapshot,
  type SceneIndex,
} from './_dbaudio-ds100-probe';
