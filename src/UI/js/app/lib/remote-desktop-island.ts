// Remote Desktop: the controls where the picture has all the room there is (full
// screen, and a client's own window). They lie over it as a small island at the top,
// and are out of sight until they are wanted. A thin bar at the edge shows where to rest
// the pointer for them.
//
// The top of the picture is also where a Mac has its menus and Windows its title bars,
// so the island comes only to a pointer that rests at the very edge, near the middle.
// It goes again shortly after the pointer has left it, but not from under an open menu
// or somebody working it by keyboard. It is not in the picture's way otherwise: what
// is out of sight takes no clicks and is not drawn.

/** How close to the edge counts, in pixels. In full screen the pointer stops there. */
const EDGE_FULL_SCREEN_PX = 3;
const EDGE_IN_WINDOW_PX = 10;
/** The bar that shows where it comes from, with some room beside it (10-remote-desktop.css). */
const HANDLE_WIDE_PX = 160;
/** Nothing is being clicked on the client: a wider edge is in nobody's way. */
const EDGE_VIEWING_PX = 36;
/** The part of the width round the middle, at least as much as the island itself. */
const MIDDLE_PART = 1 / 3;
const MIDDLE_LEAST_PX = 360;
const DWELL_MS = 250;
const LEAVE_MS = 400;
/** How often it is looked at whether it can go, while it is there. */
const LOOK_MS = 150;
/** How long it stays when it comes by itself, to be noticed. */
export const SHOW_FOR_MS = 2500;
/** And when there is something to read on it. */
export const TELL_FOR_MS = 4000;

export interface EdgeInput {
  /** The pointer in the viewer, and how wide that is. */
  X: number;
  Y: number;
  Width: number;
  FullScreen: boolean;
  InControl: boolean;
}

/** Whether a pointer resting here is asking for the controls. */
export function IsAtEdge(Input: EdgeInput): boolean {
  const Edge = !Input.InControl
    ? EDGE_VIEWING_PX
    : Input.FullScreen && !IsNearMiddle(Input.X, Input.Width, HANDLE_WIDE_PX)
      ? EDGE_FULL_SCREEN_PX
      : EDGE_IN_WINDOW_PX;
  return Input.Y >= 0 && Input.Y < Edge && IsNearMiddle(Input.X, Input.Width);
}

const MiddleOf = (Width: number): number => Math.max(Width * MIDDLE_PART, MIDDLE_LEAST_PX);

function IsNearMiddle(X: number, Width: number, Part = MiddleOf(Width)): boolean {
  return Math.abs(X - Width / 2) <= Part / 2;
}

type Timer = ReturnType<typeof setTimeout> | null;

export class RemoteDesktopIsland {
  private Floating = false;
  private Shown = false;
  /** The pointer is on it, or still where it asked for it. */
  private Over = false;
  private HoldUntil = 0;
  private Dwell: Timer = null;
  private Leave: Timer = null;

  constructor(
    private readonly Parts: { Root: HTMLElement; Top: HTMLElement; Stage: HTMLElement },
    private readonly IsInControl: () => boolean,
    /** It went out of sight. */
    private readonly OnHidden: () => void,
    signal: AbortSignal
  ) {
    const { Root, Top, Stage } = Parts;
    Root.addEventListener('pointermove', (Event) => this.Moved(Event), { signal, capture: true });
    Root.addEventListener('pointerleave', (Event) => this.LeftViewer(Event), { signal });
    // Work on the client's screen has begun: out of its way at once.
    Stage.addEventListener('pointerdown', (Event) => this.Worked(Event), { signal });
    Top.addEventListener('focusin', () => this.Show(), { signal });
    // The gaps between its buttons are nobody's: the keyboard stays where it is.
    Top.addEventListener(
      'mousedown',
      (Event) => {
        if (this.Floating && !(Event.target as Element).closest('button')) Event.preventDefault();
      },
      { signal }
    );
    signal.addEventListener('abort', () => this.StopTimers());
  }

  /** Over the picture, or in a place of its own above it. */
  SetFloating(Floating: boolean): void {
    if (Floating === this.Floating) return;
    this.Floating = Floating;
    this.Parts.Root.classList.toggle('is-floating', Floating);
    this.Over = false;
    this.HoldUntil = 0;
    if (Floating) this.Reveal();
    else this.Hide();
  }

  /** Come by itself, for long enough to be noticed. */
  Reveal(ForMs = SHOW_FOR_MS): void {
    if (!this.Floating) return;
    this.HoldUntil = performance.now() + ForMs;
    this.Show();
  }

  /**
   * Control was taken: which keys let go stands in place of the figures until the island
   * goes. Not for less: it is another width, and would move the buttons under the mouse.
   */
  TellHowToLetGo(): void {
    if (!this.Floating) return;
    this.Parts.Root.classList.add('is-telling');
    this.Reveal(TELL_FOR_MS);
  }

  private Moved(Event: PointerEvent): void {
    if (!this.Floating) return;
    // A drag on the client that reaches the edge is about the client.
    const Asking = Event.buttons === 0 && this.IsAsking(Event);
    if (this.Shown) {
      const { Top } = this.Parts;
      if (Asking || Top.contains(Event.target as Node | null) || this.IsOnTheWay(Event))
        this.Over = true;
      else this.Left();
      return;
    }
    if (!Asking) this.Dwell = Clear(this.Dwell);
    else
      this.Dwell ??= setTimeout(() => {
        this.Over = true;
        this.Show();
      }, DWELL_MS);
  }

  private IsAsking(Event: PointerEvent, InControl = this.IsInControl()): boolean {
    return IsAtEdge({
      ...this.PlaceOf(Event),
      FullScreen: document.fullscreenElement === this.Parts.Root,
      InControl,
    });
  }

  // Between the edge and the island, which lies lower on a Mac in full screen.
  private IsOnTheWay(Event: PointerEvent): boolean {
    const Place = this.PlaceOf(Event);
    return Place.Y < this.Parts.Top.offsetTop && IsNearMiddle(Place.X, Place.Width);
  }

  private PlaceOf(Event: PointerEvent): { X: number; Y: number; Width: number } {
    const Room = this.Parts.Root.getBoundingClientRect();
    return {
      X: Event.clientX - Room.left,
      Y: Math.max(0, Event.clientY - Room.top),
      Width: Room.width,
    };
  }

  // Up into the title bar, or on a Mac the menu bar that came down over the picture.
  // Neither says anything of a pointer over it: it went too far, or too fast to be seen
  // at the edge. Off the client's screen, so nobody is at work there.
  private LeftViewer(Event: PointerEvent): void {
    this.Left();
    this.Dwell = Clear(this.Dwell);
    if (!this.Floating || Event.buttons !== 0) return;
    if (this.Shown) {
      if (this.IsAsking(Event, false)) this.Reveal();
      return;
    }
    if (this.IsAsking(Event, false)) this.Dwell = setTimeout(() => this.Reveal(), DWELL_MS);
  }

  private Left(): void {
    if (this.Over) this.HoldUntil = Math.max(this.HoldUntil, performance.now() + LEAVE_MS);
    this.Over = false;
  }

  // A finger does not hover: it asks by touching the edge.
  private Worked(Event: PointerEvent): void {
    if (Event.pointerType === 'touch' && this.IsAsking(Event)) this.Reveal();
    else this.Hide();
  }

  private Show(): void {
    this.Dwell = Clear(this.Dwell);
    if (!this.Floating) return;
    if (!this.Shown) {
      this.Shown = true;
      this.Parts.Root.classList.add('has-island');
    }
    this.Leave ??= setTimeout(() => this.LookWhetherToHide(), LOOK_MS);
  }

  // Looked at now and then while it is there, rather than told by everything that may
  // keep it: a menu, the keyboard, the pointer.
  private LookWhetherToHide(): void {
    this.Leave = null;
    if (!this.Shown) return;
    if (this.IsWanted()) this.Show();
    else this.Hide();
  }

  private IsWanted(): boolean {
    const { Top } = this.Parts;
    return (
      this.Over ||
      performance.now() < this.HoldUntil ||
      Top.querySelector('[aria-expanded="true"]') !== null ||
      Top.querySelector(':focus-visible') !== null
    );
  }

  private Hide(): void {
    this.StopTimers();
    this.HoldUntil = 0;
    this.Over = false;
    if (!this.Shown) return;
    this.Shown = false;
    this.Parts.Root.classList.remove('has-island', 'is-telling');
    this.OnHidden();
  }

  private StopTimers(): void {
    this.Dwell = Clear(this.Dwell);
    this.Leave = Clear(this.Leave);
  }
}

function Clear(Running: Timer): null {
  if (Running) clearTimeout(Running);
  return null;
}
