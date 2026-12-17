// d&b DS100 probe (the protocol notes are in ./dbaudio-ds100): the connection
// settings, the OSC address map and value parsers, the shared reply-port
// receiver, the query round Run and the actions use, and the one-shot send
// behind the actions.
import { EncodeOscMessage, type OscMessage } from './_osc-shared';
import { ErrorMessage } from './_tcp-session';
import {
  OscReplyReceiver,
  ResolveIpv4,
  RunReplyPortProbe,
  SendFromReplyPort,
  type ReplyPortProbe,
} from './_osc-reply-port';
import type { MonitoringTargetLike } from './types';

export const DEFAULT_DEVICE_PORT = 50010;
export const DEFAULT_REPLY_PORT = 50011;
export const DEFAULT_TIMEOUT_MS = 4000;
const MIN_RESEND_MS = 250;
// After every required read is in, how long to keep listening for the
// optional ones (firmware, matrix size, scene, room) that older firmware or a
// missing licence never answers.
const OPTIONAL_GRACE_MS = 150;

const PREFIX = '/dbaudio1';
const DEVICE_NAME_PATH = `${PREFIX}/settings/devicename`;
const FIRMWARE_PATH = `${PREFIX}/fixed/firmwareversion`;
const GENERAL_ERROR_PATH = `${PREFIX}/error/gnrlerr`;
const ERROR_TEXT_PATH = `${PREFIX}/error/errortext`;
const STATUS_TEXT_PATH = `${PREFIX}/status/statustext`;
const SAMPLE_STATUS_PATH = `${PREFIX}/status/audionetworksamplestatus`;
const INPUT_COUNT_PATH = `${PREFIX}/status/matrixinputcount`;
const OUTPUT_COUNT_PATH = `${PREFIX}/status/matrixoutputcount`;
const SCENE_INDEX_PATH = `${PREFIX}/scene/sceneindex`;
const SCENE_NAME_PATH = `${PREFIX}/scene/scenename`;
const ROOM_PATH = `${PREFIX}/matrixsettings/reverbroomid`;
export const SCENE_RECALL_PATH = `${PREFIX}/scene/recall`;
export const SCENE_NEXT_PATH = `${PREFIX}/scene/next`;
export const SCENE_PREVIOUS_PATH = `${PREFIX}/scene/previous`;

// The shared listener is udp4, so an IPv6 address could never be answered.
const IPV6_ERROR = 'Use the DS100’s IPv4 address';

// --- Config ---------------------------------------------------------------------

export interface Ds100Config {
  Address: string;
  Port: number;
  ReplyPort: number;
  TimeoutMs: number;
}

export interface SceneIndex {
  Major: number;
  Minor: number;
}

function PortOr(Value: unknown, Fallback: number): number {
  const N = Number(Value);
  return Number.isFinite(N) && N > 0 ? Math.floor(N) : Fallback;
}

export function ParseConfig(Target: MonitoringTargetLike): Ds100Config {
  const Cfg = (Target && Target.Settings) || {};
  const Timeout = Number(Cfg.Timeout);
  return {
    Address: String((Target && Target.Address) || '').trim(),
    Port: PortOr(Cfg.Port, DEFAULT_DEVICE_PORT),
    ReplyPort: PortOr(Cfg.ReplyPort, DEFAULT_REPLY_PORT),
    TimeoutMs: Number.isFinite(Timeout) && Timeout > 0 ? Math.floor(Timeout) : DEFAULT_TIMEOUT_MS,
  };
}

// Shared by Run and RunAction: the reason a config cannot be used, or null.
export function ValidateConfig(Config: Ds100Config): string | null {
  if (!Config.Address) return 'No address configured';
  for (const P of [Config.Port, Config.ReplyPort]) {
    if (P < 1 || P > 65535) return `Invalid port: ${P}`;
  }
  return null;
}

// --- Value helpers ------------------------------------------------------------------

function OutputMutePath(Output: number): string {
  return `${PREFIX}/matrixoutput/mute/${Output}`;
}

function OutputNamePath(Output: number): string {
  return `${PREFIX}/matrixoutput/channelname/${Output}`;
}

function ParseIntArg(Arg: unknown): number | null {
  return typeof Arg === 'number' && Number.isFinite(Arg) ? Math.trunc(Arg) : null;
}

// A 0/1 switch as a boolean. Documented as int32; float and T/F accepted.
function ParseSwitch(Arg: unknown): boolean | null {
  if (typeof Arg === 'boolean') return Arg;
  if (typeof Arg === 'number' && Number.isFinite(Arg)) return Arg >= 0.5;
  return null;
}

function ParseText(Arg: unknown): string | null {
  return typeof Arg === 'string' ? Arg.trim() : null;
}

function InRange(Major: number, Minor: number): boolean {
  return (
    Number.isInteger(Major) &&
    Number.isInteger(Minor) &&
    Major >= 0 &&
    Major <= 999 &&
    Minor >= 0 &&
    Minor <= 99
  );
}

// "7", "7.00", "777.95" or "777 95" as a scene index. The minor part is read
// as written ("12.05" = minor 5, "12.5" = minor 5 too), so the setting's note
// asks for two digits. Null for anything else.
export function ParseSceneText(Text: unknown): SceneIndex | null {
  const S = String(Text == null ? '' : Text).trim();
  const M = /^(\d{1,3})(?:\s*[.\s]\s*(\d{1,2}))?$/.exec(S);
  if (!M) return null;
  const Major = Number(M[1]);
  const Minor = M[2] == null ? 0 : Number(M[2]);
  return InRange(Major, Minor) ? { Major, Minor } : null;
}

// The sceneindex reply. Typed ,s "major.minor" in the document, whose example
// nevertheless shows two values, so two ints and a single int are accepted.
export function ParseSceneReply(Args: Array<string | number | boolean>): SceneIndex | null {
  const [First, Second] = Args;
  if (typeof First === 'string') return ParseSceneText(First);
  if (typeof First === 'number' && Number.isInteger(First)) {
    const Minor = typeof Second === 'number' && Number.isInteger(Second) ? Second : 0;
    return InRange(First, Minor) ? { Major: First, Minor } : null;
  }
  return null;
}

export function FormatScene(Scene: SceneIndex | null | undefined): string {
  if (!Scene) return '-';
  return `${Scene.Major}.${Scene.Minor < 10 ? '0' : ''}${Scene.Minor}`;
}

export function SameScene(A: SceneIndex | null, B: SceneIndex | null): boolean {
  return !!A && !!B && A.Major === B.Major && A.Minor === B.Minor;
}

// --- Shared receiver ------------------------------------------------------------------

export const Ds100Receiver = new OscReplyReceiver({
  // No reuseAddr: when another controller on this computer already holds
  // the port, binding must fail rather than split the replies with it.
  ReuseAddr: false,
  DescribeError(Err, Port) {
    const InUse = Err && Err.code === 'EADDRINUSE';
    return InUse
      ? `port ${Port} is already in use by another program on this computer (another OSC controller such as the Soundscape plug-in or Companion)`
      : ErrorMessage(Err);
  },
});

// --- Probe ------------------------------------------------------------------------

export interface Ds100OutputState {
  Output: number;
  // False when the device reported fewer matrix outputs than this number.
  Supported: boolean;
  Name: string | null;
  // true = muted, false = unmuted, null = not read.
  Muted: boolean | null;
}

export interface Ds100Snapshot {
  LatencyMs: number;
  DeviceName: string | null;
  Firmware: string | null;
  GeneralError: boolean | null;
  ErrorText: string | null;
  StatusText: string | null;
  SampleStatus: number | null;
  InputCount: number | null;
  OutputCount: number | null;
  Scene: SceneIndex | null;
  SceneName: string | null;
  Room: number | null;
  Outputs: Ds100OutputState[];
}

export type Ds100ProbeOutcome =
  { Reachable: true; Snapshot: Ds100Snapshot } | { Reachable: false; Error: string };

export interface Ds100ProbeWants {
  // Wait for the scene (index and name) rather than taking it if it comes.
  Scene: boolean;
  // Wait for the En-Space room.
  Room: boolean;
  Outputs: number[];
}

// Record one reply in Snap. False when it is not an answer: a read echoed
// without a value, or an address this probe does not read.
function RecordReply(Snap: Ds100Snapshot, Required: Set<string>, Msg: OscMessage): boolean {
  const Path = Msg.Address;
  const Arg = Msg.Args[0];
  if (Arg === undefined) return false; // a read echoed without a value
  if (Path === DEVICE_NAME_PATH) Snap.DeviceName = ParseText(Arg) || null;
  else if (Path === FIRMWARE_PATH) Snap.Firmware = ParseText(Arg) || null;
  else if (Path === GENERAL_ERROR_PATH) Snap.GeneralError = ParseSwitch(Arg);
  else if (Path === ERROR_TEXT_PATH) Snap.ErrorText = ParseText(Arg);
  else if (Path === STATUS_TEXT_PATH) Snap.StatusText = ParseText(Arg);
  else if (Path === SAMPLE_STATUS_PATH) Snap.SampleStatus = ParseIntArg(Arg);
  else if (Path === INPUT_COUNT_PATH) Snap.InputCount = ParseIntArg(Arg);
  else if (Path === OUTPUT_COUNT_PATH) {
    Snap.OutputCount = ParseIntArg(Arg);
    // Outputs past the licensed size will never answer: stop waiting.
    for (const O of Snap.Outputs) {
      if (Snap.OutputCount == null || O.Output <= Snap.OutputCount) continue;
      Required.delete(OutputMutePath(O.Output));
      Required.delete(OutputNamePath(O.Output));
    }
  } else if (Path === SCENE_INDEX_PATH) Snap.Scene = ParseSceneReply(Msg.Args);
  else if (Path === SCENE_NAME_PATH) Snap.SceneName = ParseText(Arg);
  else if (Path === ROOM_PATH) Snap.Room = ParseIntArg(Arg);
  else {
    const Match = /^\/dbaudio1\/matrixoutput\/(mute|channelname)\/(\d+)$/.exec(Path);
    if (!Match) return false;
    const Entry = Snap.Outputs.find((O) => O.Output === Number(Match[2]));
    if (Entry) {
      if (Match[1] === 'mute') Entry.Muted = ParseSwitch(Arg);
      else Entry.Name = ParseText(Arg) || null;
    }
  }
  return true;
}

export async function QueryDs100(
  Config: Ds100Config,
  Wants: Ds100ProbeWants
): Promise<Ds100ProbeOutcome> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const ResendMs = Math.max(MIN_RESEND_MS, Math.floor(BudgetMs / 4));
  const StartedAt = Date.now();
  const Remaining = (): number => Math.max(0, BudgetMs - (Date.now() - StartedAt));

  let Source: string;
  try {
    Source = await ResolveIpv4(Config.Address, BudgetMs, IPV6_ERROR);
  } catch (Err) {
    return { Reachable: false, Error: ErrorMessage(Err) };
  }

  const Acquired = await Ds100Receiver.AcquireWithin(Config.ReplyPort, Remaining);
  if ('Error' in Acquired) {
    return {
      Reachable: false,
      Error: `Failed to listen on UDP port ${Config.ReplyPort}: ${Acquired.Error}`,
    };
  }
  const Socket = Acquired.Socket;

  const Snap: Ds100Snapshot = {
    LatencyMs: 0,
    DeviceName: null,
    Firmware: null,
    GeneralError: null,
    ErrorText: null,
    StatusText: null,
    SampleStatus: null,
    InputCount: null,
    OutputCount: null,
    Scene: null,
    SceneName: null,
    Room: null,
    Outputs: Wants.Outputs.map((Output) => ({
      Output,
      Supported: true,
      Name: null,
      Muted: null,
    })),
  };
  let FirstReplyAt: number | null = null;
  const SentAt = Date.now();

  // Required reads decide when the probe is complete; optional ones are
  // asked for and kept if they arrive, within a short grace.
  const Required = new Set<string>([
    DEVICE_NAME_PATH,
    GENERAL_ERROR_PATH,
    ERROR_TEXT_PATH,
    STATUS_TEXT_PATH,
    SAMPLE_STATUS_PATH,
  ]);
  const Optional = new Set<string>([FIRMWARE_PATH, INPUT_COUNT_PATH, OUTPUT_COUNT_PATH]);
  (Wants.Scene ? Required : Optional).add(SCENE_INDEX_PATH);
  (Wants.Scene ? Required : Optional).add(SCENE_NAME_PATH);
  (Wants.Room ? Required : Optional).add(ROOM_PATH);
  for (const Output of Wants.Outputs) {
    Required.add(OutputMutePath(Output));
    Required.add(OutputNamePath(Output));
  }

  let GraceTimer: ReturnType<typeof setTimeout> | null = null;

  const Reached = (): Ds100ProbeOutcome => {
    Snap.LatencyMs = (FirstReplyAt ?? Date.now()) - SentAt;
    for (const O of Snap.Outputs) {
      if (Snap.OutputCount != null && O.Output > Snap.OutputCount) O.Supported = false;
    }
    return { Reachable: true, Snapshot: Snap };
  };

  const Send = (Path: string): void => {
    try {
      // The callback takes any send error (host unreachable, no route) so it
      // is not emitted on the shared socket, where it would close the port
      // for every other DS100 check. An unanswered probe ends at the deadline.
      Socket.send(EncodeOscMessage(Path), Config.Port, Source, () => {});
    } catch {
      // A send on a closed socket is ended by the deadline.
    }
  };

  const MaybeDone = (Probe: ReplyPortProbe<Ds100ProbeOutcome>): void => {
    if (Probe.Settled || Required.size) return;
    if (!Optional.size) {
      Probe.Finish(Reached());
      return;
    }
    if (!GraceTimer) {
      GraceTimer = setTimeout(
        () => Probe.Finish(Reached()),
        Math.max(1, Math.min(OPTIONAL_GRACE_MS, Remaining()))
      );
    }
  };

  return RunReplyPortProbe<Ds100ProbeOutcome>({
    Receiver: Ds100Receiver,
    Port: Config.ReplyPort,
    Source,
    ResendMs,
    Remaining,
    SendPending: () => {
      for (const Path of Required) Send(Path);
      for (const Path of Optional) Send(Path);
    },
    OnMessage: (Msg, Probe) => {
      if (Probe.Settled) return;
      const Path = Msg.Address;
      if (!Required.has(Path) && !Optional.has(Path)) return;
      if (!RecordReply(Snap, Required, Msg)) return;
      Required.delete(Path);
      Optional.delete(Path);
      if (FirstReplyAt == null) FirstReplyAt = Date.now();
      MaybeDone(Probe);
    },
    OnDeadline: () =>
      FirstReplyAt != null
        ? Reached()
        : {
            Reachable: false,
            Error: `No reply from the DS100 within ${BudgetMs}ms. Check the address, that UDP ${Config.Port} reaches the device, and that the DS100 can send to this computer on UDP ${Config.ReplyPort}.`,
          },
    OnSettle: () => {
      if (GraceTimer) clearTimeout(GraceTimer);
    },
  });
}

// Send one packet from the shared reply socket. Exactly one datagram: never
// re-sent, because every write here changes the show.
export async function SendDs100(Config: Ds100Config, Packet: Buffer): Promise<string | null> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  let Destination: string;
  try {
    Destination = await ResolveIpv4(Config.Address, BudgetMs, IPV6_ERROR);
  } catch (Err) {
    return ErrorMessage(Err);
  }
  const Acquired = await Ds100Receiver.Acquire(Config.ReplyPort);
  if ('Error' in Acquired) {
    return `Failed to use UDP port ${Config.ReplyPort}: ${Acquired.Error}`;
  }
  return SendFromReplyPort(Acquired.Socket, Packet, Config.Port, Destination);
}
