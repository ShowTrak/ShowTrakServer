// Remote Desktop: from compressed frames to a picture on the screen.
//
// Frames go into a WebCodecs decoder as they come, and what comes out goes to the page
// (remote-desktop-picture). Every frame is accounted for (FrameLedger), whatever became
// of it, because the client waits for that before it sends more.
import type { RemoteDesktopFramePush, RemoteDesktopStreamConfig } from '@showtrak/protocol';
import type { Box, Size } from './remote-desktop-geometry';
import { DecoderChoice, FrameLedger } from './remote-desktop-frames';
import {
  CanvasOutput,
  VideoOutput,
  type PictureHooks,
  type PictureOutput,
} from './remote-desktop-picture';

// A decoder may hold frames back until it has seen more, and the client may be
// waiting for just those frames to be acknowledged before it sends more. After
// this long they count as dealt with; they are still drawn if they do come.
const OVERDUE_MS = 400;
// The least time between two requests for a frame decoding can start from.
const KEY_FRAME_WAIT_MS = 1000;

export interface PlayerHooks {
  /** This frame, and every one before it, has been drawn or (`Dropped` of them) thrown away. */
  Acknowledge(Seq: number, Dropped: number): void;
  RequestKeyFrame(): void;
  /** The first picture of this player is on the canvas. */
  OnFirstPicture(): void;
  /** Where the picture now lies in the pane, in this screen's own pixels. */
  OnPlaced(Picture: Box): void;
  /** No decoder on this computer manages the stream: nothing more will come. */
  OnFailed(): void;
  OnError?(Err: unknown): void;
}

type Item =
  | { Config: RemoteDesktopStreamConfig }
  | { Frame: Pick<RemoteDesktopFramePush, 'Seq' | 'Key' | 'Data'> };

/** What the player shows its pictures in: one of the two, the other is not used. */
export interface PlayerElements {
  Video: HTMLVideoElement;
  Canvas: HTMLCanvasElement;
}

// Found out once, for every session of this page.
let VideoIsUseless = false;

export class RemoteDesktopPlayer {
  private readonly Ledger = new FrameLedger();
  private readonly Choice = new DecoderChoice();
  private Config: RemoteDesktopStreamConfig | null = null;
  private Decoder: VideoDecoder | null = null;
  /** Frames before one that decoding can start from are of no use. */
  private NeedKey = true;
  private AskedForKeyAt = -Infinity;
  private KeyFrameTimer: ReturnType<typeof setTimeout> | null = null;
  private DecodedSome = false;

  private Queue: Item[] = [];
  private Working = false;
  private InDecoder = new Set<number>();
  private OverdueTimer: ReturnType<typeof setTimeout> | null = null;

  private Output: PictureOutput;
  private Pane: Size = { Width: 0, Height: 0 };
  private Shown = false;
  /** Nothing more goes in, and nothing is acknowledged. */
  private Closed = false;

  constructor(
    private readonly Elements: PlayerElements,
    private readonly Hooks: PlayerHooks
  ) {
    this.Output = this.CreateOutput();
  }

  /** The stream, from its next frame on. */
  Configure(Config: RemoteDesktopStreamConfig): void {
    this.Enqueue({ Config });
  }

  Push(Frame: Pick<RemoteDesktopFramePush, 'Seq' | 'Key' | 'Data'>): void {
    if (this.Closed) return;
    this.Ledger.Arrived(Frame.Seq);
    this.Enqueue({ Frame });
  }

  /** The pane has this many of the screen's own pixels now. */
  Resize(Pane: Size): void {
    this.Pane = Pane;
    if (!this.Closed) this.Output.Resize(Pane);
  }

  /** The window cannot be seen (any more). */
  Unseen(): void {
    this.Output.Unseen();
  }

  /** Everything is let go: decoder, picture, timers and the frame request. */
  Close(): void {
    this.Closed = true;
    this.Queue = [];
    if (this.OverdueTimer) clearTimeout(this.OverdueTimer);
    this.OverdueTimer = null;
    if (this.KeyFrameTimer) clearTimeout(this.KeyFrameTimer);
    this.KeyFrameTimer = null;
    this.CloseDecoder();
    this.Output.Close();
  }

  // --- In ------------------------------------------------------------------

  private Enqueue(Item: Item): void {
    if (this.Closed) return;
    this.Queue.push(Item);
    if (this.Working) return;
    this.Working = true;
    this.Work()
      .catch((Err: unknown) => this.Failed(Err))
      .finally(() => {
        this.Working = false;
      });
  }

  // One at a time and in order: choosing a decoder takes a moment, and the
  // frames that come meanwhile belong to the stream being chosen for.
  private async Work(): Promise<void> {
    while (this.Queue.length && !this.Closed) {
      const Next = this.Queue.shift()!;
      if ('Config' in Next) {
        this.Config = Next.Config;
        this.NeedKey = true;
        // The one that is running finishes what it was given first.
        await this.Prepare();
      } else {
        if (!this.Decoder && Next.Frame.Key) await this.Prepare();
        if (!this.Closed) this.Decode(Next.Frame);
      }
    }
  }

  /** Get a decoder ready for the stream as it is now. */
  private async Prepare(): Promise<void> {
    const Stream = this.Config;
    while (Stream && !this.Closed) {
      const Kind = this.Choice.Kind;
      if (!Kind) return;
      const Config: VideoDecoderConfig = {
        codec: Stream.codec,
        codedWidth: Stream.width,
        codedHeight: Stream.height,
        hardwareAcceleration: Kind,
        optimizeForLatency: true,
      };
      const { supported: Supported } = await VideoDecoder.isConfigSupported(Config).catch(() => ({
        supported: false,
      }));
      if (this.Closed) return;
      if (Supported) {
        try {
          if (!this.Decoder || this.Decoder.state === 'closed') this.Decoder = this.CreateDecoder();
          this.Decoder.configure(Config);
          return;
        } catch (Err) {
          this.Hooks.OnError?.(Err);
          this.CloseDecoder();
        }
      }
      this.NextKind(false);
    }
  }

  private CreateDecoder(): VideoDecoder {
    const Created: VideoDecoder = new VideoDecoder({
      output: (Frame) => {
        if (this.Closed || this.Decoder !== Created) Frame.close();
        else this.Decoded(Frame);
      },
      error: (Err) => {
        if (!this.Closed && this.Decoder === Created) this.Failed(Err);
      },
    });
    this.DecodedSome = false;
    return Created;
  }

  private Decode(Frame: Pick<RemoteDesktopFramePush, 'Seq' | 'Key' | 'Data'>): void {
    if (!this.Decoder || (this.NeedKey && !Frame.Key)) {
      this.Settle(Frame.Seq);
      if (this.Choice.Kind) this.AskForKeyFrame();
      return;
    }
    try {
      this.InDecoder.add(Frame.Seq);
      this.Decoder.decode(
        new EncodedVideoChunk({
          type: Frame.Key ? 'key' : 'delta',
          // The frame's own number rather than the client's clock: it is how
          // the picture that comes out is known again.
          timestamp: Frame.Seq * 1000,
          data: Frame.Data,
        })
      );
      this.NeedKey = false;
      this.WatchOverdue();
    } catch (Err) {
      this.Failed(Err);
    }
  }

  // --- Out -----------------------------------------------------------------

  private Decoded(Frame: VideoFrame): void {
    const Seq = Math.round(Frame.timestamp / 1000);
    this.DecodedSome = true;
    // Frames come out in order: any before this one that is still in there
    // is not coming.
    for (const Each of this.InDecoder) if (Each < Seq) this.LeftDecoder(Each);
    this.InDecoder.delete(Seq);
    this.Output.Show(Frame, Seq);
  }

  private CreateOutput(): PictureOutput {
    const Hooks: PictureHooks = {
      Settle: (Seq, Drawn) => this.Settle(Seq, Drawn),
      OnPlaced: (Picture) => this.Hooks.OnPlaced(Picture),
      OnFirstPicture: () => {
        if (!this.Shown) this.Hooks.OnFirstPicture();
        this.Shown = true;
      },
      OnUseless: (Err) => this.UseCanvas(Err),
    };
    const { Video, Canvas } = this.Elements;
    const UseVideo = VideoOutput.IsPossible && !VideoIsUseless;
    Video.hidden = !UseVideo;
    Canvas.hidden = UseVideo;
    return UseVideo ? new VideoOutput(Video, Hooks) : new CanvasOutput(Canvas, Hooks);
  }

  private UseCanvas(Err: unknown): void {
    if (this.Closed) return;
    VideoIsUseless = true;
    this.Hooks.OnError?.(Err);
    this.Output.Close();
    this.Output = this.CreateOutput();
    this.Output.Resize(this.Pane);
    // The picture may be standing still: this brings it once more.
    this.Hooks.RequestKeyFrame();
  }

  // --- Accounting ------------------------------------------------------------

  private Settle(Seq: number, Drawn = false): void {
    if (this.Closed) return;
    const Upto = this.Ledger.Settled(Seq, Drawn);
    if (Upto) this.Hooks.Acknowledge(Upto.Seq, Upto.Dropped);
  }

  private LeftDecoder(Seq: number): void {
    this.InDecoder.delete(Seq);
    this.Settle(Seq);
  }

  private WatchOverdue(): void {
    if (this.OverdueTimer) return;
    const Watched = [...this.InDecoder];
    this.OverdueTimer = setTimeout(() => {
      this.OverdueTimer = null;
      for (const Seq of Watched) if (this.InDecoder.has(Seq)) this.Settle(Seq);
      const Unsettled = new Set(this.Ledger.Unsettled());
      if ([...this.InDecoder].some((Seq) => Unsettled.has(Seq))) this.WatchOverdue();
    }, OVERDUE_MS);
  }

  // --- When it goes wrong ------------------------------------------------------

  private AskForKeyFrame(): void {
    if (this.KeyFrameTimer) return;
    const Wait = this.AskedForKeyAt + KEY_FRAME_WAIT_MS - performance.now();
    if (Wait > 0) {
      // Asked again later rather than not at all: a client whose picture is
      // still sends nothing that would bring this up again.
      this.KeyFrameTimer = setTimeout(() => {
        this.KeyFrameTimer = null;
        this.AskedForKeyAt = -Infinity;
        if (this.NeedKey) this.AskForKeyFrame();
      }, Wait);
      return;
    }
    this.AskedForKeyAt = performance.now();
    this.Hooks.RequestKeyFrame();
  }

  private NextKind(ShownSomething: boolean): void {
    this.Choice.Failed(ShownSomething, performance.now());
    if (!this.Choice.Kind) this.Hooks.OnFailed();
  }

  /** The decoder gave up: a new one, from the next frame that can start it. */
  private Failed(Err: unknown): void {
    if (this.Closed) return;
    this.Hooks.OnError?.(Err);
    const ShownSomething = this.DecodedSome;
    this.CloseDecoder();
    for (const Seq of [...this.InDecoder]) this.LeftDecoder(Seq);
    this.NeedKey = true;
    this.NextKind(ShownSomething);
    if (this.Choice.Kind) this.AskForKeyFrame();
  }

  private CloseDecoder(): void {
    const { Decoder } = this;
    this.Decoder = null;
    if (!Decoder || Decoder.state === 'closed') return;
    try {
      Decoder.close();
    } catch (Err) {
      this.Hooks.OnError?.(Err);
    }
  }
}
