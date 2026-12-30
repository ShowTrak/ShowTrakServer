// Remote Desktop: from compressed frames to a picture on a canvas.
//
// Frames go into a WebCodecs decoder as they come and out onto the canvas at
// most once per frame of this screen; while none come, nothing runs. Every
// frame is accounted for (FrameLedger), whatever became of it, because the
// client waits for that before it sends more.
//
// The last picture is kept decoded, so that a pane that changes size can be
// drawn again without asking the client for anything. That is one frame, and
// it goes when the player closes.
import type { RemoteDesktopFramePush, RemoteDesktopStreamConfig } from '@showtrak/protocol';
import { FitPicture, type Box, type Size } from './remote-desktop-geometry';
import { DecoderChoice, FrameLedger } from './remote-desktop-frames';
import { DrawsInSoftware, FrameCopier, IsKnownSoftware } from './remote-desktop-software';

// A decoder may hold frames back until it has seen more, and the client may be
// waiting for just those frames to be acknowledged before it sends more. After
// this long they count as dealt with; they are still drawn if they do come.
const OVERDUE_MS = 400;
// The least time between two requests for a frame decoding can start from.
const KEY_FRAME_WAIT_MS = 1000;
// After the first picture: how long a busy page may put off finding out whether it
// has a graphics card.
const LOOK_WITHIN_MS = 1000;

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

/** A picture that can be drawn, as often as need be, until it is closed. */
interface Drawable {
  Image: CanvasImageSource;
  Source: Size;
  Seq: number;
  Close(): void;
}

export class RemoteDesktopPlayer {
  private readonly Context: CanvasRenderingContext2D | null;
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

  /** Only on a computer without a graphics card (see remote-desktop-software). */
  private Copier: FrameCopier | null = null;
  private Copying = false;
  private ToCopy: { Frame: VideoFrame; Seq: number } | null = null;
  private Look = 0;

  /** The newest picture, drawn or waiting to be. */
  private Held: Drawable | null = null;
  private Raf = 0;
  private Pane: Size = { Width: 0, Height: 0 };
  private Picture: Box = { X: 0, Y: 0, Width: 0, Height: 0 };
  private Shown = false;
  /** Nothing more goes in, and nothing is acknowledged. */
  private Closed = false;

  constructor(
    private readonly Canvas: HTMLCanvasElement,
    private readonly Hooks: PlayerHooks
  ) {
    this.Context = Canvas.getContext('2d', { alpha: false });
    if (IsKnownSoftware()) this.Copier = new FrameCopier();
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
    // Drawn at once: changing a canvas's size empties it.
    if (this.Held) this.Draw();
  }

  /**
   * The window cannot be seen, so nothing is drawn until it can: the picture
   * waiting for that is acknowledged now, or the client would take the wait for
   * a slow link.
   */
  Unseen(): void {
    if (this.Held) this.Settle(this.Held.Seq);
  }

  /** Everything is let go: decoder, picture, timers and the frame request. */
  Close(): void {
    this.Closed = true;
    this.Queue = [];
    if (this.OverdueTimer) clearTimeout(this.OverdueTimer);
    this.OverdueTimer = null;
    if (this.KeyFrameTimer) clearTimeout(this.KeyFrameTimer);
    this.KeyFrameTimer = null;
    if (this.Look) cancelIdleCallback(this.Look);
    this.Look = 0;
    this.ToCopy?.Frame.close();
    this.ToCopy = null;
    this.CloseDecoder();
    if (this.Raf) cancelAnimationFrame(this.Raf);
    this.Raf = 0;
    this.Held?.Close();
    this.Held = null;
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
    if (this.Copier) {
      this.Copy(Frame, Seq, this.Copier);
      return;
    }
    const Source = { Width: Frame.displayWidth, Height: Frame.displayHeight };
    this.Hold({ Image: Frame, Source, Seq, Close: () => Frame.close() });
  }

  /** Out of the frame first, and then the same way. The newest one, if it cannot keep up. */
  private Copy(Frame: VideoFrame, Seq: number, Copier: FrameCopier): void {
    if (this.ToCopy) {
      this.ToCopy.Frame.close();
      this.Settle(this.ToCopy.Seq);
    }
    this.ToCopy = { Frame, Seq };
    if (this.Copying) return;
    this.Copying = true;
    void this.CopyWaiting(Copier).finally(() => {
      this.Copying = false;
    });
  }

  private async CopyWaiting(Copier: FrameCopier): Promise<void> {
    while (this.ToCopy) {
      const { Frame, Seq } = this.ToCopy;
      this.ToCopy = null;
      const Source = { Width: Frame.displayWidth, Height: Frame.displayHeight };
      try {
        const Image = await Copier.Copy(Frame);
        if (!this.Closed) this.Hold({ Image, Source, Seq, Close: () => undefined });
      } catch (Err) {
        // The next one is drawn as it is.
        this.Copier = null;
        this.Hooks.OnError?.(Err);
        this.Settle(Seq);
      } finally {
        Frame.close();
      }
    }
  }

  private Hold(Picture: Drawable): void {
    const Before = this.Held;
    this.Held = Picture;
    if (Before) {
      Before.Close();
      this.Settle(Before.Seq);
    }
    if (document.hidden) this.Unseen();
    if (this.Raf) return;
    this.Raf = requestAnimationFrame(() => {
      this.Raf = 0;
      this.Draw();
    });
  }

  private Draw(): void {
    const { Held, Context, Canvas } = this;
    if (!Held || !Context) return;
    const { Source } = Held;
    const Picture = FitPicture(Source, this.Pane);
    if (Picture.Width > 0) {
      if (Canvas.width !== Picture.Width) Canvas.width = Picture.Width;
      if (Canvas.height !== Picture.Height) Canvas.height = Picture.Height;
      Context.imageSmoothingEnabled = Picture.Width !== Source.Width;
      Context.imageSmoothingQuality = 'high';
      Context.drawImage(Held.Image, 0, 0, Picture.Width, Picture.Height);
      this.Place(Picture);
      if (!this.Shown) {
        this.Shown = true;
        this.Hooks.OnFirstPicture();
        this.LookForCard();
      }
    }
    this.Settle(Held.Seq, true);
  }

  private LookForCard(): void {
    if (this.Closed || this.Copier) return;
    this.Look = requestIdleCallback(
      () => {
        this.Look = 0;
        if (DrawsInSoftware()) this.Copier = new FrameCopier();
      },
      { timeout: LOOK_WITHIN_MS }
    );
  }

  private Place(Picture: Box): void {
    const Now = this.Picture;
    if (
      Now.X === Picture.X &&
      Now.Y === Picture.Y &&
      Now.Width === Picture.Width &&
      Now.Height === Picture.Height
    ) {
      return;
    }
    this.Picture = Picture;
    this.Hooks.OnPlaced(Picture);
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
