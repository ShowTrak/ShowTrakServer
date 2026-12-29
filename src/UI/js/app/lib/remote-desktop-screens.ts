// Remote Desktop: which of the client's screens is shown. A slider with nothing but
// the numbers Identify paints on them; what a screen is called and how large it is
// comes up beside the number under the mouse, or the one with the keyboard.
//
// It is one choice, as radio buttons are: Tab reaches the chosen number, and the arrow
// keys move the choice.
import type { ScreenOption } from './remote-desktop-model';

export interface ScreenPicker {
  /** Show these, with one of them chosen. Nothing is made again unless they changed. */
  Draw(Screens: readonly ScreenOption[], Shown: number | null, Disabled: boolean): void;
  HidePopover(): void;
}

/** Everything about a screen in one line, for whoever cannot see the popover. */
export function DescribeScreen(Screen: ScreenOption): string {
  return [`Screen ${Screen.Number}`, Screen.Name, Screen.Size, Screen.Primary && 'Primary']
    .filter(Boolean)
    .join(', ');
}

/** The popover's two lines: what it is called, and what is known of it. */
export function ScreenPopoverLines(Screen: ScreenOption): [string, string] {
  const Known = [Screen.Size, Screen.Primary ? 'Primary' : ''].filter(Boolean);
  return [Screen.Name || `Screen ${Screen.Number}`, Known.join(' · ')];
}

/** Where an arrow key takes the choice, round the ends. Null for any other key. */
export function NextChoice(Key: string, At: number, Count: number): number | null {
  if (Count < 1) return null;
  if (Key === 'ArrowRight' || Key === 'ArrowDown') return (At + 1) % Count;
  if (Key === 'ArrowLeft' || Key === 'ArrowUp') return (At - 1 + Count) % Count;
  if (Key === 'Home') return 0;
  return Key === 'End' ? Count - 1 : null;
}

const GAP_PX = 6;

/**
 * `OnPick` hears of a number that was not the chosen one, and whether the keyboard
 * chose it. Everything it listens to ends with `signal`.
 */
export function CreateScreenPicker(
  Track: HTMLElement,
  Popover: HTMLElement,
  OnPick: (Number: number, ByKeyboard: boolean) => void,
  signal: AbortSignal
): ScreenPicker {
  let Screens: readonly ScreenOption[] = [];
  let Buttons: HTMLButtonElement[] = [];
  let Made = '';

  const HidePopover = (): void => Popover.classList.add('d-none');
  const IndexOf = (Event: Event): number =>
    Buttons.findIndex((Button) => Button.contains(Event.target as Node | null));

  const ShowPopover = (At: number): void => {
    const [Screen, Button] = [Screens[At], Buttons[At]];
    const Room = Popover.parentElement?.getBoundingClientRect();
    if (!Screen || !Button || !Room) return;
    const [Name, Known] = ScreenPopoverLines(Screen);
    const Title = document.createElement('div');
    Title.className = 'remote-desktop-popover-title';
    Title.textContent = Name;
    const Detail = document.createElement('div');
    Detail.textContent = Known;
    Popover.replaceChildren(Title, ...(Known ? [Detail] : []));
    Popover.classList.remove('d-none');
    // Under its number, and inside the viewer, which is all there is in full screen.
    const Here = Button.getBoundingClientRect();
    const Middle = Here.left + Here.width / 2 - Room.left;
    const Most = Room.width - Popover.offsetWidth - GAP_PX;
    Popover.style.left = `${Math.max(GAP_PX, Math.min(Middle - Popover.offsetWidth / 2, Most))}px`;
    Popover.style.top = `${Here.bottom - Room.top + GAP_PX}px`;
  };

  Track.addEventListener(
    'click',
    (Event) => {
      const Picked = Screens[IndexOf(Event)];
      HidePopover();
      if (Picked && Track.dataset.shown !== String(Picked.Number)) OnPick(Picked.Number, false);
    },
    { signal }
  );
  Track.addEventListener(
    'keydown',
    (Event) => {
      const To = NextChoice(Event.key, IndexOf(Event), Buttons.length);
      const Picked = To === null ? undefined : Screens[To];
      if (!Picked) return;
      // Not the page's arrows.
      Event.preventDefault();
      Event.stopPropagation();
      Buttons[To!]!.focus();
      if (Track.dataset.shown !== String(Picked.Number)) OnPick(Picked.Number, true);
    },
    { signal }
  );
  Track.addEventListener('pointerover', (Event) => ShowPopover(IndexOf(Event)), { signal });
  Track.addEventListener('pointerleave', HidePopover, { signal });
  Track.addEventListener(
    'focusin',
    (Event) => {
      if ((Event.target as Element).matches(':focus-visible')) ShowPopover(IndexOf(Event));
    },
    { signal }
  );
  Track.addEventListener('focusout', HidePopover, { signal });

  const Make = (): void => {
    for (const Button of Buttons) Button.remove();
    HidePopover();
    Buttons = Screens.map((Screen) => {
      const Button = document.createElement('button');
      Button.type = 'button';
      Button.className = 'st-segmented-toggle-btn';
      Button.setAttribute('role', 'radio');
      Button.setAttribute('aria-label', DescribeScreen(Screen));
      Button.dataset.screen = String(Screen.Number);
      Button.textContent = String(Screen.Number);
      return Button;
    });
    Track.append(...Buttons);
  };

  return {
    HidePopover,
    Draw(Next, Shown, Disabled) {
      Screens = Next;
      const Wanted = JSON.stringify(Next.map((Screen) => [Screen.Number, DescribeScreen(Screen)]));
      if (Wanted !== Made) {
        Made = Wanted;
        Make();
      }
      // One screen is no choice.
      Track.classList.toggle('d-none', Next.length < 2);
      Track.dataset.shown = String(Shown ?? '');
      const Chosen = Next.findIndex((Screen) => Screen.Number === Shown);
      Slide(Track, Chosen);
      Buttons.forEach((Button, At) => {
        Button.classList.toggle('is-active', At === Chosen);
        Button.setAttribute('aria-checked', At === Chosen ? 'true' : 'false');
        Button.tabIndex = At === Math.max(0, Chosen) ? 0 : -1;
        Button.disabled = Disabled;
      });
    },
  };
}

/** Put a slider's shape under one of its choices, or away with -1. */
export function Slide(Track: HTMLElement, At: number): void {
  Track.classList.toggle('has-choice', At >= 0);
  if (At >= 0) Track.style.setProperty('--rd-at', String(At));
}
