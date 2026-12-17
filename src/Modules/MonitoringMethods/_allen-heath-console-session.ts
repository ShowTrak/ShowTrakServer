// Allen & Heath TCP sessions: the read-only probe Run uses (QueryConsole) and
// the one-command session behind the operator actions (SendConsoleAction).
import { ErrorMessage, RunTcpSession, type TcpSession } from './_tcp-session';
import {
  DLIVE_MAIN_NOTE,
  DLIVE_MAIN_OFFSET,
  DliveMuteRequest,
  INPUT_COUNTS,
  MidiStreamParser,
  NameRequest,
  NrpnTracker,
  ParseNameReply,
  SQ_LR_MUTE,
  SqGetRequest,
  SqInputMute,
  type AhFamily,
  type MidiEvent,
} from './_allen-heath-console-midi';

export interface AhConfig {
  Address: string;
  Port: number;
  TimeoutMs: number;
  Family: AhFamily;
  // 0-based base MIDI channel, as it goes on the wire. -1 when the stored
  // setting is not a whole number (refused rather than guessed).
  BaseChannel: number;
}

// --- Probe ---------------------------------------------------------------------

export interface AhChannelState {
  Channel: number;
  // Whether the channel exists on this family.
  Supported: boolean;
  Name: string | null;
  // true = muted, false = unmuted, null = not read.
  Muted: boolean | null;
}

export interface AhSnapshot {
  LatencyMs: number;
  // A documented reply arrived (name or mute). Null when nothing was asked
  // (an SQ with no mute checks): the TCP connection is then all there is.
  IsAllenHeath: boolean | null;
  BytesSeen: number;
  // Name of Input 1 (dLive / Avantis identity read).
  Input1Name: string | null;
  MainMuted: boolean | null;
  Channels: AhChannelState[];
}

export type AhProbeOutcome =
  { Reachable: true; Snapshot: AhSnapshot } | { Reachable: false; Error: string; Refused: boolean };

export interface AhProbeWants {
  MainMute: boolean;
  Channels: number[];
}

// One probe's state, shared by the handlers below.
interface AhProbeState {
  Family: AhFamily;
  // The base MIDI channel, 0-based.
  N: number;
  Nrpn: NrpnTracker;
  Snap: AhSnapshot;
  FirstReplyAt: number | null;
  // Keys of queries still awaiting an answer.
  Pending: Set<string>;
}

function ChannelEntry(Snap: AhSnapshot, Channel: number): AhChannelState | undefined {
  return Snap.Channels.find((C) => C.Channel === Channel);
}

// Build the query list: the requests to send, in order, each registered in
// Pending under the key its answer carries. Also lists the wanted channels in
// the snapshot.
function BuildQueries(State: AhProbeState, Wants: AhProbeWants): Buffer[] {
  const { Family, N, Snap, Pending } = State;
  const Requests: Buffer[] = [];

  const Ask = (Key: string, Bytes: Buffer): void => {
    if (Pending.has(Key)) return;
    Pending.add(Key);
    Requests.push(Bytes);
  };

  if (Family !== 'sq') Ask(`name:${N}:0`, NameRequest(N, 0));
  for (const Channel of Wants.Channels) {
    const Supported = Channel <= INPUT_COUNTS[Family];
    Snap.Channels.push({ Channel, Supported, Name: null, Muted: null });
    if (!Supported) continue;
    const Note = Channel - 1;
    if (Family === 'sq') {
      const P = SqInputMute(Channel);
      Ask(`nrpn:${N}:${P.Msb}:${P.Lsb}`, SqGetRequest(N, P.Msb, P.Lsb));
    } else {
      if (Note !== 0) Ask(`name:${N}:${Note}`, NameRequest(N, Note));
      Ask(`mute:${N}:${Note}`, DliveMuteRequest(N, Note));
    }
  }
  if (Wants.MainMute) {
    if (Family === 'sq') {
      Ask(
        `nrpn:${N}:${SQ_LR_MUTE.Msb}:${SQ_LR_MUTE.Lsb}`,
        SqGetRequest(N, SQ_LR_MUTE.Msb, SQ_LR_MUTE.Lsb)
      );
    } else {
      const MainChannel = N + DLIVE_MAIN_OFFSET;
      Ask(`mute:${MainChannel}:${DLIVE_MAIN_NOTE}`, DliveMuteRequest(MainChannel, DLIVE_MAIN_NOTE));
    }
  }
  return Requests;
}

function Answered(State: AhProbeState, Key: string): void {
  if (!State.Pending.delete(Key)) return;
  State.Snap.IsAllenHeath = true;
  if (State.FirstReplyAt == null) State.FirstReplyAt = Date.now();
}

function HandleEvent(State: AhProbeState, Event: MidiEvent): void {
  const { Family, N, Snap, Pending } = State;
  if (Event.Type === 'sysex') {
    const Reply = ParseNameReply(Event.Data);
    if (!Reply) return;
    const Key = `name:${Reply.MidiChannel}:${Reply.Note}`;
    if (!Pending.has(Key)) return;
    if (Reply.MidiChannel === N) {
      if (Reply.Note === 0) Snap.Input1Name = Reply.Name || null;
      const Entry = ChannelEntry(Snap, Reply.Note + 1);
      if (Entry) Entry.Name = Reply.Name || null;
    }
    Answered(State, Key);
    return;
  }
  if (Event.Type === 'note' && Family !== 'sq') {
    // Velocity 00 is the trailing note-off of the pair and carries nothing.
    if (Event.Velocity === 0) return;
    const Key = `mute:${Event.Channel}:${Event.Note}`;
    if (!Pending.has(Key)) return;
    const Muted = Event.Velocity >= 0x40;
    if (Event.Channel === N + DLIVE_MAIN_OFFSET && Event.Note === DLIVE_MAIN_NOTE) {
      Snap.MainMuted = Muted;
    } else if (Event.Channel === N) {
      const Entry = ChannelEntry(Snap, Event.Note + 1);
      if (Entry) Entry.Muted = Muted;
    }
    Answered(State, Key);
    return;
  }
  if (Event.Type === 'cc' && Family === 'sq') {
    const Report = State.Nrpn.Feed(Event);
    if (!Report) return;
    const Key = `nrpn:${Report.Channel}:${Report.Msb}:${Report.Lsb}`;
    if (!Pending.has(Key)) return;
    const Muted = Report.Fine === 0x01;
    if (Report.Msb === SQ_LR_MUTE.Msb && Report.Lsb === SQ_LR_MUTE.Lsb) {
      Snap.MainMuted = Muted;
    } else if (Report.Msb === 0x00 && Report.Lsb < INPUT_COUNTS.sq) {
      const Entry = ChannelEntry(Snap, Report.Lsb + 1);
      if (Entry) Entry.Muted = Muted;
    }
    Answered(State, Key);
  }
}

export function QueryConsole(Config: AhConfig, Wants: AhProbeWants): Promise<AhProbeOutcome> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Parser = new MidiStreamParser();
  const State: AhProbeState = {
    Family: Config.Family,
    N: Config.BaseChannel,
    Nrpn: new NrpnTracker(),
    Snap: {
      LatencyMs: 0,
      IsAllenHeath: null,
      BytesSeen: 0,
      Input1Name: null,
      MainMuted: null,
      Channels: [],
    },
    FirstReplyAt: null,
    Pending: new Set<string>(),
  };
  const Snap = State.Snap;
  const Requests = BuildQueries(State, Wants);

  return RunTcpSession<AhProbeOutcome>({
    Address: Config.Address,
    Port: Config.Port,
    IdleMs: BudgetMs,
    DeadlineMs: BudgetMs,
    NoDelay: true,
    OnConnect: (Session) => {
      if (!Requests.length) {
        // Nothing documented is safe to ask (an SQ with no mute checks): the
        // accepted connection is the whole probe.
        Snap.LatencyMs = Date.now() - Session.StartedAt;
        Session.Finish({ Reachable: true, Snapshot: Snap });
        return;
      }
      Session.Socket.write(Buffer.concat(Requests));
    },
    OnData: (Chunk, Session) => {
      Snap.BytesSeen += Chunk.length;
      for (const Event of Parser.Feed(Chunk)) HandleEvent(State, Event);
      if (!State.Pending.size) {
        Snap.LatencyMs = (State.FirstReplyAt ?? Date.now()) - Session.StartedAt;
        Session.Finish({ Reachable: true, Snapshot: Snap });
      }
    },
    OnTimeout: (Session) => {
      if (Snap.IsAllenHeath == null && Snap.BytesSeen === 0) {
        return {
          Reachable: false,
          Error: `The console accepted the connection but did not answer within ${BudgetMs}ms. Check the console family and base MIDI channel.`,
          Refused: false,
        };
      }
      if (Snap.IsAllenHeath == null) Snap.IsAllenHeath = false;
      Snap.LatencyMs = (State.FirstReplyAt ?? Date.now()) - Session.StartedAt;
      return { Reachable: true, Snapshot: Snap };
    },
    OnError: (Message) => ({
      Reachable: false,
      Error: Message,
      Refused: Message.includes('ECONNREFUSED') || Message.includes('ECONNRESET'),
    }),
    OnClose: (Session) => {
      if (Snap.IsAllenHeath) {
        Snap.LatencyMs = (State.FirstReplyAt ?? Date.now()) - Session.StartedAt;
        return { Reachable: true, Snapshot: Snap };
      }
      return { Reachable: false, Error: 'Connection closed before any reply', Refused: false };
    },
  });
}

// --- Action session ----------------------------------------------------------

interface AhActionPlan {
  // Sent once, after the console has proved it is listening (dLive/Avantis).
  Command: Buffer;
  // dLive/Avantis: name of this input (0-based note) is asked first, so a
  // console that is not answering on the base channel is never sent the command.
  PreflightNote: number | null;
  // dLive input mute: read the mute back after the command.
  ConfirmMuteNote: number | null;
}

type AhActionOutcome =
  { Sent: true; Name: string | null; Muted: boolean | null } | { Sent: false; Error: string };

export function SendConsoleAction(Config: AhConfig, Plan: AhActionPlan): Promise<AhActionOutcome> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const N = Config.BaseChannel;
  const Parser = new MidiStreamParser();
  let Phase: 'preflight' | 'confirm' | 'done' = 'preflight';
  let Name: string | null = null;

  const SendCommand = (Session: TcpSession<AhActionOutcome>): void => {
    const Bytes =
      Plan.ConfirmMuteNote == null
        ? Plan.Command
        : Buffer.concat([Plan.Command, DliveMuteRequest(N, Plan.ConfirmMuteNote)]);
    Phase = Plan.ConfirmMuteNote == null ? 'done' : 'confirm';
    Session.Socket.write(Bytes, (Err) => {
      if (Err) Session.Finish({ Sent: false, Error: ErrorMessage(Err) });
      else if (Phase === 'done') Session.Finish({ Sent: true, Name, Muted: null });
    });
  };

  return RunTcpSession<AhActionOutcome>({
    Address: Config.Address,
    Port: Config.Port,
    IdleMs: BudgetMs,
    DeadlineMs: BudgetMs,
    NoDelay: true,
    OnConnect: (Session) => {
      if (Plan.PreflightNote == null) {
        SendCommand(Session);
        return;
      }
      Session.Socket.write(NameRequest(N, Plan.PreflightNote));
    },
    OnData: (Chunk, Session) => {
      for (const Event of Parser.Feed(Chunk)) {
        if (Phase === 'preflight' && Event.Type === 'sysex') {
          const Reply = ParseNameReply(Event.Data);
          if (!Reply || Reply.MidiChannel !== N || Reply.Note !== Plan.PreflightNote) continue;
          Name = Reply.Name || null;
          SendCommand(Session);
        } else if (
          Phase === 'confirm' &&
          Event.Type === 'note' &&
          Event.Velocity !== 0 &&
          Event.Channel === N &&
          Event.Note === Plan.ConfirmMuteNote
        ) {
          Session.Finish({ Sent: true, Name, Muted: Event.Velocity >= 0x40 });
          return;
        }
      }
    },
    OnTimeout: () =>
      Phase === 'preflight'
        ? {
            Sent: false,
            Error: `The console did not answer on MIDI channel ${N + 1} within ${BudgetMs}ms, so nothing was sent. Check the console family and base MIDI channel.`,
          }
        : // Sent; the read-back did not arrive in time.
          { Sent: true, Name, Muted: null },
    OnError: (Message) =>
      Phase === 'preflight'
        ? { Sent: false, Error: `${Message}. Nothing was sent.` }
        : { Sent: false, Error: `${Message}. The command may not have reached the console.` },
    OnClose: () =>
      Phase === 'preflight'
        ? { Sent: false, Error: 'The console closed the connection, so nothing was sent.' }
        : { Sent: true, Name, Muted: null },
  });
}
