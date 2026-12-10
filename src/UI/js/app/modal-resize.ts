// Modals that change size ease to it instead of jumping.
//
// A modal changes size when what is in it changes: the client view widens for
// its Terminal tab, a tab with more in it makes a dialog taller, a section
// opens. The browser lays the new size out at once; this module catches that
// (a ResizeObserver on each open modal's panel) before it is painted, and
// plays the panel from the size it was to the size it now is. What is inside
// is laid out at the new size throughout and the panel is clipped to the
// animated one, so nothing jumps about inside it.
//
// One place for every modal: nothing here knows which modal it is. Anything
// that has to do work once the size has settled (the Live Terminal fits its
// rows and columns to the pane) listens for MODAL_RESIZED_EVENT on the modal,
// and can ask IsModalResizing() in between.
//
// Left alone: a modal opening or closing (Bootstrap fades those), a size
// change that comes from the window being resized (that follows the window),
// and anybody who has asked for reduced motion.

/** Fired on a modal's element once its panel has finished easing to a new size. */
export const MODAL_RESIZED_EVENT = 'showtrak:modal-resized';

const RESIZING_CLASS = 'is-resizing';
const DURATION_MS = 220;
const EASING = 'cubic-bezier(0.22, 0.61, 0.36, 1)';
// Less than this either way is a pixel of rounding, not a change of size.
const EPSILON_PX = 1;
// A change this soon after the window was resized is the window's doing.
const WINDOW_RESIZE_QUIET_MS = 300;

interface Size {
  Width: number;
  Height: number;
}

interface Tracked {
  Panel: HTMLElement;
  Observer: ResizeObserver;
  Size: Size | null;
  Running: Animation | null;
}

const Open = new Map<HTMLElement, Tracked>();
let LastWindowResize = 0;

function ReducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function Measure(Panel: HTMLElement): Size {
  return { Width: Panel.offsetWidth, Height: Panel.offsetHeight };
}

function Differs(A: Size, B: Size): boolean {
  return Math.abs(A.Width - B.Width) > EPSILON_PX || Math.abs(A.Height - B.Height) > EPSILON_PX;
}

/** Whether the modal `Element` is in, if any, is easing to a new size right now. */
export function IsModalResizing(Element: Element | null): boolean {
  const Modal = Element ? Element.closest('.modal') : null;
  return !!Modal && Modal.classList.contains(RESIZING_CLASS);
}

function Play(Modal: HTMLElement, Entry: Tracked, From: Size, To: Size): void {
  const { Panel } = Entry;
  Modal.classList.add(RESIZING_CLASS);
  // Not watched while it plays: every frame of it is a "new size", and setting
  // one from inside the observer's own callback is a loop the browser reports.
  Entry.Observer.unobserve(Panel);
  const Running = Panel.animate(
    [
      { width: `${From.Width}px`, height: `${From.Height}px` },
      { width: `${To.Width}px`, height: `${To.Height}px` },
    ],
    { duration: DURATION_MS, easing: EASING }
  );
  Entry.Running = Running;
  Entry.Size = To;
  const Done = (): void => {
    if (Entry.Running !== Running) return;
    Entry.Running = null;
    if (!Open.has(Modal)) return;
    // What it is now, without the animation holding it: the content may have
    // changed again while it played.
    const Now = Measure(Panel);
    if (Differs(Now, To) && !ReducedMotion()) {
      Play(Modal, Entry, To, Now);
      return;
    }
    Entry.Size = Now;
    Modal.classList.remove(RESIZING_CLASS);
    Entry.Observer.observe(Panel);
    Modal.dispatchEvent(new CustomEvent(MODAL_RESIZED_EVENT));
  };
  Running.addEventListener('finish', Done);
  Running.addEventListener('cancel', Done);
}

function Track(Modal: HTMLElement): void {
  if (Open.has(Modal)) return;
  const Panel = Modal.querySelector<HTMLElement>(':scope > .modal-dialog > .modal-content');
  if (!Panel) return;
  const Entry: Tracked = {
    Panel,
    Size: Measure(Panel),
    Running: null,
    Observer: new ResizeObserver(() => {
      if (Entry.Running) return;
      const Now = Measure(Panel);
      const Before = Entry.Size;
      Entry.Size = Now;
      if (!Before || !Differs(Before, Now)) return;
      if (ReducedMotion() || Date.now() - LastWindowResize < WINDOW_RESIZE_QUIET_MS) return;
      // A panel with nothing laid out (hidden for a moment) is not a size to
      // ease from or to.
      if (!Before.Width || !Before.Height || !Now.Width || !Now.Height) return;
      Play(Modal, Entry, Before, Now);
    }),
  };
  Open.set(Modal, Entry);
  Entry.Observer.observe(Panel);
}

function Untrack(Modal: HTMLElement): void {
  const Entry = Open.get(Modal);
  if (!Entry) return;
  Open.delete(Modal);
  Entry.Observer.disconnect();
  if (Entry.Running) Entry.Running.cancel();
  Modal.classList.remove(RESIZING_CLASS);
}

function ModalOf(Event: Event): HTMLElement | null {
  const Target = Event.target;
  return Target instanceof HTMLElement && Target.classList.contains('modal') ? Target : null;
}

export function InitModalResize(): void {
  if (typeof ResizeObserver !== 'function') return;
  window.addEventListener('resize', () => {
    LastWindowResize = Date.now();
  });
  // From when it has finished opening: its opening is Bootstrap's to animate.
  document.addEventListener('shown.bs.modal', (Event) => {
    const Modal = ModalOf(Event);
    if (Modal) Track(Modal);
  });
  document.addEventListener('hide.bs.modal', (Event) => {
    const Modal = ModalOf(Event);
    if (Modal) Untrack(Modal);
  });
}
