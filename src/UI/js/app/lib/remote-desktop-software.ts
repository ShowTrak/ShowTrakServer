// Remote Desktop on a computer without a working graphics card (a virtual
// machine, a remote session): the page is then drawn by the processor.
//
// Drawing a decoded frame straight onto a canvas makes Chromium keep a pool of
// full-size copies there, about 500 MB for a 1080p screen, and it never gives
// them back. Taking the pixels out of the frame first costs a little more work
// and needs two copies in all. With a graphics card none of this applies.

let Software: boolean | null = null;

/**
 * Whether this page is drawn without a graphics card. Asked once and remembered:
 * finding out takes some milliseconds, so not in front of the first picture.
 */
export function DrawsInSoftware(): boolean {
  if (Software === null) {
    const Context = document
      .createElement('canvas')
      .getContext('webgl2', { failIfMajorPerformanceCaveat: true });
    Software = Context === null;
    Context?.getExtension('WEBGL_lose_context')?.loseContext();
  }
  return Software;
}

/** The same, as far as it is known already: false until somebody has asked. */
export function IsKnownSoftware(): boolean {
  return Software === true;
}

/** Takes the pixels out of decoded frames. One at a time, into the same canvas. */
export class FrameCopier {
  private Pixels: ImageData | null = null;
  private Context: OffscreenCanvasRenderingContext2D | null = null;

  /** The canvas with this frame on it, until the next one is copied. */
  async Copy(Frame: VideoFrame): Promise<OffscreenCanvas> {
    const Width = Frame.visibleRect?.width ?? Frame.displayWidth;
    const Height = Frame.visibleRect?.height ?? Frame.displayHeight;
    if (this.Pixels?.width !== Width || this.Pixels.height !== Height) {
      this.Pixels = new ImageData(Width, Height);
      this.Context = new OffscreenCanvas(Width, Height).getContext('2d', {
        alpha: false,
        willReadFrequently: true,
      });
    }
    const { Pixels, Context } = this;
    if (!Context) throw new Error('There is no canvas to copy the picture to.');
    await Frame.copyTo(Pixels.data, { format: 'RGBA' });
    Context.putImageData(Pixels, 0, 0);
    return Context.canvas;
  }
}
