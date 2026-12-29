// Remote Desktop: takes the mouse and the keyboard for the client while the
// operator is in control, and gives them back afterwards.
//
// The keys are caught before anything else in the window hears them, or Ctrl+S
// meant for the client would save the show and Escape would close the dialog.
// That holds while the picture has the keyboard (or nothing has: a control that
// was just switched off leaves the focus nowhere). With the focus on the
// toolbar its keys work the toolbar, and only the keys that let go of control
// are listened for.
import { PointOnPicture, WheelNotches, type Box } from './remote-desktop-geometry';
import type { RemoteDesktopInput } from './remote-desktop-input';
import { IsLetGo } from './remote-desktop-keys';

export interface CaptureTarget {
  /** What takes the pointer and holds the keyboard. */
  Stage: HTMLElement;
  /** What may lie over the picture, with a button on it: a click there is this app's. */
  Overlay: HTMLElement;
  /** Where the picture is in the window right now. */
  PictureBox: () => Box;
  Input: RemoteDesktopInput;
  /** The operator pressed the keys that let go of control. */
  OnLetGo: () => void;
  /** Whether what is typed goes to the client changed. */
  OnKeyboard: () => void;
}

/** Whether what is typed goes to the client. */
export function HasKeyboard(Stage: HTMLElement): boolean {
  const Active = document.activeElement;
  return document.hasFocus() && (Active === Stage || !Active || Active === document.body);
}

/** Start; answers how to stop, which lets go of everything held down. */
export function CaptureInput(Target: CaptureTarget): () => void {
  const { Stage, Input } = Target;
  const Stop = new AbortController();
  const { signal } = Stop;

  const Point = (Event: MouseEvent) =>
    PointOnPicture(Event.clientX, Event.clientY, Target.PictureBox());

  const OnOverlay = (Event: Event) => Target.Overlay.contains(Event.target as Node | null);

  // Whether the buttons that are down were pressed on the picture. A drag that
  // began on the toolbar, or before control was lost, is not the client's.
  let Pressed = false;
  const OnPointer = (Event: PointerEvent): void => {
    // The client has one pointer: a second finger would only pull it about.
    if (!Event.isPrimary) return;
    if (Event.type === 'pointerdown') {
      if (OnOverlay(Event)) return;
      Pressed = true;
      Stage.focus({ preventScroll: true });
      // A drag goes on outside the picture, and its end has to be heard.
      Stage.setPointerCapture(Event.pointerId);
    } else if (Event.buttons && !Pressed) {
      return;
    }
    if (!Event.buttons) Pressed = false;
    Input.Pointer(Point(Event), Event.type === 'pointercancel' ? 0 : Event.buttons, {
      code: '',
      key: '',
      ctrlKey: Event.ctrlKey,
      altKey: Event.altKey,
      shiftKey: Event.shiftKey,
      metaKey: Event.metaKey,
      getModifierState: (Key) => Event.getModifierState(Key),
    });
    Event.preventDefault();
  };
  for (const Type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const) {
    Stage.addEventListener(Type, OnPointer, { signal });
  }
  // Moves are told once per frame of this screen, up to 16 ms late. This one comes
  // as the mouse reports them. (Buttons pressed while another is down still come
  // with `pointermove`.)
  Stage.addEventListener('pointerrawupdate', (Event) => OnPointer(Event as PointerEvent), {
    signal,
  });
  // The side buttons would otherwise go back a page.
  for (const Type of ['mousedown', 'mouseup', 'auxclick'] as const) {
    Stage.addEventListener(Type, (Event) => Event.preventDefault(), { signal });
  }
  Stage.addEventListener(
    'wheel',
    (Event) => {
      Event.preventDefault();
      if (OnOverlay(Event) || !Point(Event).Inside) return;
      const { DX, DY } = WheelNotches(Event);
      Input.Wheel(DX, DY);
    },
    { signal, passive: false }
  );

  const OnKey = (Event: KeyboardEvent): void => {
    const LettingGo = Event.type === 'keydown' && IsLetGo(Event);
    if (!LettingGo && !HasKeyboard(Stage)) return;
    Event.preventDefault();
    Event.stopImmediatePropagation();
    if (LettingGo) Target.OnLetGo();
    else if (Event.type === 'keydown') Input.KeyDown(Event);
    else if (Event.type === 'keyup') Input.KeyUp(Event);
  };
  for (const Type of ['keydown', 'keyup', 'keypress'] as const) {
    window.addEventListener(Type, OnKey, { signal, capture: true });
  }

  // Whatever happens to a key from here on is not heard any more.
  const Lost = (): void => {
    Pressed = false;
    Input.LetGo();
    Target.OnKeyboard();
  };
  Stage.addEventListener('blur', Lost, { signal });
  Stage.addEventListener('focus', Target.OnKeyboard, { signal });
  window.addEventListener('blur', Lost, { signal });
  window.addEventListener('focus', Target.OnKeyboard, { signal });
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.hidden) Lost();
    },
    { signal }
  );

  return () => {
    Stop.abort();
    Input.LetGo();
    Input.Dispose();
  };
}
