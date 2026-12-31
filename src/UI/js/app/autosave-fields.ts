// The DOM half of lib/autosave-form.ts: which events of a form's controls save, and
// how a value that was refused is shown, in red on its own box with the reason
// underneath.
import { Notify } from './selection-init';
import type { AutosaveForm } from './lib/autosave-form';

const ERROR_CLASS = 'field-error';

// --- Errors on a field ---------------------------------------------------------

// The message each control should be showing; what is drawn catches up with it.
const Wanted = new Map<HTMLElement, string>();

// A message that appears between a press and its release moves what is below it,
// and the click lands on nothing. So it waits for the release.
let Pressed = false;
let WatchingPointer = false;
const AfterRelease: Array<() => void> = [];

function Release(): void {
  Pressed = false;
  // Behind the click, which follows the release.
  setTimeout(() => {
    for (const Run of AfterRelease.splice(0)) Run();
  }, 0);
}

function WatchPointer(): void {
  if (WatchingPointer) return;
  WatchingPointer = true;
  document.addEventListener('pointerdown', () => (Pressed = true), true);
  for (const Type of ['pointerup', 'pointercancel', 'dragstart']) {
    document.addEventListener(Type, Release, true);
  }
  window.addEventListener('blur', Release);
}

// What the message goes under: the whole box a control is drawn as.
function BoxOf(Control: HTMLElement): HTMLElement {
  return (
    Control.closest<HTMLElement>('.input-group, .mac-address-add') ||
    Control.closest<HTMLElement>('.form-floating, .field-box') ||
    Control
  );
}

function Draw(Control: HTMLElement): void {
  if (!Control.isConnected) {
    Wanted.delete(Control);
    return;
  }
  const Message = Wanted.get(Control);
  const ID = `${Control.id}_ERROR`;
  const Existing = document.getElementById(ID);
  Control.classList.toggle('is-invalid', !!Message);
  if (!Message) {
    Existing?.remove();
    Control.removeAttribute('aria-invalid');
    Control.removeAttribute('aria-describedby');
    return;
  }
  Control.setAttribute('aria-invalid', 'true');
  Control.setAttribute('aria-describedby', ID);
  const Line = Existing || document.createElement('div');
  if (!Existing) {
    Line.id = ID;
    Line.className = ERROR_CLASS;
    Line.setAttribute('role', 'alert');
    BoxOf(Control).after(Line);
  }
  const Text = /[.!?]$/.test(Message) ? Message : `${Message}.`;
  if (Line.textContent !== Text) Line.textContent = Text;
}

/**
 * Show why a control's value was refused, or take that away (null). False when
 * there is no such control. When it is on a tab that is not open, the message is
 * also given as an alert; it is still on the box when the tab is opened again.
 */
export function ShowFieldError(Selector: string, Message: string | null): boolean {
  const Control = document.querySelector<HTMLElement>(Selector);
  if (!Control) return false;
  if (Message === null) {
    if (!Wanted.delete(Control)) return true;
  } else {
    Wanted.set(Control, Message);
  }
  const Update = () => {
    Draw(Control);
    if (Message !== null && Wanted.get(Control) === Message && !Control.offsetParent) {
      void Notify(Message, 'error');
    }
  };
  if (Pressed) AfterRelease.push(Update);
  else Update();
  return true;
}

/** Take the errors off every control inside. */
export function ClearFieldErrors(Selector: string): void {
  for (const Control of [...Wanted.keys()]) {
    if (Control.isConnected && !Control.closest(Selector)) continue;
    Wanted.delete(Control);
    Draw(Control);
  }
}

// --- Saving --------------------------------------------------------------------

/**
 * Save a form's controls as they are edited: `change` is Enter or leaving a text
 * box, picking from a dropdown, letting go of a slider. Enter on a value that was
 * refused, which changes nothing, tries it again.
 */
export function BindAutosaveFields(
  Root: string,
  Controls: string,
  Namespace: string,
  Form: () => AutosaveForm | null
): void {
  WatchPointer();
  $(Root)
    .on(`change.${Namespace}`, Controls, () => void Form()?.Commit())
    .on(`input.${Namespace}`, Controls, () => Form()?.Typed())
    .on(`keydown.${Namespace}`, Controls, (Event) => {
      if (Event.key === 'Enter') void Form()?.Retry();
    });
}
