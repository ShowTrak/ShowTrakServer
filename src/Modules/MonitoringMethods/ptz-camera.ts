// PTZ camera check for Panasonic AW-series cameras (HTTP CGI) and Sony cameras
// (VISCA over IP). Built for the camera nobody notices has dropped into
// standby, or is reporting a fan / motor / temperature fault, until it is
// needed on air. A `Protocol` setting picks the vendor; every message the
// check itself sends is a QUERY. The operator actions (power, preset recall)
// are the only commands, and only ever sent from RunAction.
//
// Panasonic (Panasonic "HD/4K Integrated Camera Interface Specifications" and
// its Compatible Model Table, cross-checked against Bitfocus
// companion-module-panasonic-cameras):
//   GET /cgi-bin/aw_ptz?cmd=%23<cmd>&res=1 for the PT (`#`) commands and
//   GET /cgi-bin/aw_cam?cmd=<cmd>&res=1 for camera commands. The body is the
//   bare answer. Queries used:
//     #O    -> p0 standby, p1 on, p3 starting            (fingerprint)
//     QID   -> OID:<model>, e.g. OID:AW-UE150
//     QSV   -> OSV:<software version>
//     #RER  -> rER<hex>, 00 = normal, else the error code. Read as the
//              CURRENT error: the spec's error-notification section says the
//              camera posts "00 Normal" once it has recovered, so it does not
//              latch. (The query itself is not separately documented either way.)
//     QER   -> OER:<n>, 0 normal, 1 fan error, 2 other error (not every model)
//     #DA   -> dA0 / dA1, red tally
//   Refusals come back with HTTP 200 as ER1 (unsupported), ER2 (busy) or ER3
//   (out of range) followed by the command; the value is then simply unknown.
//   The specification asks for at least 130 ms between commands, so queries
//   are spaced that far apart. When the camera's control-command
//   authentication is on, it answers 401 with a Digest or Basic challenge;
//   both are supported (Digest via the BrightSign helper, MD5 / qop=auth).
//   Error codes differ per model (fan / temperature codes are swapped between
//   generations), so only codes that mean the same in every table of the spec
//   are named; the rest are shown as their hex code.
//
// Sony (Sony "VISCA Command List" for the BRC-X400 / X401 / SRG-X400 range,
// whose "VISCA over IP" section defines the framing; model IDs from the other
// Sony command lists collected in Bitfocus companion-module-sony-visca/protocol):
//   UDP 52381. Each message is an 8-byte header (payload type, payload
//   length, 32-bit sequence number), then the VISCA bytes. Sony's payload
//   types: 0x0100 VISCA command, 0x0110 VISCA inquiry, 0x0111 VISCA reply,
//   0x0120 VISCA device setting command (CAM_VersionInq is one of those),
//   0x0200 / 0x0201 control command / reply. The reply echoes the sequence
//   number. Messages used by the check:
//     CAM_PowerInq        81 09 04 00 FF -> 90 50 02 FF on / 03 standby (fingerprint)
//     CAM_VersionInq      81 09 00 02 FF -> 90 50 GGGG HHHH JJJJ KK FF
//                          (vendor, model, ROM revision, sockets; sent as a
//                          device setting command, 0x0120, as Sony lists it)
//     CAM_PanTiltStatusInq 81 09 06 10 FF -> 90 50 pp pp FF (mechanism status bits)
//     CAM_TallyInq        81 09 7E 01 0A FF -> 90 50 02 FF on / 03 off (some models)
//   `90 6z ee FF` is an error reply (02 syntax = not supported, 41 not
//   executable now); that value is then unknown. The pan/tilt status word is
//   what Sony exposes as a fault: "pan / tilt mechanism is defective" and
//   "initialization failed". No sequence RESET is ever sent; it would also
//   reset the counter another controller (Companion, a joystick) relies on.
//   Not documented by Sony: whether replies go to the sending port or always
//   to 52381 (the command list names only the camera's port). Companion's
//   module receives on a socket bound to 52381, so the reply port is an
//   advanced setting.
//
// Actions (RunAction only):
//   power.on / power.standby: Panasonic #O1 / #O0 (answers p1 / p0); Sony
//     CAM_Power 81 01 04 00 02 / 03 FF.
//   preset.recall: Panasonic #R00–#R99 for presets 1–100 (answers s<nn>);
//     Sony preset RECALL 81 01 04 3F 02 pp FF with pp = preset number - 1,
//     as the BRC-X400 list numbers them (00–63h, presets 1–100; older models
//     with fewer memories answer a syntax error for higher numbers).
//   Sony commands go out as payload type 0x0100. The camera answers ACK
//   (90 4z FF) then Completion (90 5z FF), or an error (90 6z ee FF); the
//   first of these settles the action, since completion of a power-on or a
//   long preset move can take longer than the timeout.
//
// Assertions:
//   - CheckStandby (default ON): a camera in standby is not on air.
//   - CheckErrors (default ON): an error the camera reports.
import crypto from 'crypto';
import { Manager as CacheManager } from '../CacheManager';
import {
  MonoRow,
  ResolveSnapshotTtlMs,
  ResolveTimeoutMs,
  TimeoutSetting,
} from './_blackmagic-shared';
import { FormatLatency, Note, Pill, Row, Rows, TextRow, HealthPill } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type {
  MonitoringActionDef,
  MonitoringActionResult,
  MonitoringResult,
  MonitoringSettingField,
  MonitoringTargetLike,
} from './types';
import { AddressPortError } from './_target-checks';
import type { PtzConfig, PtzProtocol, PtzSnapshot } from './_ptz-camera-shared';
import {
  CreatePanasonicClient,
  DescribePanasonicError,
  ParsePanasonicPower,
  ParsePanasonicRefusal,
  ParsePanasonicRer,
  ParsePanasonicValue,
  QueryPanasonic,
  RunPanasonicAction,
} from './_ptz-camera-panasonic';
import {
  BuildViscaPacket,
  DEFAULT_VISCA_PORT,
  ParseViscaPacket,
  QuerySony,
  RunSonyAction,
  SonyPanTiltFaults,
  VISCA_COMMAND,
  VISCA_DEVICE_SETTING,
  VISCA_INQUIRY,
} from './_ptz-camera-visca';

export type { PtzConfig, PtzProtocol, PtzSnapshot } from './_ptz-camera-shared';
export type { PanasonicAnswer } from './_ptz-camera-panasonic';
export type { ViscaReply } from './_ptz-camera-visca';
export {
  ParsePanasonicRefusal,
  ParsePanasonicPower,
  ParsePanasonicRer,
  ParsePanasonicValue,
  DescribePanasonicError,
  CreatePanasonicClient,
  QueryPanasonic,
  VISCA_COMMAND,
  VISCA_INQUIRY,
  VISCA_DEVICE_SETTING,
  BuildViscaPacket,
  ParseViscaPacket,
  SonyPanTiltFaults,
  QuerySony,
};

const ID = 'ptz-camera';
const DEFAULT_HTTP_PORT = 80;

const Settings: MonitoringSettingField[] = [
  {
    Key: 'Protocol',
    Label: 'Protocol',
    Type: 'select',
    Default: 'panasonic',
    Options: [
      { value: 'panasonic', label: 'Panasonic (HTTP)' },
      { value: 'sony', label: 'Sony (VISCA over IP)' },
    ],
    Required: true,
  },
  {
    Key: 'Port',
    Label: 'HTTP port',
    Type: 'number',
    Default: DEFAULT_HTTP_PORT,
    Min: 1,
    Max: 65535,
    VisibleWhen: { Key: 'Protocol', Equals: 'panasonic' },
  },
  {
    Key: 'Username',
    Label: 'Username',
    Type: 'string',
    Default: '',
    VisibleWhen: { Key: 'Protocol', Equals: 'panasonic' },
    Note: 'Only needed when the camera requires authentication for control commands. Leave it blank otherwise.',
  },
  {
    Key: 'Password',
    Label: 'Password',
    Type: 'string',
    Default: '',
    Sensitive: true,
    VisibleWhen: { Key: 'Protocol', Equals: 'panasonic' },
  },
  {
    Key: 'ViscaPort',
    Label: 'VISCA port',
    Type: 'number',
    Default: DEFAULT_VISCA_PORT,
    Min: 1,
    Max: 65535,
    VisibleWhen: { Key: 'Protocol', Equals: 'sony' },
  },
  {
    Key: 'ReplyPort',
    Label: 'Receive replies on',
    Type: 'select',
    Default: 'any',
    Options: [
      { value: 'any', label: 'Any free port' },
      { value: 'visca', label: 'UDP 52381' },
    ],
    Advanced: true,
    VisibleWhen: { Key: 'Protocol', Equals: 'sony' },
    Note: 'Choose UDP 52381 if the camera answers other controllers but never this check. It cannot be shared with another VISCA controller on this computer.',
  },
  {
    Key: 'CheckStandby',
    Label: 'Check standby',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded when the camera is in standby.',
  },
  {
    Key: 'CheckErrors',
    Label: 'Check errors',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded when the camera reports an error, such as a fan, temperature or pan/tilt fault.',
  },
  TimeoutSetting(),
];

// --- Snapshot cache -------------------------------------------------------------

// Standby and error checks on one camera share one probe per tick.
const SNAPSHOT_CACHE = CacheManager.GetBucket('MonitoringMethods:PtzCamera', {
  defaultTtlMs: 1000,
  maxEntries: 500,
});

// --- Settings / evaluation ------------------------------------------------------

function ParseConfig(Target: MonitoringTargetLike): PtzConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Protocol: PtzProtocol = Cfg.Protocol === 'sony' ? 'sony' : 'panasonic';
  const RawPort = Number(Protocol === 'sony' ? Cfg.ViscaPort : Cfg.Port);
  const Default = Protocol === 'sony' ? DEFAULT_VISCA_PORT : DEFAULT_HTTP_PORT;
  return {
    Protocol,
    Address: Target && Target.Address ? String(Target.Address).trim() : '',
    Port: Number.isFinite(RawPort) && RawPort > 0 ? RawPort | 0 : Default,
    Username: Cfg.Username == null ? '' : String(Cfg.Username),
    Password: Cfg.Password == null ? '' : String(Cfg.Password),
    BindVisca: Cfg.ReplyPort === 'visca',
    TimeoutMs: ResolveTimeoutMs(Cfg.Timeout),
  };
}

export interface PtzOptions {
  CheckStandby: boolean;
  CheckErrors: boolean;
}

function ParseOptions(Target: MonitoringTargetLike): PtzOptions {
  const Cfg = (Target && Target.Settings) || {};
  // Both default ON: an absent key still checks.
  return { CheckStandby: Cfg.CheckStandby !== false, CheckErrors: Cfg.CheckErrors !== false };
}

const VENDOR_NAMES: Record<PtzProtocol, string> = {
  panasonic: 'a Panasonic camera',
  sony: 'a VISCA camera',
};

function EvaluateHealth(Snap: PtzSnapshot, Options: PtzOptions): string[] {
  if (Snap.AuthFailed) return ['The camera requires a username and password, or refused them'];
  if (!Snap.IsCamera) {
    return Snap.Incomplete
      ? [`Timed out reading ${Snap.Incomplete}`]
      : [`Responded, but does not look like ${VENDOR_NAMES[Snap.Protocol]}`];
  }
  const Reasons: string[] = [];
  if (Snap.Incomplete) Reasons.push(`Timed out reading ${Snap.Incomplete}`);
  if (Options.CheckStandby && Snap.Power === 'standby') Reasons.push('Camera is in standby');
  if (Options.CheckErrors) Reasons.push(...Snap.Faults);
  return Reasons;
}

// --- Run ------------------------------------------------------------------------

function SnapshotKey(Config: PtzConfig): string {
  const CredKey = crypto
    .createHash('sha256')
    .update(`${Config.Username}\0${Config.Password}`)
    .digest('hex')
    .slice(0, 16);
  return `${Config.Protocol}|${Config.Address.toLowerCase()}|${Config.Port}|${Config.BindVisca}|${CredKey}|${Config.TimeoutMs}`;
}

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };

  const Snap = (await SNAPSHOT_CACHE.GetOrCreate(
    SnapshotKey(Config),
    () =>
      Config.Protocol === 'sony'
        ? QuerySony(Config.Address, Config.Port, Config.BindVisca, Config.TimeoutMs)
        : QueryPanasonic(
            Config.Address,
            Config.Port,
            Config.Username,
            Config.Password,
            Config.TimeoutMs
          ),
    { ttlMs: ResolveSnapshotTtlMs(Config.TimeoutMs) }
  )) as PtzSnapshot;

  if (!Snap.Reachable) return { Success: false, Error: Snap.Error || 'No reply from the camera' };

  const Reasons = EvaluateHealth(Snap, ParseOptions(Target));
  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs: Snap.LatencyMs ?? null,
    Protocol: Snap.Protocol,
    IsCamera: Snap.IsCamera,
    AuthFailed: Snap.AuthFailed,
    Power: Snap.Power,
    Model: Snap.Model,
    Firmware: Snap.Firmware,
    Tally: Snap.Tally,
    Faults: Snap.Faults,
    ErrorCode: Snap.ErrorCode,
    PanTiltStatus: Snap.PanTiltStatus,
    Refused: Snap.Refused,
    Incomplete: Snap.Incomplete,
  };
}

// --- Actions --------------------------------------------------------------------

const MAX_PRESET = 100;

const Actions: MonitoringActionDef[] = [
  {
    ID: 'power.on',
    Label: 'Power On',
    Icon: 'power',
    Group: 'Power',
    Note: 'Brings the camera out of standby. It takes a few seconds to start up and move to its power-on position.',
  },
  {
    ID: 'power.standby',
    Label: 'Standby',
    Icon: 'power',
    Group: 'Power',
    Destructive: true,
    Note: 'Puts the camera into standby. Its picture is lost until it is powered on again.',
  },
  {
    ID: 'preset.recall',
    Label: 'Recall Preset',
    Icon: 'bookmark-star',
    Group: 'Presets',
    Destructive: true,
    Params: [
      {
        Key: 'Preset',
        Label: 'Preset',
        Type: 'number',
        Required: true,
        Note: 'The preset number as the camera shows it, starting at 1. Panasonic cameras have presets 1 to 100; Sony cameras up to 100, depending on the model.',
      },
    ],
    Note: 'Moves the camera to a stored preset. The shot changes on air.',
  },
];

/** The preset number from an action's params, or null when it is not 1-100. */
function PresetOf(Params: Record<string, unknown>): number | null {
  const Raw = Params ? Params.Preset : undefined;
  if (Raw === undefined || Raw === null || String(Raw).trim() === '') return null;
  const N = Number(Raw);
  return Number.isInteger(N) && N >= 1 && N <= MAX_PRESET ? N : null;
}

async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown> = {}
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const Sony = Config.Protocol === 'sony';

  if (ActionID === 'power.on' || ActionID === 'power.standby') {
    const On = ActionID === 'power.on';
    const Detail = On ? 'Camera powered on' : 'Camera put into standby';
    return Sony
      ? RunSonyAction(Config, [0x81, 0x01, 0x04, 0x00, On ? 0x02 : 0x03, 0xff], Detail)
      : RunPanasonicAction(Config, On ? 'O1' : 'O0', On ? /^p1$/ : /^p0$/, Detail);
  }

  if (ActionID === 'preset.recall') {
    const Preset = PresetOf(Params);
    if (Preset === null) {
      return { Success: false, Error: `Preset must be a whole number from 1 to ${MAX_PRESET}` };
    }
    const Detail = `Preset ${Preset} recalled`;
    const Index = Preset - 1;
    if (Sony) return RunSonyAction(Config, [0x81, 0x01, 0x04, 0x3f, 0x02, Index, 0xff], Detail);
    const Nn = String(Index).padStart(2, '0');
    return RunPanasonicAction(Config, `R${Nn}`, new RegExp(`^s${Nn}$`), Detail);
  }

  return { Success: false, Error: `Unknown PTZ camera action "${ActionID}"` };
}

function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  if (ActionID !== 'preset.recall') return null;
  const Preset = PresetOf(Params);
  return Preset === null ? null : `Recall Preset ${Preset}`;
}

// A power or preset command has just changed what the cached snapshot describes.
function InvalidateCaches(Target: MonitoringTargetLike): void {
  SNAPSHOT_CACHE.Delete(SnapshotKey(ParseConfig(Target)));
}

// --- Debug ----------------------------------------------------------------------

function PowerPill(Power: unknown): string {
  if (Power === 'on') return Pill('success', 'On');
  if (Power === 'standby') return Pill('warning', 'Standby');
  if (Power === 'starting') return Pill('muted', 'Starting');
  return Pill('muted', 'Unknown');
}

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Reachable = !!(Result && Result.Success === true);
  const Transport =
    Config.Protocol === 'sony' ? `VISCA over IP (UDP ${Config.Port})` : `HTTP ${Config.Port}`;

  const Head = Rows([
    TextRow('Host', `${Config.Address || '-'}:${Config.Port}`),
    Reachable && Result.Model ? TextRow('Model', String(Result.Model)) : null,
    Reachable && Result.Firmware ? TextRow('Software', String(Result.Firmware)) : null,
    Row('Status', HealthPill(Result, 'Healthy', false)),
    Reachable && Result.DegradedReason ? TextRow('Reason', String(Result.DegradedReason)) : null,
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach the camera'),
  ]);

  if (!Reachable) {
    return (
      Head +
      '<div class="mt-2">' +
      Note(
        Config.Protocol === 'sony'
          ? `No VISCA over IP reply (UDP ${Config.Port}). Check the address, that VISCA over IP is enabled on the camera, and the reply port setting.`
          : `Failed to reach the camera's control interface (HTTP ${Config.Port}). Check the address and that the camera is on the network.`
      ) +
      '</div>'
    );
  }
  if (Result.AuthFailed || Result.IsCamera === false) return Head;

  const Faults: string[] = Array.isArray(Result.Faults) ? (Result.Faults as string[]) : [];
  const Refused: string[] = Array.isArray(Result.Refused) ? (Result.Refused as string[]) : [];
  const Body = Rows([
    TextRow('Protocol', Transport),
    Row('Power', PowerPill(Result.Power)),
    Row(
      'Errors',
      Faults.length ? Pill('danger', Faults.join('; ')) : Pill('success', 'None reported')
    ),
    Result.Tally != null
      ? Row('Red tally', Pill(Result.Tally ? 'danger' : 'muted', Result.Tally ? 'On' : 'Off'))
      : null,
    typeof Result.PanTiltStatus === 'number'
      ? MonoRow('Pan/tilt status', Result.PanTiltStatus.toString(16).padStart(4, '0'))
      : null,
  ]);
  return (
    Head +
    `<div class="mt-2">${Body}</div>` +
    (Refused.length
      ? `<div class="mt-2">${Note(`Not answered by this camera: ${Refused.join(', ')}`)}</div>`
      : '')
  );
}

export const Name = 'PTZ Camera';
export const Description =
  'Queries a Panasonic AW-series camera over its HTTP control interface, or a Sony camera over VISCA over IP, sending queries only. Degraded when the camera is in standby or reports an error.';
export const Group = 'Video';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParsePanasonicRefusal,
  ParsePanasonicPower,
  ParsePanasonicRer,
  ParsePanasonicValue,
  DescribePanasonicError,
  BuildViscaPacket,
  ParseViscaPacket,
  SonyPanTiltFaults,
  ParseConfig,
  ParseOptions,
  EvaluateHealth,
  QueryPanasonic,
  QuerySony,
  PresetOf,
  SNAPSHOT_CACHE,
};
export { ID, Settings, Actions, Run, RunAction, DescribeAction, InvalidateCaches, Debug };
