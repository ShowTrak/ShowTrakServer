// DiGiCo console probe (the protocol notes are in ./digico-console): the
// connection settings, the OSC address map, the shared listen-port receiver,
// the query round Run and the actions use, and the one-shot send behind the
// actions.
import { EncodeOscMessage, type OscMessage } from './_osc-shared';
import { ErrorMessage } from './_tcp-session';
import {
  OscReplyReceiver,
  ResolveIpv4,
  RunReplyPortProbe,
  SendFromReplyPort,
} from './_osc-reply-port';
import type { MonitoringTargetLike } from './types';

export const DEFAULT_CONSOLE_PORT = 7001;
export const DEFAULT_LISTEN_PORT = 7000;
export const DEFAULT_TIMEOUT_MS = 4000;
const MIN_RESEND_MS = 250;

const NAME_PATH = '/Console/Name';
const SESSION_PATH = '/Console/Session/Filename';
const INPUT_COUNT_PATH = '/Console/Input_Channels';
const SNAPSHOT_PATH = '/Snapshots/Current_Snapshot';

// The shared listener is udp4, so an IPv6 console could never be reached.
const IPV6_ERROR = 'Use the console’s IPv4 address';

// --- Config ---------------------------------------------------------------------

export interface DigicoConfig {
  Address: string;
  Port: number;
  ListenPort: number;
  TimeoutMs: number;
}

function PortOr(Value: unknown, Fallback: number): number {
  const N = Number(Value);
  return Number.isFinite(N) && N > 0 ? Math.floor(N) : Fallback;
}

export function ParseConfig(Target: MonitoringTargetLike): DigicoConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Timeout = Number(Cfg.Timeout);
  return {
    Address: String((Target && Target.Address) || '').trim(),
    Port: PortOr(Cfg.Port, DEFAULT_CONSOLE_PORT),
    ListenPort: PortOr(Cfg.ListenPort, DEFAULT_LISTEN_PORT),
    TimeoutMs: Number.isFinite(Timeout) && Timeout > 0 ? Math.floor(Timeout) : DEFAULT_TIMEOUT_MS,
  };
}

// --- Address map / value helpers ----------------------------------------------------

export function MutePath(Channel: number): string {
  return `/Input_Channels/${Channel}/mute`;
}

function ChannelNamePath(Channel: number): string {
  return `/Input_Channels/${Channel}/Channel_Input/name`;
}

// The query for a parameter: its address with "/?" appended and no arguments.
export function QueryPacket(Path: string): Buffer {
  return EncodeOscMessage(`${Path}/?`);
}

// A mute value as a boolean (true = muted). Sent as a float; int and T/F are
// accepted defensively. Anything else is unknown.
export function ParseMute(Arg: unknown): boolean | null {
  if (typeof Arg === 'boolean') return Arg;
  if (typeof Arg === 'number' && Number.isFinite(Arg)) return Arg >= 0.5;
  return null;
}

function ParseInt(Arg: unknown): number | null {
  return typeof Arg === 'number' && Number.isFinite(Arg) ? Math.trunc(Arg) : null;
}

// --- Shared receiver ------------------------------------------------------------------

export const DigicoReceiver = new OscReplyReceiver({ ReuseAddr: true });

// --- Probe ------------------------------------------------------------------------

export interface DigicoChannelState {
  Channel: number;
  // False when the console reported fewer input channels than this number.
  Supported: boolean;
  Name: string | null;
  // true = muted, false = unmuted, null = not read.
  Muted: boolean | null;
}

export interface DigicoSnapshot {
  LatencyMs: number;
  ConsoleName: string | null;
  Session: string | null;
  InputCount: number | null;
  CurrentSnapshot: number | null;
  Channels: DigicoChannelState[];
}

export type DigicoProbeOutcome =
  { Reachable: true; Snapshot: DigicoSnapshot } | { Reachable: false; Error: string };

export interface DigicoProbeWants {
  Channels: number[];
}

// Record one reply in Snap. False when the address is not one this probe
// reads, so it does not count as an answer.
function RecordReply(Snap: DigicoSnapshot, Pending: Set<string>, Msg: OscMessage): boolean {
  const Arg = Msg.Args[0];
  if (Msg.Address === NAME_PATH) {
    if (typeof Arg === 'string') Snap.ConsoleName = Arg.trim() || null;
  } else if (Msg.Address === SESSION_PATH) {
    if (typeof Arg === 'string') Snap.Session = Arg.trim() || null;
  } else if (Msg.Address === INPUT_COUNT_PATH) {
    Snap.InputCount = ParseInt(Arg);
    // Channels past the console's count will never answer: stop waiting.
    for (const C of Snap.Channels) {
      if (Snap.InputCount == null || C.Channel <= Snap.InputCount) continue;
      Pending.delete(MutePath(C.Channel));
      Pending.delete(ChannelNamePath(C.Channel));
    }
  } else if (Msg.Address === SNAPSHOT_PATH) {
    Snap.CurrentSnapshot = ParseInt(Arg);
  } else {
    const Match = /^\/Input_Channels\/(\d+)\/(mute|Channel_Input\/name)$/.exec(Msg.Address);
    if (!Match) return false;
    const Entry = Snap.Channels.find((C) => C.Channel === Number(Match[1]));
    if (Entry) {
      if (Match[2] === 'mute') Entry.Muted = ParseMute(Arg);
      else if (typeof Arg === 'string') Entry.Name = Arg.trim() || null;
    }
  }
  return true;
}

export async function QueryDigico(
  Config: DigicoConfig,
  Wants: DigicoProbeWants
): Promise<DigicoProbeOutcome> {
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

  const Acquired = await DigicoReceiver.AcquireWithin(Config.ListenPort, Remaining);
  if ('Error' in Acquired) {
    return {
      Reachable: false,
      Error: `Cannot listen on UDP port ${Config.ListenPort}: ${Acquired.Error}`,
    };
  }
  const Socket = Acquired.Socket;

  const Snap: DigicoSnapshot = {
    LatencyMs: 0,
    ConsoleName: null,
    Session: null,
    InputCount: null,
    CurrentSnapshot: null,
    Channels: Wants.Channels.map((Channel) => ({
      Channel,
      Supported: true,
      Name: null,
      Muted: null,
    })),
  };
  let FirstReplyAt: number | null = null;
  const SentAt = Date.now();
  const Pending = new Set<string>([NAME_PATH, SESSION_PATH, SNAPSHOT_PATH]);
  if (Wants.Channels.length) Pending.add(INPUT_COUNT_PATH);
  for (const Channel of Wants.Channels) {
    Pending.add(MutePath(Channel));
    Pending.add(ChannelNamePath(Channel));
  }

  const Reached = (): DigicoProbeOutcome => {
    Snap.LatencyMs = (FirstReplyAt ?? Date.now()) - SentAt;
    for (const C of Snap.Channels) {
      if (Snap.InputCount != null && C.Channel > Snap.InputCount) C.Supported = false;
    }
    return { Reachable: true, Snapshot: Snap };
  };

  const Send = (Path: string): void => {
    try {
      Socket.send(QueryPacket(Path), Config.Port, Source);
    } catch {
      // A send on a closed socket is ended by the deadline.
    }
  };

  return RunReplyPortProbe<DigicoProbeOutcome>({
    Receiver: DigicoReceiver,
    Port: Config.ListenPort,
    Source,
    ResendMs,
    Remaining,
    SendPending: () => {
      for (const Path of Pending) Send(Path);
    },
    OnMessage: (Msg, Probe) => {
      if (Probe.Settled || !Pending.has(Msg.Address) || !Msg.Args.length) return;
      if (!RecordReply(Snap, Pending, Msg)) return;
      Pending.delete(Msg.Address);
      if (FirstReplyAt == null) FirstReplyAt = Date.now();
      if (!Pending.size) Probe.Finish(Reached());
    },
    OnDeadline: () =>
      FirstReplyAt != null
        ? Reached()
        : {
            Reachable: false,
            Error: `No reply from the console within ${BudgetMs}ms. Check that External Control has an enabled DiGiCo Pad device for this computer's IP address, with Send port ${Config.ListenPort} and Rcv port ${Config.Port}, and the iPad command file loaded.`,
          },
  });
}

// Send one packet to the console from the shared listen socket (the same
// source a DiGiCo Pad device expects). Exactly one datagram: never re-sent.
export async function SendDigico(Config: DigicoConfig, Packet: Buffer): Promise<string | null> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  let Destination: string;
  try {
    Destination = await ResolveIpv4(Config.Address, BudgetMs, IPV6_ERROR);
  } catch (Err) {
    return ErrorMessage(Err);
  }
  const Acquired = await DigicoReceiver.Acquire(Config.ListenPort);
  if ('Error' in Acquired) return `Cannot use UDP port ${Config.ListenPort}: ${Acquired.Error}`;
  return SendFromReplyPort(Acquired.Socket, Packet, Config.Port, Destination);
}
