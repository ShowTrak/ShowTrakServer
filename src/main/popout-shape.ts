// The window of a popped out client has the shape of the monitor it shows: the picture
// reaches every edge of it, also while the window is made larger or smaller.
import type { BrowserWindow } from 'electron';
import { screen } from 'electron/main';
import type { ClientDisplay } from '@showtrak/protocol';
import { SIDE_TITLE_HEIGHT } from './side-window';

// Less than this either way is rounding.
const NEAR_PX = 2;

type Reported = Partial<Pick<ClientDisplay, 'Width' | 'Height' | 'ScreenNumber' | 'Primary'>> & {
  /** Only on a monitored display that is not there. */
  Missing?: boolean;
};

/** How wide a monitor is for its height: the one of that number, else the primary one. */
export function ShapeOf(
  Displays: readonly Reported[] | null | undefined,
  ScreenNumber: number | null
): number | null {
  const Known = (Array.isArray(Displays) ? (Displays as readonly Reported[]) : []).flatMap(
    ({ Missing, Width = 0, Height = 0, ScreenNumber: Number, Primary }) =>
      !Missing && Width > 0 && Height > 0 ? [{ Number, Primary, Shape: Width / Height }] : []
  );
  const Shown =
    Known.find(({ Number }) => ScreenNumber !== null && Number === ScreenNumber) ??
    Known.find(({ Primary }) => Primary) ??
    Known[0];
  return Shown?.Shape ?? null;
}

/**
 * As wide as it was, and as high as goes with that; narrower where it would be higher
 * than the screen it is on.
 */
export function Shaped(
  Now: { width: number; height: number },
  Shape: number,
  Most: number
): { width: number; height: number } {
  const Picture = Math.min(Now.width / Shape, Most - SIDE_TITLE_HEIGHT);
  return {
    width: Math.round(Picture * Shape),
    height: Math.round(Picture) + SIDE_TITLE_HEIGHT,
  };
}

/** Give the window the shape, and keep it in that. */
export function ShapeWindow(Window: BrowserWindow, Shape: number): void {
  Window.setAspectRatio(Shape, { width: 0, height: SIDE_TITLE_HEIGHT });
  // It has the whole screen, whatever that is.
  if (Window.isMaximized() || Window.isFullScreen() || Window.isMinimized()) return;
  const Now = Window.getBounds();
  const { workArea } = screen.getDisplayMatching(Now);
  const { width, height } = Shaped(Now, Shape, workArea.height);
  if (Math.abs(width - Now.width) <= NEAR_PX && Math.abs(height - Now.height) <= NEAR_PX) return;
  // Not off the bottom of the screen by growing.
  const y = Math.max(workArea.y, Math.min(Now.y, workArea.y + workArea.height - height));
  Window.setBounds({ x: Now.x, y, width, height });
}
