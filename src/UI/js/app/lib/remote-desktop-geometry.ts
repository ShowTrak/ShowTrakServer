// Remote Desktop: where the picture lies in its pane, and which point of the
// monitor a pointer is on. Pure, so the arithmetic can be tested without a DOM.
//
// Everything is worked out in the screen's own pixels (device pixels). A
// picture drawn at exactly its own size, on whole pixels, is as sharp as it is
// on the client; half a pixel out and all of its text is blurred.

export interface Size {
  Width: number;
  Height: number;
}

export interface Box extends Size {
  X: number;
  Y: number;
}

// With room for this little more than a monitor has, it is shown at its own size rather
// than enlarged by a few percent, which would blur it to gain nothing.
const NEARLY_ITS_OWN_SIZE = 1.06;
// A pane made for a picture can miss its shape by the rounding of both. It is filled then:
// a line of background along the picture is seen, this much out of shape is not.
const ROUNDING_PX = 2;

/**
 * The room to give a monitor: its shape, as large as fits in what there is, and not
 * less than what goes over it needs. `Monitor` is in its own pixels, the rest in the
 * page's, of which each is `Scale` of the screen's.
 */
export function FitRoom(Monitor: Size, Room: Size, Least: Size, Scale: number): Size {
  if (!(Monitor.Width > 0 && Monitor.Height > 0 && Room.Width > 0 && Room.Height > 0)) return Room;
  const Fit = Math.min(Room.Width / Monitor.Width, Room.Height / Monitor.Height) * Scale;
  const Shown = Fit >= 1 && Fit < NEARLY_ITS_OWN_SIZE ? 1 : Fit;
  const Side = (Pixels: number, Lower: number, Upper: number) =>
    Math.min(Upper, Math.max(Lower, Math.round(Pixels * Shown) / Scale));
  return {
    Width: Side(Monitor.Width, Least.Width, Room.Width),
    Height: Side(Monitor.Height, Least.Height, Room.Height),
  };
}

/**
 * Where a picture goes in a pane: whole, in its own shape, centred, and as
 * large as fits. On whole pixels.
 */
export function FitPicture(Picture: Size, Pane: Size): Box {
  if (!(Picture.Width > 0 && Picture.Height > 0 && Pane.Width > 0 && Pane.Height > 0)) {
    return { X: 0, Y: 0, Width: 0, Height: 0 };
  }
  const Scale = Math.min(Pane.Width / Picture.Width, Pane.Height / Picture.Height);
  // At its own size it stays that, to the pixel.
  const Side = (Own: number, Whole: number) => {
    const Scaled = Math.max(1, Math.round(Own * Scale));
    return Scaled !== Own && Whole - Scaled <= ROUNDING_PX ? Whole : Scaled;
  };
  const Width = Side(Picture.Width, Pane.Width);
  const Height = Side(Picture.Height, Pane.Height);
  return {
    X: Math.floor((Pane.Width - Width) / 2),
    Y: Math.floor((Pane.Height - Height) / 2),
    Width,
    Height,
  };
}

export interface PicturePoint {
  /** Fractions, 0 to 1, of the monitor being shown. */
  X: number;
  Y: number;
  /** Whether the pointer is on the picture itself, not on the bars beside it. */
  Inside: boolean;
}

/**
 * The point of the monitor under the pointer. Beside the picture it is the
 * nearest point on its edge: that is how a drag, or a taskbar that comes up at
 * the edge, is reached. `Picture` and the pointer are in the same units.
 */
export function PointOnPicture(ClientX: number, ClientY: number, Picture: Box): PicturePoint {
  if (!(Picture.Width > 0 && Picture.Height > 0)) return { X: 0, Y: 0, Inside: false };
  const X = (ClientX - Picture.X) / Picture.Width;
  const Y = (ClientY - Picture.Y) / Picture.Height;
  const Clamp = (Value: number) => Math.min(1, Math.max(0, Value));
  return { X: Clamp(X), Y: Clamp(Y), Inside: X >= 0 && X <= 1 && Y >= 0 && Y <= 1 };
}

// `MouseEvent.buttons` is a set of bits in an order of its own; the protocol
// counts buttons as `MouseEvent.button` does.
const BUTTON_BITS: ReadonlyArray<{ Bit: number; Button: number }> = [
  { Bit: 1, Button: 0 },
  { Bit: 4, Button: 1 },
  { Bit: 2, Button: 2 },
  { Bit: 8, Button: 3 },
  { Bit: 16, Button: 4 },
];

/**
 * The buttons that went down or up between two readings of
 * `MouseEvent.buttons`. Compared rather than taken from the events' own
 * `button`: a second button pressed while one is held has no pointerdown of
 * its own, and one let go outside the window never says so.
 */
export function ButtonChanges(Before: number, Now: number): { Button: number; Down: boolean }[] {
  const Changes: { Button: number; Down: boolean }[] = [];
  for (const { Bit, Button } of BUTTON_BITS) {
    if ((Before & Bit) !== (Now & Bit)) Changes.push({ Button, Down: (Now & Bit) !== 0 });
  }
  return Changes;
}

/** The part of a WheelEvent this file reads. */
export interface WheelReading {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  shiftKey?: boolean;
  /** Chromium's older pair: 120 for each notch of a wheel, positive is up. */
  wheelDeltaX?: number;
  wheelDeltaY?: number;
}

const PIXELS_PER_NOTCH = 100;
const LINES_PER_NOTCH = 3;

function Notches(Delta: number, Mode: number, Legacy: number | undefined): number {
  if (!Delta) return 0;
  // A real wheel says exactly how many notches it turned, whatever number of
  // pixels this system scrolls for one.
  if (Legacy && Number.isInteger(Legacy / 120)) return -Legacy / 120;
  if (Mode === 1) return Delta / LINES_PER_NOTCH;
  if (Mode === 2) return Delta;
  return Delta / PIXELS_PER_NOTCH;
}

/** A wheel event in notches: positive is down and right, fractions for a touchpad. */
export function WheelNotches(Event: WheelReading): { DX: number; DY: number } {
  const DX = Notches(Event.deltaX, Event.deltaMode, Event.wheelDeltaX);
  const DY = Notches(Event.deltaY, Event.deltaMode, Event.wheelDeltaY);
  // With Shift held the browser turns an ordinary wheel sideways. The client
  // is told that Shift is down as well, so there it would be turned twice.
  if (Event.shiftKey && DX && !DY) return { DX: 0, DY: DX };
  return { DX, DY };
}
