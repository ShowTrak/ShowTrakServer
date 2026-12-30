// Remote Desktop: where decoded pictures go (see remote-desktop-player).
//
// Into a video element, by way of a track this page writes the frames to. Chromium then
// hands each one to whatever puts the page on the screen as it left the decoder: with a
// graphics card it never leaves that, and without one it is converted once, instead of
// being copied to a canvas, scaled there, and copied again. The element scales it by
// itself, so nothing is drawn again when the pane changes size.
//
// Where that is not possible, or shows nothing, the frames are drawn on a canvas. And
// where the picture is shown at less than half its size: the display takes one point in
// so many then, and letters lose their strokes. The canvas takes all of them, and what it
// has to draw is small.
import { FitPicture, type Box, type Size } from './remote-desktop-geometry';
import { DrawsInSoftware, FrameCopier, IsKnownSoftware } from './remote-desktop-software';

// The first picture is on the screen within this, or the video element is no good here.
const FIRST_WITHIN_MS = 1500;
// Until then the video element is given its picture again this often.
const FIRST_AGAIN_MS = 100;
// A video element that plays is looked at for every frame of the screen, whether or not a
// new one came. After this long without one it is paused, and shows the last.
const REST_AFTER_MS = 1000;
// Of the picture's width, the least the display makes a good small picture of.
const LEAST_FOR_VIDEO = 0.5;

// Found out once, for every session of this page.
let VideoIsUseless = false;

/** One of the two has the picture, the other is not used. */
export interface PictureElements {
  Video: HTMLVideoElement;
  Canvas: HTMLCanvasElement;
}

export interface PictureHooks {
  /** This frame is on its way to the screen, or (not `Drawn`) will never be. */
  Settle(Seq: number, Drawn: boolean): void;
  /** The first picture can be seen. */
  OnFirstPicture(): void;
  /** Where the picture now lies in the pane, in this screen's own pixels. */
  OnPlaced(Picture: Box): void;
  /** The picture has to come once more: it may be standing still. */
  OnNeeded(): void;
  OnError(Err: unknown): void;
}

type OutputHooks = Pick<PictureHooks, 'Settle' | 'OnFirstPicture' | 'OnPlaced'> & {
  /** Nothing comes of it here: another way has to be found. */
  OnUseless(Err: unknown): void;
};

interface PictureOutput {
  /** Shows a frame, and closes it when it is done with it. */
  Show(Frame: VideoFrame, Seq: number): void;
  /** The pane has this many of the screen's own pixels now. */
  Resize(Pane: Size): void;
  /** The window cannot be seen, so nothing is drawn until it can. */
  Unseen(): void;
  /** The other output takes over. What is on the screen stays until that one has a picture. */
  Leave(): void;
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

class VideoOutput implements PictureOutput {
  private readonly Track: TrackGenerator;
  private readonly Writer: WritableStreamDefaultWriter<VideoFrame>;
  private readonly Place: Placement;
  private Begun = false;
  private Watch: ReturnType<typeof setTimeout> | null = null;
  private Rest: ReturnType<typeof setTimeout> | null = null;
  private FirstCallback = 0;
  /**
   * The newest picture, until one is on the screen. What comes before the element has
   * taken up its new track is lost, and a screen that stands still sends no other.
   */
  private Unshown: VideoFrame | null = null;
  private Closed = false;

  static get IsPossible(): boolean {
    return typeof MediaStreamTrackGenerator !== 'undefined';
  }

  constructor(
    private readonly Video: HTMLVideoElement,
    private readonly Hooks: OutputHooks
  ) {
    this.Track = new MediaStreamTrackGenerator!({ kind: 'video' });
    this.Writer = this.Track.writable.getWriter();
    this.Place = new Placement((Picture) => Hooks.OnPlaced(Picture));
    Video.srcObject = new MediaStream([this.Track]);
    this.Play();
  }

  Show(Frame: VideoFrame, Seq: number): void {
    this.Place.Fit({ Source: SizeOf(Frame) });
    if (!this.Begun) this.Begin();
    if (this.Watch) {
      this.Unshown?.close();
      this.Unshown = Frame.clone();
    }
    this.Write(Frame);
    this.Hooks.Settle(Seq, true);
  }

  Resize(Pane: Size): void {
    this.Place.Fit({ Pane });
  }

  Unseen(): void {
    // The element passes over what it cannot show, and has the newest when it can.
  }

  Leave(): void {
    this.EndWatch();
    this.Video.cancelVideoFrameCallback(this.FirstCallback);
  }

  Close(): void {
    this.Closed = true;
    this.Leave();
    if (this.Rest) clearTimeout(this.Rest);
    this.Rest = null;
    this.Track.stop();
    this.Video.srcObject = null;
  }

  private Begin(): void {
    this.Begun = true;
    this.FirstCallback = this.Video.requestVideoFrameCallback(() => {
      this.EndWatch();
      this.Hooks.OnFirstPicture();
    });
    this.WatchFirst(FIRST_WITHIN_MS);
  }

  private WatchFirst(Left: number): void {
    this.Watch = setTimeout(() => {
      // Nothing is shown in a window that cannot be seen, or a dialog still opening:
      // that is no fault.
      if (document.hidden || !this.Video.clientWidth) this.WatchFirst(FIRST_WITHIN_MS);
      else if (Left > FIRST_AGAIN_MS) {
        this.WatchFirst(Left - FIRST_AGAIN_MS);
        if (this.Unshown) this.Write(this.Unshown.clone());
      } else {
        this.EndWatch();
        this.Hooks.OnUseless(new Error('The video element showed nothing.'));
      }
    }, FIRST_AGAIN_MS);
  }

  private EndWatch(): void {
    if (this.Watch) clearTimeout(this.Watch);
    this.Watch = null;
    this.Unshown?.close();
    this.Unshown = null;
  }

  private Play(): void {
    // Refused when it is taken away again before it began, which says nothing.
    this.Video.play().catch(() => undefined);
  }

  private Write(Frame: VideoFrame): void {
    // Before the frame, or it would be passed over.
    if (this.Video.paused) this.Play();
    if (this.Rest) clearTimeout(this.Rest);
    this.Rest = setTimeout(() => {
      this.Rest = null;
      this.Video.pause();
    }, REST_AFTER_MS);
    this.Writer.write(Frame).catch((Err: unknown) => {
      if (!this.Closed) this.Hooks.OnUseless(Err);
    });
  }
}

/** A picture to draw, and what to do once there is a newer one. */
interface Held {
  Image: VideoFrame | OffscreenCanvas;
  Size: Size;
  Seq: number;
  Close(): void;
}

/**
 * At most once per frame of this screen; while none come, nothing runs. The last picture
 * is kept, so that a pane that changes size can be drawn again without asking the client.
 */
class CanvasOutput implements PictureOutput {
  private readonly Context: CanvasRenderingContext2D | null;
  private readonly Place: Placement;
  private Held: Held | null = null;
  private Raf = 0;
  private Shown = false;
  private Closed = false;
  /** Only on a computer without a graphics card (see remote-desktop-software). */
  private Copier = IsKnownSoftware() ? new FrameCopier() : null;
  private ToCopy: { Frame: VideoFrame; Seq: number } | null = null;
  private Copying = false;

  constructor(
    private readonly Canvas: HTMLCanvasElement,
    private readonly Hooks: OutputHooks
  ) {
    this.Context = Canvas.getContext('2d', { alpha: false });
    this.Place = new Placement((Picture) => Hooks.OnPlaced(Picture));
  }

  Show(Frame: VideoFrame, Seq: number): void {
    if (!this.Copier) {
      this.Hold({ Image: Frame, Size: SizeOf(Frame), Seq, Close: () => Frame.close() });
      return;
    }
    this.PassOver();
    this.ToCopy = { Frame, Seq };
    if (!this.Copying) void this.CopyAll(this.Copier);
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

  Leave(): void {
    // What it still holds is accounted for: it will not be drawn any more.
    this.Unseen();
  }

  Close(): void {
    this.Closed = true;
    if (this.Raf) cancelAnimationFrame(this.Raf);
    this.Raf = 0;
    this.PassOver();
    if (this.Held) {
      // It may still have been waiting to be drawn.
      this.Hooks.Settle(this.Held.Seq, false);
      this.Held.Close();
    }
    this.Held = null;
    // Nothing of the client's screen stays in memory.
    this.Canvas.width = 1;
    this.Canvas.height = 1;
  }

  private Hold(Next: Held): void {
    if (this.Held) {
      this.Held.Close();
      this.Hooks.Settle(this.Held.Seq, false);
    }
    this.Held = Next;
    if (document.hidden) this.Unseen();
    if (this.Raf) return;
    this.Raf = requestAnimationFrame(() => {
      this.Raf = 0;
      this.Draw();
    });
  }

  /** The frame still to be copied is not going to be. */
  private PassOver(): void {
    if (!this.ToCopy) return;
    this.ToCopy.Frame.close();
    this.Hooks.Settle(this.ToCopy.Seq, false);
    this.ToCopy = null;
  }

  private async CopyAll(Copier: FrameCopier): Promise<void> {
    this.Copying = true;
    while (this.ToCopy) {
      const { Frame, Seq } = this.ToCopy;
      this.ToCopy = null;
      const Size = SizeOf(Frame);
      const Image = await Copier.Copy(Frame).catch(() => null);
      Frame.close();
      if (this.Closed) {
        // The other output has taken over: this one is still accounted for.
        this.Hooks.Settle(Seq, false);
        return;
      }
      if (Image) this.Hold({ Image, Size, Seq, Close: () => undefined });
      else {
        // Drawn as they come from here on.
        this.Copier = null;
        this.Hooks.Settle(Seq, false);
      }
    }
    this.Copying = false;
  }

  private Draw(): void {
    const { Held, Context, Canvas } = this;
    if (!Held || !Context) return;
    this.Place.Fit({ Source: Held.Size });
    const { Width, Height } = this.Place.Picture;
    if (Width) {
      if (Canvas.width !== Width) Canvas.width = Width;
      if (Canvas.height !== Height) Canvas.height = Height;
      const Scaled = Width !== Held.Size.Width;
      Context.imageSmoothingEnabled = Scaled;
      Context.imageSmoothingQuality = 'high';
      // Scaled, the last row and column come out dark: past the edge with them.
      const Past = Scaled ? 1 : 0;
      Context.drawImage(Held.Image, 0, 0, Width + Past, Height + Past);
      if (!this.Shown) this.HasShown();
    }
    this.Hooks.Settle(Held.Seq, true);
  }

  private HasShown(): void {
    this.Shown = true;
    this.Hooks.OnFirstPicture();
    // Found out behind the first picture, and once for the page.
    requestIdleCallback(() => {
      if (!this.Closed && !this.Copier && DrawsInSoftware()) this.Copier = new FrameCopier();
    });
  }
}

/** The picture on the page, in whichever of the two suits it best. */
export class RemoteDesktopPicture {
  private Output: PictureOutput;
  private InVideo: boolean;
  private Source: Size | null = null;
  private Pane: Size = { Width: 0, Height: 0 };
  /** Seen until the one after it has its first picture. */
  private Former: PictureOutput | null = null;
  private Asked = false;

  constructor(
    private readonly Elements: PictureElements,
    private readonly Hooks: PictureHooks
  ) {
    this.InVideo = this.SuitsVideo();
    this.Output = this.Begin();
  }

  Show(Frame: VideoFrame, Seq: number): void {
    this.Source = SizeOf(Frame);
    this.Asked = false;
    if (this.SuitsVideo() !== this.InVideo) this.Change();
    this.Output.Show(Frame, Seq);
  }

  Resize(Pane: Size): void {
    this.Pane = Pane;
    this.Output.Resize(Pane);
    // The change is made with the next frame.
    if (this.Asked || this.SuitsVideo() === this.InVideo) return;
    this.Asked = true;
    this.Hooks.OnNeeded();
  }

  Unseen(): void {
    this.Output.Unseen();
  }

  Close(): void {
    this.Former?.Close();
    this.Former = null;
    this.Output.Close();
  }

  private SuitsVideo(): boolean {
    if (VideoIsUseless || !VideoOutput.IsPossible) return false;
    const { Source, Pane } = this;
    if (!Source || !Pane.Width || !Pane.Height) return true;
    return FitPicture(Source, Pane).Width >= Source.Width * LEAST_FOR_VIDEO;
  }

  private Change(): void {
    this.Output.Leave();
    this.Former?.Close();
    this.Former = this.Output;
    this.InVideo = !this.InVideo;
    this.Output = this.Begin();
    this.Output.Resize(this.Pane);
  }

  /** Nothing of the other one is seen, or kept, any more. */
  private Replaced(): void {
    this.Former?.Close();
    this.Former = null;
    (this.InVideo ? this.Elements.Canvas : this.Elements.Video).hidden = true;
  }

  private Begin(): PictureOutput {
    const { Video, Canvas } = this.Elements;
    (this.InVideo ? Video : Canvas).hidden = false;
    if (!this.Former) this.Replaced();
    const Hooks: OutputHooks = {
      Settle: (Seq, Drawn) => this.Hooks.Settle(Seq, Drawn),
      OnPlaced: (Picture) => this.Hooks.OnPlaced(Picture),
      OnFirstPicture: () => {
        this.Replaced();
        this.Hooks.OnFirstPicture();
      },
      OnUseless: (Err) => {
        VideoIsUseless = true;
        this.Hooks.OnError(Err);
        if (this.InVideo) this.Change();
        this.Replaced();
        this.Hooks.OnNeeded();
      },
    };
    return this.InVideo ? new VideoOutput(Video, Hooks) : new CanvasOutput(Canvas, Hooks);
  }
}
