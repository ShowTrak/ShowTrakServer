// RemoteDesktopManager
// The server half of Remote Desktop: one monitor of a client, live, in this
// server's desktop window (Client 3.32.1+). The client compresses the picture and
// the window draws it; what lies between the two is relayed here.
//
// Built as the Live Terminal is (see TerminalManager), and held to the same
// rules, because everything on the client's screen and everything typed cross the
// wire:
//
//   - only when the feature is on in Settings, the client said it can, and its
//     connection is encrypted and proven to be the client's;
//   - one session per client; opening another ends the first, which is also how
//     another monitor is shown;
//   - a session ends with the client's main connection, with the window that opened
//     it, and when the feature is switched off.
//
// What is different is that the picture has a connection of its own (./endpoint,
// ./stream), so that a large frame on a slow link cannot hold the client's pings
// up. A one-time token ties it to the session (./tokens). It is loaded on first
// use: a server nobody uses this on holds a few maps and nothing else.
//
// The small pictures of the wall are asked for over the main connection (./wall).
//
// Opening and closing, and control taken and let go, are recorded in the audit
// log. What was on the screen, what was typed and the token are recorded nowhere.
import { randomUUID } from 'crypto';
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import type { WebSocket } from 'ws';

import type {
  ClientRemoteDesktopView,
  RemoteDesktopAttention,
  RemoteDesktopAvailability,
  RemoteDesktopControlBlock,
  RemoteDesktopExitPush,
  RemoteDesktopInputEvent,
  RemoteDesktopOpenResult,
  RemoteDesktopQuality,
  RemoteDesktopSessionView,
  RemoteDesktopStillResult,
  RemoteDesktopTakenOver,
  Result,
} from '@showtrak/protocol';
import {
  DescribeRemoteDesktopBlock,
  GetRemoteDesktopBlockReason,
  REMOTE_DESKTOP_SETTING_KEY,
} from '../../common/remote-desktop';
import { ClientDisplayName } from '../AuditLog/status';
import { CurrentAuditSource } from '../AuditLog/source';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ClientManager } from '../ClientManager';
import type { Client } from '../ClientManager/client';
import { CreateLogger } from '../Logger';
import { CreateTokenStore, TOKEN_LIFETIME_MS } from '../SecureTransport/stream-tokens';
import { Manager as SettingsManager } from '../SettingsManager';
import { Manager as SocketValidation } from '../SocketValidation';
import { Fail, Ok } from '../Utils';
import { RecordClosed, RecordControl, RecordOpened } from './audit';
import type { StreamEndpoint } from './endpoint';
import { AskClient, ResolveDisplay } from './request';
import type { Offer, RemoteDesktopSink, RemoteDesktopSocket, Session } from './session';
import { CreateWallScheduler, type WallRequest, type WallSink } from './wall';

const Logger = CreateLogger('RemoteDesktop');

// How long a client gets to say whether it will try.
const OPEN_TIMEOUT_MS = 10_000;
// Then its picture source has as long as the token lives to connect, and this long
// after that to send its first picture.
const FIRST_FRAME_TIMEOUT_MS = 20_000;
// A stream that was cut off: the client says why on its main connection, if it is
// still there, and gets this long to.
const LOST_STREAM_GRACE_MS = 2000;
const STILL_TIMEOUT_MS = 10_000;
const DEFAULT_QUALITY: RemoteDesktopQuality = 'balanced';

export type { RemoteDesktopSink, RemoteDesktopSocket } from './session';

// What each client's live connection last said it offers: a proven one, which is
// the offer in force and the only connection anything is ever asked on.
const Offers = new Map<string, Offer>();
// And what a connection that is not proven said, kept apart so that it can neither
// take a proven connection's offer over nor withdraw it (as in TerminalManager).
const UnprovenOffers = new Map<string, Offer>();
const Sessions = new Map<string, Session>();
// One session per client.
const SessionByClient = new Map<string, string>();
// Clients that are shown in a window of their own (main/remote-desktop-popout).
const PoppedOut = new Set<string>();
// What each client's link carried in its last session: where `auto` starts the next.
const LinkKbps = new Map<string, number>();
const Tokens = CreateTokenStore();
let Endpoint: StreamEndpoint | null = null;

async function FeatureEnabled(): Promise<boolean> {
  // On unless switched off: a setting that cannot be read is not a "no".
  return (await SettingsManager.GetValue(REMOTE_DESKTOP_SETTING_KEY)) !== false;
}

const IsProven = ({ Socket }: Offer): boolean => Socket.Proven && !Socket.Blocked;

function ToView(UUID: string): ClientRemoteDesktopView | null {
  const Offer = Offers.get(UUID) || UnprovenOffers.get(UUID);
  if (!Offer) return null;
  const { Availability } = Offer;
  // Whatever the client says, a connection that is not encrypted, or not proven to
  // be the client's, shows nothing. 'unencrypted' is then all that is in the way.
  const Available = Availability.Available && IsProven(Offer);
  const Reason = Availability.Reason === 'disabled' ? 'client-disabled' : Availability.Reason;
  return {
    Available,
    Reason: Available ? null : Availability.Available ? 'unencrypted' : Reason || 'unsupported',
    Control: Available && Availability.Control,
    ControlReason: Available ? (Availability.ControlReason ?? null) : null,
    SecureDesktop: Available ? (Availability.SecureDesktop ?? null) : null,
    Active: SessionByClient.has(UUID),
    ...(PoppedOut.has(UUID) ? { Popout: true } : {}),
  };
}

function PublishView(UUID: string): void {
  const Offer = Offers.get(UUID);
  // What any other connection says may be another machine's, in the client's name.
  const Remember = !!Offer && IsProven(Offer);
  ClientManager.SetRemoteDesktop(UUID, ToView(UUID), Remember).catch((Err: unknown) =>
    Logger.error('Failed to record Remote Desktop availability:', Err)
  );
}

/** The client and its connection in force, or why its screen cannot be shown. */
async function Reach(UUID: string): Promise<Result<{ Client: Client; Offer: Offer }>> {
  const [Err, Client] = await ClientManager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Client) return Fail('Client not found.');
  const Blocked = GetRemoteDesktopBlockReason(
    {
      Online: Client.Online,
      Integrated: Client.Integrated,
      RemoteDesktop: ToView(UUID),
      EncryptionKeyChange: Client.EncryptionKeyChange,
    },
    await FeatureEnabled()
  );
  if (Blocked) return Fail(DescribeRemoteDesktopBlock(Blocked));
  const Offer = Offers.get(UUID);
  if (!Offer || !Offer.Socket.connected) return Fail(DescribeRemoteDesktopBlock('offline'));
  return Ok({ Client, Offer });
}

function SetDeadline(Entry: Session, Ms: number, Why: string): void {
  if (Entry.Deadline) clearTimeout(Entry.Deadline);
  Entry.Deadline = setTimeout(
    () => void End(Entry, { Reason: 'failed', Error: Why }, { TellClient: true }),
    Ms
  );
  Entry.Deadline.unref();
}

function ClearDeadline(Entry: Session): void {
  if (Entry.Deadline) clearTimeout(Entry.Deadline);
  Entry.Deadline = null;
}

// Forget a session and tell whoever opened it. `TellClient` when the client has
// not ended it itself. Resolves once the end is in the audit log.
function End(
  Entry: Session,
  Info: { Reason: string; Error?: string | null },
  { TellClient }: { TellClient: boolean }
): Promise<void> {
  if (Sessions.get(Entry.ID) !== Entry) return Promise.resolve();
  Sessions.delete(Entry.ID);
  if (SessionByClient.get(Entry.UUID) === Entry.ID) SessionByClient.delete(Entry.UUID);
  Tokens.Revoke(Entry.ID);
  ClearDeadline(Entry);
  const Kbps = Entry.Stream?.LinkKbps() ?? null;
  if (Kbps !== null) LinkKbps.set(Entry.UUID, Kbps);
  Entry.Stream?.Stop();
  if (!Entry.Stream) Entry.Connection?.terminate();
  if (TellClient && Entry.Socket.connected) {
    try {
      Entry.Socket.emit('RemoteDesktopClose', Entry.ID);
    } catch (Err) {
      Logger.warn('Failed to tell a client to end its Remote Desktop session:', Err);
    }
  }
  const Exit: RemoteDesktopExitPush = {
    SessionID: Entry.ID,
    Reason: Info.Reason,
    Error: Info.Error ?? null,
  };
  const Line = `Remote Desktop session: ${Entry.Report.Line(Entry, Exit, performance.now())}`;
  if (Exit.Error) Logger.warn(Line);
  else Logger.log(Line);
  try {
    Entry.Sink.Exit(Exit);
  } catch {
    // The window that opened it has gone; there is nobody to tell.
  }
  PublishView(Entry.UUID);
  return Entry.Recorded ? RecordClosed(Entry, Exit) : Promise.resolve();
}

function EndByReason(Entry: Session, Reason: string): Promise<void> {
  return End(Entry, { Reason }, { TellClient: true });
}

function Owned(SessionID: unknown, Owner: string): Session | null {
  const Entry = typeof SessionID === 'string' ? Sessions.get(SessionID) : undefined;
  return Entry && Entry.Owner === Owner ? Entry : null;
}

// To the window. One that is gone without having said so ends the session.
function Deliver(Entry: Session, Push: (Sink: RemoteDesktopSink) => void): void {
  if (Sessions.get(Entry.ID) !== Entry) return;
  try {
    Push(Entry.Sink);
  } catch {
    void EndByReason(Entry, 'window-closed');
  }
}

function ToSessionView(
  Entry: Session,
  Offered: RemoteDesktopAvailability
): RemoteDesktopSessionView {
  return {
    SessionID: Entry.ID,
    UUID: Entry.UUID,
    ScreenNumber: Entry.ScreenNumber,
    Quality: Entry.Quality,
    Control: Offered.Control,
    ControlReason: Offered.ControlReason ?? null,
    SecureDesktop: Offered.SecureDesktop ?? null,
  };
}

function TellControl(Entry: Session, On: boolean, Reason: RemoteDesktopControlBlock | null): void {
  Deliver(Entry, (Sink) => Sink.Event({ SessionID: Entry.ID, Type: 'control', On, Reason }));
}

// The client said whether it is replaying input.
function OnControl(Entry: Session, On: boolean, Reason: RemoteDesktopControlBlock | null): void {
  // Control nobody asked for is not control: a source that claims it is told no.
  if (On && !Entry.WantsControl) {
    Entry.Stream?.Control(false);
    return;
  }
  // The answer to letting go, late: control has been asked for again since. The answer
  // to that is on its way, and the window waits for it.
  if (!On && !Reason && Entry.WantsControl) {
    Entry.InControl = false;
    return;
  }
  // Refused, or withdrawn at the client. Asking again is up to the operator.
  if (!On && Reason) Entry.WantsControl = false;
  const Was = Entry.InControl;
  Entry.InControl = On;
  if (On && !Entry.ControlRecorded) {
    Entry.ControlRecorded = true;
    Entry.ControlTaken = true;
    void RecordControl(Entry, true);
  } else if (!On && Was && Entry.ControlRecorded && !Entry.WantsControl) {
    Entry.ControlRecorded = false;
    void RecordControl(Entry, false);
  }
  TellControl(Entry, On, Reason);
}

// Both are here, the window that knows of the session and the connection with its
// picture: put them together.
function StartStream(Entry: Session): void {
  const { Connection } = Entry;
  if (!Connection || !Entry.Ready || Entry.Stream || Sessions.get(Entry.ID) !== Entry) return;
  if (Connection.readyState !== Connection.OPEN) return StreamLost(Entry);
  const { CreateStream } = require('./stream') as typeof import('./stream');
  SetDeadline(Entry, FIRST_FRAME_TIMEOUT_MS, 'No picture came from the client.');
  Entry.Stream = CreateStream(
    Connection,
    { Quality: Entry.Quality, Preset: Entry.StartPreset, Report: Entry.Report },
    {
      Frame(Frame) {
        // A picture starts with a key frame: before one there is nothing to see.
        if (Entry.Deadline && Frame.Key) ClearDeadline(Entry);
        if (Entry.NeedsKeyFrame && !Frame.Key) return void Entry.Stream?.Ack(Frame.Seq);
        Entry.NeedsKeyFrame = false;
        Deliver(Entry, (Sink) =>
          Sink.Frame({
            SessionID: Entry.ID,
            Seq: Frame.Seq,
            Key: Frame.Key,
            Timestamp: Frame.Timestamp,
            Data: Frame.Data,
          })
        );
      },
      Event(Event) {
        Entry.Said.set(Event.Type, Event);
        Deliver(Entry, (Sink) => Sink.Event({ SessionID: Entry.ID, ...Event }));
      },
      Control: (On, Reason) => OnControl(Entry, On, Reason),
      End(Info) {
        if (Info) void End(Entry, Info, { TellClient: true });
        else StreamLost(Entry);
      },
    }
  );
  // Asked for while the connection was still being made.
  if (Entry.WantsControl) Entry.Stream.Control(true);
  Entry.Stream.SetAttention(Entry.Attention);
  Connection.resume();
}

// Cut off without a word. The client's own account of it is better than ours.
function StreamLost(Entry: Session): void {
  if (Sessions.get(Entry.ID) !== Entry) return;
  Entry.InControl = false;
  SetDeadline(Entry, LOST_STREAM_GRACE_MS, 'The connection was lost.');
}

function AttachStream(SessionID: string, Connection: WebSocket): void {
  // Before anything can go wrong on it: an error nobody listens for would end the
  // whole server.
  Connection.on('error', () => {});
  const Entry = Sessions.get(SessionID);
  if (!Entry || Entry.Connection || !Entry.Socket.connected) {
    Connection.terminate();
    return;
  }
  Entry.Connection = Connection;
  Connection.pause();
  StartStream(Entry);
}

const Wall = CreateWallScheduler({
  async Resolve(UUID, ScreenNumber) {
    const [Err, Found] = await Reach(UUID);
    if (Err || !Found) return Fail(Err || 'Client not found.');
    return ResolveDisplay(Found.Client, ScreenNumber);
  },
  async Fetch(UUID, Still) {
    const Socket = Offers.get(UUID)?.Socket;
    if (!Socket || !Socket.connected) {
      return { Ok: false, Error: DescribeRemoteDesktopBlock('offline') };
    }
    const Late = { Ok: false as const, Error: 'The client did not answer in time.' };
    return SocketValidation.RemoteDesktopStillResult(
      await AskClient<RemoteDesktopStillResult>(
        (Done) => Socket.timeout(STILL_TIMEOUT_MS).emit('RemoteDesktopStill', Still, Done),
        Late
      )
    );
  },
});

// The setting changed: switching the feature off ends what is open.
BroadcastManager.on('RemoteDesktopSettingChanged', () => {
  Wall.NudgeAll();
  FeatureEnabled()
    .then((Enabled) => {
      if (Enabled) return;
      for (const Entry of [...Sessions.values()]) void EndByReason(Entry, 'feature-disabled');
    })
    .catch((Err: unknown) => Logger.error('Failed to apply the Remote Desktop setting:', Err));
});

// A client that was removed is told to leave, but nobody may control it for as long
// as it takes to do so, or if it does not.
BroadcastManager.on('ClientDeleted', (UUID: string) => {
  const Entry = Sessions.get(SessionByClient.get(UUID) || '');
  if (Entry) void EndByReason(Entry, 'client-removed');
});

// Another show was opened: the same for a client that is not in it.
async function EndUnlessKnown(Entry: Session): Promise<void> {
  const [, Client] = await ClientManager.Get(Entry.UUID);
  if (!Client) await EndByReason(Entry, 'client-removed');
}

// The client list was loaded again: its entries have not heard what the clients
// already connected offer. Sent once each client is shown as online again, or this
// would announce it as gone.
BroadcastManager.on('ClientConnectionsRestored', () => {
  for (const UUID of new Set([...Offers.keys(), ...UnprovenOffers.keys()])) PublishView(UUID);
  for (const Entry of [...Sessions.values()]) {
    EndUnlessKnown(Entry).catch((Err: unknown) =>
      Logger.error('Failed to look up the client of a Remote Desktop session:', Err)
    );
  }
  Wall.NudgeAll();
});

export const Manager = {
  // --- From a client's socket ------------------------------------------------

  /** A client said what it offers on this connection. */
  SetAvailability(Socket: RemoteDesktopSocket, Availability: RemoteDesktopAvailability): void {
    (Socket.Proven ? Offers : UnprovenOffers).set(Socket.UUID, { Socket, Availability });
    const Entry = Sessions.get(SessionByClient.get(Socket.UUID) || '');
    // A client that withdraws the offer has already ended the session; this is for
    // the one that could not say so.
    if (!Availability.Available && Entry && Entry.Socket === Socket) {
      const { Reason } = Availability;
      void EndByReason(
        Entry,
        Reason === 'disabled' || Reason === 'permission' ? Reason : 'client-disconnected'
      );
    }
    PublishView(Socket.UUID);
    Wall.Nudge(Socket.UUID);
  },

  /** A client said a session is over. */
  HandleExit(
    Socket: RemoteDesktopSocket,
    SessionID: string,
    Info: { Reason: string; Error: string | null }
  ): void {
    const Entry = Sessions.get(SessionID);
    if (!Entry || Entry.Socket !== Socket) return;
    void End(Entry, Info, { TellClient: false });
  },

  /** A client's main connection closed. Its session goes with it. */
  HandleDisconnect(Socket: RemoteDesktopSocket): void {
    for (const Entry of [...Sessions.values()]) {
      if (Entry.Socket !== Socket) continue;
      void End(Entry, { Reason: 'client-disconnected' }, { TellClient: false });
    }
    let Said = false;
    for (const Held of [Offers, UnprovenOffers]) {
      if (Held.get(Socket.UUID)?.Socket !== Socket) continue;
      Held.delete(Socket.UUID);
      Said = true;
    }
    if (Said) PublishView(Socket.UUID);
  },

  /** An upgrade request for the stream endpoint arrived at the HTTP server. */
  HandleUpgrade(Upgrade: IncomingMessage, Socket: Duplex, Head: Buffer): void {
    if (!Endpoint) {
      const { CreateStreamEndpoint } = require('./endpoint') as typeof import('./endpoint');
      Endpoint = CreateStreamEndpoint({ Claim: Tokens.Claim, Attach: AttachStream });
    }
    Endpoint.Handle(Upgrade, Socket, Head);
  },

  // --- From the operator -----------------------------------------------------

  /** Whether the feature is on in this server's settings. */
  IsEnabled: FeatureEnabled,

  async Open(
    UUID: string,
    Options: { ScreenNumber: number | null; Quality: RemoteDesktopQuality | null },
    Owner: string,
    Sink: RemoteDesktopSink
  ): Promise<Result<RemoteDesktopSessionView>> {
    const AskedAt = performance.now();
    const [ReachErr, Found] = await Reach(UUID);
    if (ReachErr || !Found) return Fail(ReachErr || 'Client not found.');
    const { Client } = Found;
    const { Socket, Availability } = Found.Offer;
    const [DisplayErr, Display] = ResolveDisplay(Client, Options.ScreenNumber);
    if (DisplayErr || !Display) return Fail(DisplayErr || 'That screen is not connected.');

    // Also one that is still opening: the operator picked another monitor.
    const Existing = Sessions.get(SessionByClient.get(UUID) || '');
    if (Existing) void EndByReason(Existing, 'replaced');

    const SessionID = `r${randomUUID().replace(/-/g, '')}`;
    const Quality = Options.Quality ?? DEFAULT_QUALITY;
    const { StartPreset: PresetFor } = require('./auto-quality') as typeof import('./auto-quality');
    const StartPreset = Quality === 'auto' ? PresetFor(LinkKbps.get(UUID) ?? null) : Quality;
    const { SessionReport } = require('./session-report') as typeof import('./session-report');
    // Registered before the client answers: its picture source can be here first.
    const Entry: Session = {
      ID: SessionID,
      UUID,
      Socket,
      Owner,
      Sink,
      Quality,
      Attention: 'active',
      StartPreset,
      Connection: null,
      Stream: null,
      Said: new Map(),
      NeedsKeyFrame: false,
      Ready: false,
      WantsControl: false,
      InControl: false,
      ControlRecorded: false,
      ControlTaken: false,
      Deadline: null,
      ScreenNumber: Display.ScreenNumber,
      StartedAt: Date.now(),
      ClientName: ClientDisplayName(Client),
      AuditSource: CurrentAuditSource(),
      Recorded: false,
      Report: new SessionReport(AskedAt),
    };
    Sessions.set(SessionID, Entry);
    SessionByClient.set(UUID, SessionID);

    const Token = Tokens.Issue(SessionID);
    const Answer = SocketValidation.RemoteDesktopOpenResult(
      await AskClient<RemoteDesktopOpenResult>(
        (Done) =>
          Socket.timeout(OPEN_TIMEOUT_MS).emit(
            'RemoteDesktopOpen',
            { SessionID, Token, Display, Preset: StartPreset },
            Done
          ),
        { Ok: false, Error: 'The client did not answer in time.' }
      )
    );

    // Ended while it was opening (the client dropped, the feature went off, another
    // monitor was picked).
    if (Sessions.get(SessionID) !== Entry) {
      return Fail('The session ended before it could be used.');
    }
    if (!Answer.Ok) {
      Sessions.delete(SessionID);
      if (SessionByClient.get(UUID) === SessionID) SessionByClient.delete(UUID);
      Tokens.Revoke(SessionID);
      Entry.Connection?.terminate();
      // One that answered late may have started anyway.
      if (Socket.connected) Socket.emit('RemoteDesktopClose', SessionID);
      Logger.warn(`Remote Desktop on ${UUID} did not open: ${Answer.Error}`);
      PublishView(UUID);
      return Fail(Answer.Error);
    }
    Entry.StartedAt = Date.now();
    Logger.log(`Remote Desktop session opened on ${UUID} (screen ${Entry.ScreenNumber})`);
    PublishView(UUID);
    Entry.Recorded = true;
    if (!Entry.Connection) {
      SetDeadline(Entry, TOKEN_LIFETIME_MS, 'No picture came from the client.');
    }
    await RecordOpened(Entry);
    // The window has been told of its end already, and would take this for a new one.
    if (Sessions.get(SessionID) !== Entry) {
      return Fail('The session ended before it could be used.');
    }
    // After this answer has gone to the window, so that it knows whose frames these
    // are when they come.
    setImmediate(() => {
      Entry.Ready = true;
      StartStream(Entry);
    });
    return Ok(ToSessionView(Entry, Availability));
  },

  /**
   * Go on with a client's open session in another window. The client notices nothing:
   * to it, the frames on their way are dealt with and a key frame is wanted. Null when
   * there is no session with a stream to go on with.
   */
  TakeOver(UUID: string, Owner: string, Sink: RemoteDesktopSink): RemoteDesktopTakenOver | null {
    const Entry = Sessions.get(SessionByClient.get(UUID) || '');
    const Offer = Offers.get(UUID);
    if (!Entry?.Stream || !Offer) return null;
    const Before = Entry.Sink;
    Entry.Owner = Owner;
    Entry.Sink = Sink;
    Entry.NeedsKeyFrame = true;
    try {
      Before.Exit({ SessionID: Entry.ID, Reason: 'moved', Error: null });
    } catch {
      // That window has gone; there is nobody to tell.
    }
    // After this answer has gone to the window, as in Open.
    setImmediate(() => {
      if (Entry.Owner !== Owner) return;
      for (const Event of Entry.Said.values()) {
        Deliver(Entry, (Window) => Window.Event({ SessionID: Entry.ID, ...Event }));
      }
      if (Entry.InControl) TellControl(Entry, true, null);
      Entry.Stream?.StartOver();
    });
    return { ...ToSessionView(Entry, Offer.Availability), InControl: Entry.WantsControl };
  },

  /** A client got a window of its own, or that has closed. */
  SetPoppedOut(UUID: string, Is: boolean): void {
    if (PoppedOut.has(UUID) === Is) return;
    if (Is) PoppedOut.add(UUID);
    else PoppedOut.delete(UUID);
    PublishView(UUID);
  },

  /** Whether a window is controlling a client now: its keys belong there. */
  IsControlling(Owner: string): boolean {
    for (const Entry of Sessions.values())
      if (Entry.Owner === Owner && Entry.InControl) return true;
    return false;
  },

  SetControl(SessionID: unknown, On: boolean, Owner: string): void {
    const Entry = Owned(SessionID, Owner);
    if (!Entry) return;
    const Offered = Offers.get(Entry.UUID)?.Availability;
    if (On && !Offered?.Control) {
      TellControl(Entry, false, Offered?.ControlReason ?? 'unsupported');
      return;
    }
    Entry.WantsControl = On;
    // Not another key from here on, whenever the client gets to hear of it.
    if (!On && Entry.InControl) OnControl(Entry, false, null);
    Entry.Stream?.Control(On);
  },

  SetQuality(SessionID: unknown, Quality: RemoteDesktopQuality, Owner: string): void {
    const Entry = Owned(SessionID, Owner);
    if (!Entry) return;
    Entry.Quality = Quality;
    Entry.Stream?.SetQuality(Quality);
  },

  SetAttention(SessionID: unknown, Attention: RemoteDesktopAttention, Owner: string): void {
    const Entry = Owned(SessionID, Owner);
    if (!Entry) return;
    Entry.Attention = Attention;
    Entry.Stream?.SetAttention(Attention);
  },

  Input(SessionID: unknown, Events: RemoteDesktopInputEvent[], Owner: string): void {
    const Entry = Owned(SessionID, Owner);
    if (Entry && Entry.InControl) Entry.Stream?.Input(Events);
  },

  SecureAttention(SessionID: unknown, Owner: string): void {
    const Entry = Owned(SessionID, Owner);
    if (Entry && Entry.InControl) Entry.Stream?.SecureAttention();
  },

  Ack(SessionID: unknown, Seq: number, Dropped: number, Owner: string): void {
    Owned(SessionID, Owner)?.Stream?.Ack(Seq, Dropped);
  },

  RequestKeyframe(SessionID: unknown, Owner: string): void {
    Owned(SessionID, Owner)?.Stream?.RequestKeyframe();
  },

  Close(SessionID: unknown, Owner: string): void {
    const Entry = Owned(SessionID, Owner);
    if (Entry) void EndByReason(Entry, 'closed');
  },

  // --- The wall ----------------------------------------------------------------

  /** What a window's wall shows now, in place of before. Null: nothing. */
  SetWall(Owner: string, Request: WallRequest | null, Sink: WallSink, Visible: boolean): void {
    Wall.Set(Owner, Request, Sink, Visible);
  },

  /** Whether that window can be seen. */
  SetWallVisible(Owner: string, Visible: boolean): void {
    Wall.SetVisible(Owner, Visible);
  },

  /** Whoever opened these has gone (a window closed or reloaded). */
  CloseOwnedBy(Owner: string): void {
    Wall.Set(Owner, null, () => {}, false);
    for (const Entry of [...Sessions.values()]) {
      if (Entry.Owner === Owner) void EndByReason(Entry, 'window-closed');
    }
  },

  /** The server is shutting down. Resolves once every end is in the audit log. */
  async CloseAll(): Promise<void> {
    Wall.Clear();
    await Promise.all([...Sessions.values()].map((Entry) => EndByReason(Entry, 'server-closed')));
  },

  // For tests.
  _reset(): void {
    for (const Entry of Sessions.values()) ClearDeadline(Entry);
    Offers.clear();
    UnprovenOffers.clear();
    Sessions.clear();
    SessionByClient.clear();
    PoppedOut.clear();
    Tokens.Clear();
    Wall.Clear();
  },
  _sessionCount(): number {
    return Sessions.size;
  },
  _wallIdle(): boolean {
    return Wall._idle();
  },
};
