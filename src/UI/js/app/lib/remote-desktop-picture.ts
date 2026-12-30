// Remote Desktop: where decoded pictures go (see remote-desktop-player).
//
// Into a video element, by way of a track this page writes the frames to. Chromium then
// hands each one to whatever puts the page on the screen as it left the decoder: with a
// graphics card it never leaves that, and without one it is converted once, instead of
// being copied to a canvas, scaled there, and copied again. The element scales it by
// itself, so nothing is drawn again when the pane changes size.
//
// Where that is not possible, or shows nothing, the frames are drawn on a canvas.
import { FitPicture, type Box, type Size } from './remote-desktop-geometry';

// The first picture is on the screen within this, or the video element is no good here.
const FIRST_WITHIN_MS = 1500;

export interface PictureHooks {
  /** This frame is on its way to the screen, or (not `Drawn`) will never be. */
  Settle(Seq: number, Drawn: boolean): void;
  /** The first picture can be seen. */
  OnFirstPicture(): void;
  /** Where the picture now lies in the pane, in this screen's own pixels. */
  OnPlaced(Picture: Box): void;
  /** Nothing comes of it here: another way has to be found. */
  OnUseless(Err: unknown): void;
}

export interface PictureOutput {
  /** Shows a frame, and closes it when it is done with it. */
  Show(Frame: VideoFrame, Seq: number): void;
  /** The pane has this many of the screen's own pixels now. */
  Resize(Pane: Size): void;
  /** The window cannot be seen, so nothing is drawn until it can. */
  Unseen(): void;
  Close(): void;
}

/** Not in the DOM types: Chromium's own, and older than the standard's. */
type TrackGenerator = MediaStreamTrack & { writable: WritableStream<VideoFrame> };
declare const MediaStreamTrackGenerator:
  (new (Options: { kind: 'video' }) => TrackGenerator) | undefined;

/** Fits the picture into the pane, and says so when that comes to another place. */
class Placement {
  private Pane: Size = { Width: 0, Height: 0 };
  private Source: Size = { Width: 0, Height: 0 };
  Picture: Box = { X: 0, Y: 0, Width: 0, Height: 0 };

  constructor(private readonly OnPlaced: (Picture: Box) => void) {}

  Fit(Change: { Pane?: Size; Source?: Size }): void {
    this.Pane = Change.Pane ?? this.Pane;
    this.Source = Change.Source ?? this.Source;
    if (!this.Source.Width) return;
    const Next = FitPicture(this.Source, this.Pane);
    const Now = this.Picture;
    if (
      !Next.Width ||
      (Now.X === Next.X &&
        Now.Y === Next.Y &&
        Now.Width === Next.Width &&
        Now.Height === Next.Height)
    ) {
      return;
    }
    this.Picture = Next;
    this.OnPlaced(Next);
  }
}

const SizeOf = (Frame: VideoFrame): Size => ({
  Width: Frame.displayWidth,
  Height: Frame.displayHeight,
});

export class VideoOutput implements PictureOutput {
  private readonly Track: TrackGenerator;
  private readonly Writer: WritableStreamDefaultWriter<VideoFrame>;
  private readonly Place: Placement;
  private Begun = false;
  private Watch: ReturnType<typeof setTimeout> | null = null;
  private FirstCallback = 0;
  private Closed = false;

  static get IsPossible(): boolean {
    return typeof MediaStreamTrackGenerator !== 'undefined';
  }

  constructor(
    private readonly Video: HTMLVideoElement,
    private readonly Hooks: PictureHooks
  ) {
    this.Track = new MediaStreamTrackGenerator!({ kind: 'video' });
    this.Writer = this.Track.writable.getWriter();
    this.Place = new Placement((Picture) => Hooks.OnPlaced(Picture));
    Video.srcObject = new MediaStream([this.Track]);
    // Refused when it is taken away again before it began, which says nothing.
    Video.play().catch(() => undefined);
  }

  Show(Frame: VideoFrame, Seq: number): void {
    this.Place.Fit({ Source: SizeOf(Frame) });
    if (!this.Begun) this.Begin();
    this.Writer.write(Frame).catch((Err: unknown) => {
      if (!this.Closed) this.Hooks.OnUseless(Err);
    });
    this.Hooks.Settle(Seq, true);
  }

  Resize(Pane: Size): void {
    this.Place.Fit({ Pane });
  }

  Unseen(): void {
    // The element passes over what it cannot show, and has the newest when it can.
  }

  Close(): void {
    this.Closed = true;
    if (this.Watch) clearTimeout(this.Watch);
    this.Watch = null;
    this.Video.cancelVideoFrameCallback(this.FirstCallback);
    this.Track.stop();
    this.Video.srcObject = null;
  }

  private Begin(): void {
    this.Begun = true;
    this.FirstCallback = this.Video.requestVideoFrameCallback(() => {
      if (this.Watch) clearTimeout(this.Watch);
      this.Watch = null;
      this.Hooks.OnFirstPicture();
    });
    this.WatchFirst();
  }

  private WatchFirst(): void {
    this.Watch = setTimeout(() => {
      this.Watch = null;
      // Nothing is shown in a window that cannot be seen, or a dialog still opening:
      // that is no fault.
      if (document.hidden || !this.Video.clientWidth) this.WatchFirst();
      else this.Hooks.OnUseless(new Error('The video element showed nothing.'));
    }, FIRST_WITHIN_MS);
  }
}

/**
 * At most once per frame of this screen; while none come, nothing runs. The last picture
 * is kept, so that a pane that changes size can be drawn again without asking the client.
 */
export class CanvasOutput implements PictureOutput {
  private readonly Context: CanvasRenderingContext2D | null;
  private readonly Place: Placement;
  private Held: { Frame: VideoFrame; Seq: number } | null = null;
  private Raf = 0;
  private Shown = false;

  constructor(
    private readonly Canvas: HTMLCanvasElement,
    private readonly Hooks: PictureHooks
  ) {
    this.Context = Canvas.getContext('2d', { alpha: false });
    this.Place = new Placement((Picture) => Hooks.OnPlaced(Picture));
  }

  Show(Frame: VideoFrame, Seq: number): void {
    if (this.Held) {
      this.Held.Frame.close();
      this.Hooks.Settle(this.Held.Seq, false);
    }
    this.Held = { Frame, Seq };
    if (document.hidden) this.Unseen();
    if (this.Raf) return;
    this.Raf = requestAnimationFrame(() => {
      this.Raf = 0;
      this.Draw();
    });
  }

  Resize(Pane: Size): void {
    this.Place.Fit({ Pane });
    // At once: changing a canvas's size empties it.
    if (this.Held && !this.Raf) this.Draw();
  }

  Unseen(): void {
    // The one waiting for that is acknowledged now, or the client would take the wait
    // for a slow link.
    if (this.Held) this.Hooks.Settle(this.Held.Seq, false);
  }

  Close(): void {
    if (this.Raf) cancelAnimationFrame(this.Raf);
    this.Raf = 0;
    this.Held?.Frame.close();
    this.Held = null;
    // Nothing of the client's screen stays in memory.
    this.Canvas.width = 1;
    this.Canvas.height = 1;
  }

  private Draw(): void {
    const { Held, Context, Canvas } = this;
    if (!Held || !Context) return;
    this.Place.Fit({ Source: SizeOf(Held.Frame) });
    const { Width, Height } = this.Place.Picture;
    if (Width) {
      if (Canvas.width !== Width) Canvas.width = Width;
      if (Canvas.height !== Height) Canvas.height = Height;
      Context.imageSmoothingEnabled = Width !== Held.Frame.displayWidth;
      Context.drawImage(Held.Frame, 0, 0, Width, Height);
      if (!this.Shown) {
        this.Shown = true;
        this.Hooks.OnFirstPicture();
      }
    }
    this.Hooks.Settle(Held.Seq, true);
  }
}
