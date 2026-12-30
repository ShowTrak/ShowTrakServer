// Remote Desktop: the small popover under one of the viewer's controls. A screen's number
// has what is known of that screen in it, an icon its name.

const GAP_PX = 6;

/** Show these lines under a control, the first of them as a title. */
export function ShowPopover(
  Popover: HTMLElement,
  Under: HTMLElement,
  Lines: readonly string[]
): void {
  const Room = Popover.parentElement?.getBoundingClientRect();
  if (!Room) return;
  Popover.replaceChildren(
    ...Lines.map((Text, At) => {
      const Line = document.createElement('div');
      if (At === 0) Line.className = 'remote-desktop-popover-title';
      Line.textContent = Text;
      return Line;
    })
  );
  Popover.classList.remove('d-none');
  // Inside the viewer, which is all there is in full screen.
  const Here = Under.getBoundingClientRect();
  const Middle = Here.left + Here.width / 2 - Room.left;
  const Most = Room.width - Popover.offsetWidth - GAP_PX;
  Popover.style.left = `${Math.max(GAP_PX, Math.min(Middle - Popover.offsetWidth / 2, Most))}px`;
  const Below = Here.bottom - Room.top + GAP_PX;
  const Fits = Below + Popover.offsetHeight <= Room.height;
  Popover.style.top = `${Fits ? Below : Here.top - Room.top - GAP_PX - Popover.offsetHeight}px`;
}

export function HidePopover(Popover: HTMLElement): void {
  Popover.classList.add('d-none');
}

/**
 * The name of the icon under the mouse, or of the one with the keyboard, at once. Their
 * places are looked at, as a button that is switched off hears nothing of a mouse and has
 * a name all the same.
 */
export function LabelIcons(Bar: HTMLElement, Popover: HTMLElement, signal: AbortSignal): void {
  let Named: HTMLElement | null = null;
  const Name = (Icon: HTMLElement | null): void => {
    if (Icon === Named) return;
    Named = Icon;
    // Its menu is in the same place, and says more.
    const Words = Icon?.getAttribute('aria-expanded') !== 'true' && Icon?.ariaLabel;
    if (Icon && Words) ShowPopover(Popover, Icon, [Words]);
    else HidePopover(Popover);
  };
  const Icons = (): HTMLElement[] => [
    ...Bar.querySelectorAll<HTMLElement>('.remote-desktop-icon:not(.d-none), [data-icon-label]'),
  ];
  const IconAt = ({ clientX: X, clientY: Y, target }: PointerEvent): HTMLElement | null => {
    // Over an open menu it is not on what lies behind that.
    if ((target as Element).closest('.remote-desktop-menu')) return null;
    const IsOn = (Icon: HTMLElement) => {
      const Box = Icon.getBoundingClientRect();
      return X >= Box.left && X < Box.right && Y >= Box.top && Y < Box.bottom;
    };
    return Icons().find(IsOn) ?? null;
  };

  Bar.addEventListener(
    'pointermove',
    (Event) => {
      // The numbers have their own words.
      if (!(Event.target as Element).closest('[role="radiogroup"]')) Name(IconAt(Event));
      else Named = null;
    },
    { signal }
  );
  Bar.addEventListener('pointerleave', () => Name(null), { signal });
  // It has been found, and what it is called may be something else now. Gone until the
  // pointer comes to it again.
  Bar.addEventListener('click', () => HidePopover(Popover), { signal });
  Bar.addEventListener(
    'focusin',
    (Event) => {
      const Icon = (Event.target as Element).closest<HTMLElement>(
        '.remote-desktop-icon, [data-icon-label]'
      );
      if (Icon?.matches(':focus-visible')) Name(Icon);
    },
    { signal }
  );
  Bar.addEventListener('focusout', () => Name(null), { signal });
}
