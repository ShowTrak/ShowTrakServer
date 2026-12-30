// Remote Desktop: gives the dialog the viewer is in the shape of the monitor it shows, so
// that the picture reaches every edge of its place and nothing is left beside it.
//
// The styles say how large the dialog may be; how much of that is not the viewer (title
// bar, tabs, padding) is measured. What is left of it gets the monitor's shape.
import { FitRoom, type Size } from './remote-desktop-geometry';

const WIDTH = '--rd-dialog-width';
const HEIGHT = '--rd-dialog-height';
/** What the controls over the picture need, and their menus under them. */
const LEAST: Size = { Width: 672, Height: 320 };

export interface FittedDialog {
  /** Gets the two sizes as custom properties, for the styles to use. */
  Modal: HTMLElement;
  /** Has the width. */
  Dialog: HTMLElement;
  /** Has the height. */
  Body: HTMLElement;
  /** What is to have the monitor's shape. */
  Place: HTMLElement;
  /** Not now: it fills the window, or is on its way to another size. */
  IsBusy(): boolean;
}

export class RemoteDesktopFit {
  private readonly Stop = new AbortController();
  private readonly Observer: ResizeObserver;
  private Monitor: Size | null = null;
  /** What the size it has was worked out for. */
  private For = '';

  constructor(private readonly Parts: FittedDialog) {
    // From before it is first painted: it has no size until the dialog opens.
    this.Observer = new ResizeObserver(() => this.Apply());
    this.Observer.observe(Parts.Dialog);
    window.addEventListener('resize', () => this.Apply(), { signal: this.Stop.signal });
  }

  /** What the monitor being shown has, in its own pixels. Null when that is not known. */
  SetMonitor(Monitor: Size | null): void {
    this.Monitor = Monitor;
    this.Apply();
  }

  Apply(): void {
    const { Modal, Dialog, Body, Place, IsBusy } = this.Parts;
    if (IsBusy() || !Place.offsetWidth) return;
    const Scale = window.devicePixelRatio || 1;
    const For = JSON.stringify([this.Monitor, window.innerWidth, window.innerHeight, Scale]);
    if (For === this.For) return;
    this.For = For;
    this.Clear();
    if (!this.Monitor) return;
    const Around: Size = {
      Width: Dialog.offsetWidth - Place.offsetWidth,
      Height: Body.offsetHeight - Place.offsetHeight,
    };
    const Room: Size = { Width: Place.offsetWidth, Height: Place.offsetHeight };
    const Fitted = FitRoom(this.Monitor, Room, LEAST, Scale);
    Modal.style.setProperty(WIDTH, `${Fitted.Width + Around.Width}px`);
    Modal.style.setProperty(HEIGHT, `${Fitted.Height + Around.Height}px`);
  }

  Dispose(): void {
    this.Stop.abort();
    this.Observer.disconnect();
    this.Clear();
  }

  private Clear(): void {
    this.Parts.Modal.style.removeProperty(WIDTH);
    this.Parts.Modal.style.removeProperty(HEIGHT);
  }
}
