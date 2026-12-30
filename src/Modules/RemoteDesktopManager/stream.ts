// One Remote Desktop stream connection: a client's picture source on one side
// (docs/remote-desktop.md in the shared protocol), a session on the other.
//
// It relays. Frames go out as they came in, one copy each, never decoded here.
// Around that it does what the pace of a session needs: it passes the window's
// acknowledgements on, measures what the link is doing, moves the preset when
// the quality is automatic, and notices a connection that has gone quiet.
//
// The far end is a client that proved who it is, and is still only a machine on
// the network: a message that is not what it says ends the session, and so does a
// source that sends far more than it was told to.
import type { WebSocket } from 'ws';

import type {
  RemoteDesktopAttention,
  RemoteDesktopControlBlock,
  RemoteDesktopInputEvent,
  RemoteDesktopPreset,
  RemoteDesktopQuality,
  RemoteDesktopSinkMessage,
  RemoteDesktopStreamConfig,
  RemoteDesktopStreamState,
} from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import {
  REMOTE_DESKTOP_MAX_TEXT_BYTES,
  RemoteDesktopFrame,
  RemoteDesktopSourceMessage,
} from '../SocketValidation/remote-desktop-payloads';
import { CreateAutoQuality, type AutoQuality } from './auto-quality';
import { CreateLinkMeter } from './link-meter';
import type { SessionReport } from './session-report';

const Logger = CreateLogger('RemoteDesktop');

const TICK_MS = 1000;
const PING_EVERY_TICKS = 5;
const SILENCE_MS = 15_000;
/** How long a connection that was told to stop has to close by itself. */
const CLOSE_GRACE_MS = 2000;
// A source has a dozen frames out at most (docs/remote-desktop.md, Pace). Several
// times that is one that does not keep to it, and every frame it sends would
// queue in this process and in the window.
const MAX_FRAMES_OUT = 64;
const MAX_BYTES_OUT = 64 * 1024 * 1024;
// A source says a few things a second beside its frames. Pings count too: each is
// answered, and the answers to one that never reads would pile up here.
const MAX_OTHERS_PER_TICK = 200;
// Pointer moves are left out while this much is still waiting to leave: a later
// one says the same thing, only newer.
const MOVES_WAIT_ABOVE_BYTES = 64 * 1024;

/** The most frames a second while a session is not being worked with; null: no limit. */
const RATE: Record<RemoteDesktopAttention, number | null> = {
  active: null,
  background: 5,
  hidden: 0.5,
};

export type StreamEvent =
  | { Type: 'config'; Config: RemoteDesktopStreamConfig }
  | { Type: 'state'; State: RemoteDesktopStreamState }
  | { Type: 'preset'; Preset: RemoteDesktopPreset; Quality: RemoteDesktopQuality }
  | { Type: 'stats'; Fps: number; Kbps: number; LatencyMs: number | null };

export interface StreamHooks {
  Frame(Frame: RemoteDesktopFrame): void;
  Event(Event: StreamEvent): void;
  Control(On: boolean, Reason: RemoteDesktopControlBlock | null): void;
  /** Over, and not by Stop: what the source said, or null when it was cut off. */
  End(Info: { Reason: string; Error: string | null } | null): void;
}

export interface StreamOptions {
  Quality: RemoteDesktopQuality;
  /** What the source was started with. */
  Preset: RemoteDesktopPreset;
  /** Told what the session is like. */
  Report: SessionReport;
}

export interface RemoteDesktopStream {
  /** The window has dealt with every frame up to this one, `Dropped` of them undrawn. */
  Ack(Seq: number, Dropped?: number): void;
  SetQuality(Quality: RemoteDesktopQuality): void;
  /** How closely the window is being watched: fewer frames for one that is not. */
  SetAttention(Attention: RemoteDesktopAttention): void;
  RequestKeyframe(): void;
  /** Another window draws it from here on, which has seen nothing of it yet. */
  StartOver(): void;
  Control(On: boolean): void;
  Input(Events: RemoteDesktopInputEvent[]): void;
  SecureAttention(): void;
  /** What the link was seen to carry, at the least, or null when nothing showed it. */
  LinkKbps(): number | null;
  /** End it: the source is told, and the connection closed. */
  Stop(): void;
}

const Clock = (): number => performance.now();

/** What one second came to. */
const EmptySecond = () => ({
  Frames: 0,
  Bytes: 0,
  /** Milliseconds the frames waited on their way here, and then to be drawn. */
  WaitedMs: 0,
  Drawn: 0,
  DrawMs: 0,
  /** Everything that is not a frame. */
  Others: 0,
  /** The source's own count. */
  Sent: 0,
  Skipped: 0,
});

class StreamRelay implements RemoteDesktopStream {
  private Over = false;
  private Configured = false;
  private Quality: RemoteDesktopQuality;
  private Preset: RemoteDesktopPreset;
  private Auto: AutoQuality | null;
  private Attention: RemoteDesktopAttention = 'active';

  private LastSeq = 0;
  private LastHeard = Clock();
  private Ticks = 0;
  private readonly Timer: NodeJS.Timeout;
  /** Frames the window has not acknowledged, oldest first. */
  private readonly Out: { Seq: number; At: number; Bytes: number; LateMs: number }[] = [];
  private BytesOut = 0;
  private readonly Link = CreateLinkMeter();
  private Second = EmptySecond();
  // The link's own round trip, and what a frame last took from screen to screen.
  private PingAt: number | null = null;
  private RoundTripMs: number | null = null;
  private EncodeMs = 0;
  private LatencyMs: number | null = null;

  constructor(
    private readonly Socket: WebSocket,
    private readonly Options: StreamOptions,
    private readonly Hooks: StreamHooks
  ) {
    this.Quality = Options.Quality;
    this.Preset = Options.Preset;
    this.Auto =
      this.Quality === 'auto' ? CreateAutoQuality(this.Preset, Clock(), { Starting: true }) : null;
    this.Timer = setInterval(() => this.Tick(), TICK_MS);
    Socket.on('message', (Data: Buffer, IsBinary: boolean) => this.Hear(Data, IsBinary));
    Socket.on('ping', () => {
      this.LastHeard = Clock();
      if (!this.Over) this.CountOther();
    });
    Socket.on('pong', () => this.HearPong());
    Socket.on('error', (Err: Error) => Logger.debug('Stream connection error:', Err.message));
    Socket.on('close', () => this.End(null));
    this.FollowQuality();
    this.Ping();
  }

  // --- From the window ---------------------------------------------------------

  Ack(Seq: number, Dropped = 0): void {
    if (this.Over || !Number.isInteger(Seq) || Seq > this.LastSeq) return;
    const Now = Clock();
    const { Report } = this.Options;
    const Before = this.WayMs();
    let Frames = 0;
    for (let First = this.Out[0]; First && First.Seq <= Seq; First = this.Out[0]) {
      this.Out.shift();
      this.BytesOut -= First.Bytes;
      this.Second.Drawn += 1;
      this.Second.DrawMs += Now - First.At;
      Report.Delay(Before + First.LateMs + Now - First.At);
      Frames += 1;
    }
    if (!Frames) return;
    Report.Settled(Frames, Math.min(Frames, Dropped), Now);
    this.Send({ type: 'ack', seq: Seq });
  }

  SetQuality(Next: RemoteDesktopQuality): void {
    if (this.Over || Next === this.Quality) return;
    this.Quality = Next;
    this.Auto = Next === 'auto' ? CreateAutoQuality(this.Preset, Clock()) : null;
    this.FollowQuality();
  }

  SetAttention(Next: RemoteDesktopAttention): void {
    if (this.Over || Next === this.Attention) return;
    this.Attention = Next;
    this.Send({ type: 'rate', fps: RATE[Next] });
  }

  RequestKeyframe(): void {
    if (!this.Over) this.Send({ type: 'keyframe' });
  }

  StartOver(): void {
    this.Ack(this.LastSeq);
    this.RequestKeyframe();
  }

  Control(On: boolean): void {
    if (!this.Over) this.Send({ type: 'control', on: On });
  }

  Input(Events: RemoteDesktopInputEvent[]): void {
    if (this.Over) return;
    const Now =
      this.Socket.bufferedAmount > MOVES_WAIT_ABOVE_BYTES
        ? Events.filter((Event) => Event.t !== 'm')
        : Events;
    if (Now.length) this.Send({ type: 'input', events: Now });
  }

  SecureAttention(): void {
    if (!this.Over) this.Send({ type: 'sas' });
  }

  LinkKbps(): number | null {
    return this.Link.AtLeastKbps();
  }

  Stop(): void {
    if (this.Over) return;
    this.Over = true;
    this.Send({ type: 'stop' });
    this.Close();
  }

  // --- To the source -------------------------------------------------------------

  private Send(Message: RemoteDesktopSinkMessage): void {
    if (this.Socket.readyState !== this.Socket.OPEN) return;
    this.Socket.send(JSON.stringify(Message), (Err) => {
      if (Err) Logger.debug('A stream message was not sent:', Err.message);
    });
  }

  private Ping(): void {
    if (this.Socket.readyState !== this.Socket.OPEN) return;
    this.PingAt = Clock();
    this.Socket.ping();
  }

  private TellPreset(): void {
    this.Options.Report.Quality(this.Quality, this.Preset, Clock());
    this.Hooks.Event({ Type: 'preset', Preset: this.Preset, Quality: this.Quality });
  }

  // What the client was asked to start with is not what is wanted when the operator
  // picked something else before the stream was there.
  private FollowQuality(): void {
    if (this.Quality !== 'auto' && this.Quality !== this.Preset) this.UsePreset(this.Quality);
    else this.TellPreset();
  }

  private UsePreset(Next: RemoteDesktopPreset): void {
    if (Next === this.Preset) return;
    this.Preset = Next;
    this.Send({ type: 'preset', preset: Next });
    this.TellPreset();
  }

  private Close(): void {
    clearInterval(this.Timer);
    const { Socket } = this;
    if (Socket.readyState === Socket.CLOSED) return;
    Socket.close(1000);
    const Cut = setTimeout(() => Socket.terminate(), CLOSE_GRACE_MS);
    Cut.unref();
    Socket.once('close', () => clearTimeout(Cut));
  }

  private End(Info: { Reason: string; Error: string | null } | null): void {
    if (this.Over) return;
    this.Over = true;
    if (Info) this.Send({ type: 'stop' });
    this.Close();
    this.Hooks.End(Info);
  }

  // What is wrong is for the log; the operator is told that something is.
  private Refuse(Why: string): void {
    Logger.warn('Ended a Remote Desktop stream:', Why);
    this.End({ Reason: 'failed', Error: 'The client sent something this server cannot use.' });
  }

  /** What every frame needs before it can be here: compressed, and brought over. */
  private WayMs(): number {
    return (this.RoundTripMs ?? 0) / 2 + this.EncodeMs;
  }

  // --- Once a second -------------------------------------------------------------

  private Tick(): void {
    const Now = Clock();
    if (Now - this.LastHeard >= SILENCE_MS) {
      this.Socket.terminate();
      this.End(null);
      return;
    }
    this.Ticks += 1;
    if (this.Ticks % PING_EVERY_TICKS === 0) this.Ping();
    const { Frames, Bytes, WaitedMs, Drawn, DrawMs, Sent, Skipped } = this.Second;
    this.Second = EmptySecond();
    const DelayMs = (Frames ? WaitedMs / Frames : 0) + (Drawn ? DrawMs / Drawn : 0);
    if (Frames) this.LatencyMs = Math.round(this.WayMs() + DelayMs);
    this.Options.Report.Second(Frames, Skipped);
    const ReceivedKbps = Math.round((Bytes * 8) / TICK_MS);
    this.Hooks.Event({
      Type: 'stats',
      Fps: Frames,
      Kbps: ReceivedKbps,
      LatencyMs: this.LatencyMs,
    });
    // A frame now and then says nothing about the link, and a window that cannot be seen
    // may be slow to answer. The quality stays what it was.
    if (!this.Auto || this.Attention === 'hidden') return;
    const Kbps = this.Link.Kbps();
    this.UsePreset(this.Auto.Sample({ At: Now, Sent, Skipped, DelayMs, ReceivedKbps, Kbps }));
  }

  // --- From the source -------------------------------------------------------------

  private Hear(Data: Buffer, IsBinary: boolean): void {
    if (this.Over) return;
    this.LastHeard = Clock();
    try {
      if (IsBinary) this.HearFrame(Data);
      else this.HearText(Data);
    } catch (Err) {
      this.Refuse(Err instanceof Error ? Err.message : String(Err));
    }
  }

  private HearPong(): void {
    this.LastHeard = Clock();
    if (this.PingAt === null) return;
    const Took = this.LastHeard - this.PingAt;
    this.PingAt = null;
    // The answer waits behind the frames already on their way, so the longer ones
    // measure those (which Link does) and not the link.
    this.RoundTripMs =
      this.RoundTripMs === null ? Took : Math.min(Took, this.RoundTripMs * 1.1 + 1);
  }

  private HearFrame(Message: Buffer): void {
    const Frame = RemoteDesktopFrame(Message);
    if (!Frame) return void this.CountOther();
    if (!this.Configured) return this.Refuse('a frame before any config');
    if (Frame.Seq <= this.LastSeq) return this.Refuse('frames out of order');
    this.LastSeq = Frame.Seq;
    const Now = Clock();
    this.Second.Frames += 1;
    this.Second.Bytes += Message.length;
    const LateMs = this.Link.Arrived(Frame.Timestamp, Now, Message.length);
    this.Second.WaitedMs += LateMs;
    this.Out.push({ Seq: Frame.Seq, At: Now, Bytes: Message.length, LateMs });
    this.BytesOut += Message.length;
    if (this.Out.length > MAX_FRAMES_OUT || this.BytesOut > MAX_BYTES_OUT) {
      return this.Refuse('far more frames than were acknowledged');
    }
    this.Hooks.Frame(Frame);
    if (this.Auto) this.UsePreset(this.Auto.Start(this.Link, Now));
  }

  /** One more message beside the frames. False when that was one too many. */
  private CountOther(): boolean {
    this.Second.Others += 1;
    if (this.Second.Others <= MAX_OTHERS_PER_TICK) return true;
    this.Refuse('too many messages');
    return false;
  }

  private HearText(Data: Buffer): void {
    if (Data.length > REMOTE_DESKTOP_MAX_TEXT_BYTES) return this.Refuse('too long a message');
    if (!this.CountOther()) return;
    const Message = RemoteDesktopSourceMessage(Data.toString('utf8'));
    switch (Message?.type) {
      case 'config':
        this.Configured = true;
        this.Link.Announced(Clock());
        return this.Hooks.Event({ Type: 'config', Config: Message });
      case 'state':
        return this.Hooks.Event({ Type: 'state', State: Message });
      case 'control':
        return this.Hooks.Control(Message.on, Message.reason ?? null);
      case 'stats':
        this.Second.Sent += Message.sent;
        this.Second.Skipped += Message.skipped;
        this.EncodeMs = Message.encodeMs;
        return;
      case 'bye':
        this.End({ Reason: Message.reason, Error: Message.error ?? null });
    }
  }
}

/** Put a picture source's connection and a session together. */
export function CreateStream(
  Socket: WebSocket,
  Options: StreamOptions,
  Hooks: StreamHooks
): RemoteDesktopStream {
  return new StreamRelay(Socket, Options, Hooks);
}
