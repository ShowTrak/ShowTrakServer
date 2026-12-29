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
 * With the whole window or screen to itself there is nothing else left to say whose
 * screen this is.
 */
export function DrawStatus(
  Parts: ViewerParts,
  Model: ViewerModel,
  { Enlarged, FullScreen }: { Enlarged: boolean; FullScreen: boolean },
  Name: string
): void {
  SetStatusLine(Parts.Status, Enlarged ? Name : '', Model.Status);
  Parts.Status.title = Parts.Status.textContent ?? '';
  // How to let go matters more than the name, and there is not room for both.
  Parts.Note.textContent = Model.Note || (FullScreen ? Name : '');
}
