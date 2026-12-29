// In Show mode the view modal only shows what is monitored: the switches for it
// (displays, USB devices, applications, volumes, network, audio, system checks and
// FreeKiosk readings) and their conditions are locked, and say why when pointed at,
// focused or pressed. The server refuses the Web UI these changes in Show mode; on
// the desktop a stray click made them.
//
// A locked control is not `disabled`: a disabled one takes no focus and fires no
// click, so it could not explain itself. It carries aria-disabled instead, and what
// would change it is stopped on its way down to it, before any tab's own handler.
//
// The tabs redraw their cards on every report, so the lock is put on whatever is
// drawn rather than into each tab's markup.
//
// A button that cannot be pressed for a reason of its own (starting a service that
// takes administrator rights the client does not have) is explained in the same way,
// in either mode: its tab draws it with aria-disabled and data-blocked-reason.
import { AppMode } from './state';
import { Safe } from './utils';

const MODAL_ID = 'SHOWTRAK_CLIENT_INFO';
const CONTROLS = [
  'button.SHOWTRAK_TOGGLE_CRITICAL_USB',
  '.SHOWTRAK_AUDIO_CONDITIONS input',
  '.SHOWTRAK_AUDIO_CONDITIONS select',
].join(', ');
const BLOCKED = 'data-blocked-reason';
const EXPLAINED = `${CONTROLS}, button[${BLOCKED}]`;
// Marks the ones locked here, and keeps the tooltip each had. One that is disabled
// for a reason of its own is never marked, so it keeps its look and its tooltip.
const LOCKED = 'data-mode-locked';

const POPOVER_ID = 'MONITORING_LOCK_POPOVER';
const LOCK_TEXT = 'Edit mode is required to change this.';
// Between the control and the popover: the arrow's height.
const POPOVER_GAP = 9;
const SCREEN_MARGIN = 6;

type Control = HTMLButtonElement | HTMLInputElement | HTMLSelectElement;
type OpenedBy = 'hover' | 'tap' | 'focus';

let Popover: HTMLElement | null = null;
// The control the popover is open for, what opened it, and where its middle is.
let Anchor: Control | null = null;
let By: OpenedBy = 'hover';
let Middle = { X: 0, Y: 0 };

// What each field held when it got the focus, or was last allowed to change to.
const Settled = new WeakMap<Control, string>();

// readOnly has the browser itself refuse typing, arrow keys, the wheel, paste and
// drop. It means nothing on a tick, a button or a select: their events are stopped.
function IsTyped(Item: Control): Item is HTMLInputElement {
  return Item.tagName === 'INPUT' && Item.type !== 'checkbox' && Item.type !== 'radio';
}

function Lock(Item: Control): void {
  Item.setAttribute(LOCKED, Item.getAttribute('title') ?? '');
  // Empty rather than gone: the row's own tooltip would show through otherwise.
  Item.setAttribute('title', '');
  Item.setAttribute('aria-disabled', 'true');
  Item.setAttribute('aria-describedby', POPOVER_ID);
  if (IsTyped(Item)) Item.readOnly = true;
}

function Unlock(Item: Control): void {
  const Title = Item.getAttribute(LOCKED);
  if (Title) Item.setAttribute('title', Title);
  else Item.removeAttribute('title');
  Item.removeAttribute(LOCKED);
  Item.removeAttribute('aria-disabled');
  Item.removeAttribute('aria-describedby');
  if (IsTyped(Item)) Item.readOnly = false;
}

/** Bring the monitoring switches in line with the mode. */
export function ApplyMonitoringLock(): void {
  const Modal = document.getElementById(MODAL_ID);
  if (!Modal) return;
  const Locked = AppMode !== 'EDIT';
  if (Anchor && !ReasonFor(Anchor)) Close();
  for (const Item of Array.from(Modal.querySelectorAll<Control>(CONTROLS))) {
    if (Locked && !Item.disabled && !Item.hasAttribute(LOCKED)) Lock(Item);
    else if (!Locked && Item.hasAttribute(LOCKED)) Unlock(Item);
  }
}

/** The monitoring control or blocked button `Target` is, or is part of. */
function ControlOf(Target: EventTarget | null): Control | null {
  const Item = (Target as Element | null)?.closest?.<Control>(EXPLAINED);
  return Item && !Item.disabled && Item.closest(`#${MODAL_ID}`) ? Item : null;
}

// Why one of these cannot be used now, or null when it can. Goes by the mode, not by
// the mark, so there is no moment a control is open.
function ReasonFor(Item: Control): string | null {
  return Item.getAttribute(BLOCKED) || (AppMode === 'EDIT' ? null : LOCK_TEXT);
}

function LockedControlOf(Target: EventTarget | null): Control | null {
  const Item = ControlOf(Target);
  return Item && ReasonFor(Item) ? Item : null;
}

// ---- The popover ----------------------------------------------------------------
//
// One element for all of them, moved to the control it is about. A Bootstrap popover
// belongs to one element, which here is replaced by the next report.

function PopoverElement(): HTMLElement {
  if (Popover) return Popover;
  Popover = document.createElement('div');
  Popover.id = POPOVER_ID;
  Popover.className = 'popover fade SHOWTRAK_MON_POPOVER';
  Popover.setAttribute('role', 'tooltip');
  // Read out as the description of the control, never as text of the page.
  Popover.setAttribute('aria-hidden', 'true');
  SetText(Popover, LOCK_TEXT);
  document.body.appendChild(Popover);
  return Popover;
}

let Text = '';
function SetText(Element: HTMLElement, Next: string): void {
  if (Next === Text) return;
  Text = Next;
  Element.innerHTML = `<div class="popover-arrow"></div><div class="popover-body">${Safe(Next)}</div>`;
}

// Above the control, or below it where there is no room.
function Place(Item: Control): void {
  const Element = PopoverElement();
  SetText(Element, ReasonFor(Item) ?? LOCK_TEXT);
  const Rect = Item.getBoundingClientRect();
  Middle = { X: Rect.left + Rect.width / 2, Y: Rect.top + Rect.height / 2 };
  const Width = Element.offsetWidth;
  const Height = Element.offsetHeight;
  const Above = Rect.top - POPOVER_GAP - Height >= SCREEN_MARGIN;
  const Left = Math.max(
    SCREEN_MARGIN,
    Math.min(Middle.X - Width / 2, window.innerWidth - Width - SCREEN_MARGIN)
  );
  Element.classList.toggle('bs-popover-top', Above);
  Element.classList.toggle('bs-popover-bottom', !Above);
  Element.style.left = `${Left}px`;
  Element.style.top = `${Above ? Rect.top - POPOVER_GAP - Height : Rect.bottom + POPOVER_GAP}px`;
  const Arrow = Element.firstElementChild as HTMLElement;
  Arrow.style.left = `${Middle.X - Left - Arrow.offsetWidth / 2}px`;
}

function Open(Item: Control, Reason: OpenedBy): void {
  // Not while the modal is on its way out: nothing would close it again.
  if (!document.getElementById(MODAL_ID)?.classList.contains('show')) return;
  Anchor = Item;
  By = Reason;
  Place(Item);
  PopoverElement().classList.add('show');
}

function Close(): void {
  Anchor = null;
  Popover?.classList.remove('show');
}

function AtMiddle(): Control | null {
  return LockedControlOf(document.elementFromPoint(Middle.X, Middle.Y));
}

// The page moved or was redrawn under an open popover: keep up with the control, or
// close once it is out of sight. A redrawn control has its replacement in the same
// place: move on to that one, in the same frame, with the focus its predecessor had.
function Follow(): void {
  if (!Anchor) return;
  if (Anchor.isConnected) {
    Place(Anchor);
    if (AtMiddle() !== Anchor) Close();
    return;
  }
  const Next = AtMiddle();
  if (!Next) Close();
  else if (By !== 'focus') Open(Next, By);
  else if (document.activeElement === document.body) Next.focus({ preventScroll: true });
  else Close();
}

// ---- Events ---------------------------------------------------------------------

function Stop(Event: Event): void {
  Event.preventDefault();
  Event.stopImmediatePropagation();
}

// Everything that could change a locked control, stopped before it gets there.
function GuardControls(Modal: HTMLElement): void {
  // Every way of pressing a button or a tick ends in a click: mouse, tap, space,
  // enter, a label. Cancelling it also puts a tick back.
  Modal.addEventListener(
    'click',
    (Event) => {
      const Item = LockedControlOf(Event.target);
      if (!Item) return;
      Stop(Event);
      if (Anchor !== Item) Open(Item, document.activeElement === Item ? 'focus' : 'tap');
    },
    true
  );
  // A press opens a select's list, and moves the focus. A finger's press is its
  // touchend; without it no mouse events follow either.
  for (const Name of ['mousedown', 'touchend'] as const) {
    Modal.addEventListener(
      Name,
      (Event) => {
        if (LockedControlOf(Event.target)) Event.preventDefault();
      },
      { capture: true, passive: false }
    );
  }
  // Keys that open or change a select. Tab, Escape and shortcuts work as ever.
  Modal.addEventListener(
    'keydown',
    (Event) => {
      if (LockedControlOf(Event.target)?.tagName !== 'SELECT') return;
      const Shortcut = (Event.ctrlKey || Event.metaKey) && !Event.key.startsWith('Arrow');
      if (Shortcut || Event.key === 'Tab' || Event.key === 'Escape') return;
      Event.preventDefault();
    },
    true
  );
  // The way out for a change that began in Edit mode (a value half typed, a list left
  // open): it is not saved, and the field shows what it held before.
  for (const Name of ['input', 'change'] as const) {
    Modal.addEventListener(
      Name,
      (Event) => {
        const Item = ControlOf(Event.target);
        if (!Item) return;
        if (!ReasonFor(Item)) {
          if (Name === 'change') Settled.set(Item, Item.value);
          return;
        }
        Stop(Event);
        Item.value = Settled.get(Item) ?? Item.value;
      },
      true
    );
  }
}

// A mouse opens the popover by pointing, a finger or pen by a tap, a keyboard by
// focus, and each closes it by going elsewhere.
function WatchControls(Modal: HTMLElement): void {
  // Moving within a control counts too: the mouse may be resting on it when the mode
  // changes. A page that moves under a still mouse gives only the first of the two.
  for (const Name of ['pointerover', 'pointermove'] as const) {
    document.addEventListener(
      Name,
      (Event) => {
        if (Event.pointerType !== 'mouse') return;
        const Item = LockedControlOf(Event.target);
        if (Item && Item !== Anchor) Open(Item, 'hover');
        else if (!Item && Anchor && By !== 'focus') Close();
      },
      true
    );
  }
  document.documentElement.addEventListener('pointerleave', (Event) => {
    if (Event.pointerType === 'mouse' && By !== 'focus') Close();
  });
  document.addEventListener(
    'pointerdown',
    (Event) => {
      if (Anchor && LockedControlOf(Event.target) !== Anchor) Close();
    },
    true
  );
  // pointerup rather than the click, which the guard above cancels for a finger. A
  // finger that scrolled the page ends in pointercancel instead.
  document.addEventListener(
    'pointerup',
    (Event) => {
      if (Event.pointerType === 'mouse') return;
      const Item = LockedControlOf(Event.target);
      if (Item) Open(Item, 'tap');
    },
    true
  );
  Modal.addEventListener('focusin', (Event) => {
    const Item = ControlOf(Event.target);
    if (!Item) return;
    Settled.set(Item, Item.value);
    if (ReasonFor(Item)) Open(Item, 'focus');
  });
  Modal.addEventListener('focusout', (Event) => {
    if (By !== 'focus' || Event.target !== Anchor) return;
    // A redraw that takes the control away lands here first: let Follow move on.
    setTimeout(() => {
      if (By === 'focus' && Event.target === Anchor) Close();
    }, 0);
  });
  Modal.addEventListener('hide.bs.modal', Close);
  window.addEventListener('scroll', Follow, { capture: true, passive: true });
  window.addEventListener('resize', Follow);
}

export function InitMonitoringLock(): void {
  const Modal = document.getElementById(MODAL_ID);
  if (!Modal) return;
  // In the page from the start: every locked control names it as its description.
  PopoverElement();
  GuardControls(Modal);
  WatchControls(Modal);
  new MutationObserver(() => {
    if (AppMode !== 'EDIT') ApplyMonitoringLock();
    Follow();
  }).observe(Modal, { childList: true, subtree: true });
}
