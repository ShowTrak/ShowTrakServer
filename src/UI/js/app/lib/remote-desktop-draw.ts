// Remote Desktop: puts what the model says on the page round the toolbar - the picture
// and the frame round it, what stands in their place, and the lines about them.
import type { Box } from './remote-desktop-geometry';
import { SetStatusLine, type ViewerParts } from './remote-desktop-markup';
import type { ViewerModel } from './remote-desktop-model';

/** The picture, and the frame round it, where the player says they belong. */
export function PlacePicture(Parts: ViewerParts, Picture: Box): void {
  const Scale = window.devicePixelRatio || 1;
  const Pane = Parts.Pane.getBoundingClientRect();
  // The pane itself can lie between two of the screen's pixels.
  const Snap = (Edge: number) => Math.round(Edge * Scale) - Edge * Scale;
  const Style = {
    left: `${(Picture.X + Snap(Pane.left)) / Scale}px`,
    top: `${(Picture.Y + Snap(Pane.top)) / Scale}px`,
    width: `${Picture.Width / Scale}px`,
    height: `${Picture.Height / Scale}px`,
  };
  Object.assign(Parts.Video.style, Style);
  Object.assign(Parts.Canvas.style, Style);
  Object.assign(Parts.Frame.style, Style);
}

export function DrawPicture(Parts: ViewerParts, Model: ViewerModel, HasPicture: boolean): void {
  const { Overlay } = Model;
  Parts.Root.classList.toggle('is-in-control', Model.InControl);
  Parts.Root.classList.toggle('is-elsewhere', Model.Elsewhere);
  Parts.Root.classList.toggle('has-picture', HasPicture && !Overlay);

  Parts.Overlay.classList.toggle('d-none', Overlay === null);
  if (!Overlay) return;
  Parts.Spinner.classList.toggle('d-none', Overlay.Kind !== 'busy');
  Parts.OverlayText.textContent = Overlay.Text;
  Parts.Reconnect.classList.toggle('d-none', !Overlay.Button);
  Parts.Reconnect.textContent = Overlay.Button?.Label ?? '';
  Parts.Reconnect.disabled = Overlay.Button?.Disabled ?? false;
}

/**
 * The line under the picture, and what the floating controls say. With the whole window
 * to itself there is nothing else left to say whose screen this is; in full screen the
 * figures' tooltip does.
 */
export function DrawStatus(
  Parts: ViewerParts,
  Model: ViewerModel,
  { Enlarged }: { Enlarged: boolean },
  Name: string
): void {
  SetStatusLine(Parts.Status, Enlarged ? Name : '', Model.Status);
  Parts.Status.title = Parts.Status.textContent ?? '';
  const { Note } = Model;
  Parts.Note.textContent = Note?.Text ?? '';
  Parts.Note.title = Note?.Title ?? '';
  Parts.Note.classList.toggle('is-passing', Note?.Passing ?? false);
  Parts.NoteFigures.title = Name ? `${Name} - frame rate and delay` : 'Frame rate and delay';
}
