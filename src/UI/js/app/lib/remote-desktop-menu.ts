// Remote Desktop: the small menus under the toolbar's buttons. A click opens one; a
// choice, Escape, Tab or a click anywhere else closes it, and the arrow keys move in
// it. An entry marked `aria-disabled` can be read and not chosen.
const EDGE_PX = 8;

// Inside the viewer, which cuts off what sticks out: moved in from the right edge,
// and scrolling if there is not the height for all of it.
function Place(Menu: HTMLElement): void {
  Menu.style.left = '';
  Menu.style.maxHeight = '';
  const Room = Menu.closest('.remote-desktop')?.getBoundingClientRect();
  if (!Room) return;
  const Here = Menu.getBoundingClientRect();
  const Over = Math.max(0, Here.right - Room.right);
  Menu.style.left = `${-Math.min(Over, Math.max(0, Here.left - Room.left))}px`;
  const Bottom = Math.min(Room.bottom, window.innerHeight - EDGE_PX);
  Menu.style.maxHeight = `${Math.max(0, Bottom - Here.top)}px`;
}

/** Open or close one. Opening leaves it to the caller where the keyboard goes. */
export function ShowMenu(Button: HTMLElement, Menu: HTMLElement, Open: boolean): void {
  Menu.classList.toggle('d-none', !Open);
  Button.setAttribute('aria-expanded', Open ? 'true' : 'false');
  if (Open) Place(Menu);
}

/** Everything it listens to ends with `signal`. */
export function WireMenu(
  Button: HTMLElement,
  Menu: HTMLElement,
  OnChoose: (Item: HTMLElement) => void,
  signal: AbortSignal
): void {
  const Items = () => Array.from(Menu.querySelectorAll<HTMLElement>('.remote-desktop-menu-item'));
  const IsOpen = () => !Menu.classList.contains('d-none');
  const Show = (Open: boolean): void => {
    ShowMenu(Button, Menu, Open);
    if (!Open) return;
    const All = Items();
    (All.find((Item) => Item.getAttribute('aria-checked') === 'true') ?? All[0])?.focus();
  };
  Button.addEventListener('click', () => Show(!IsOpen()), { signal });
  Menu.addEventListener(
    'click',
    (Event) => {
      const Item = (Event.target as Element).closest<HTMLElement>('.remote-desktop-menu-item');
      if (!Item || Item.getAttribute('aria-disabled') === 'true') return;
      Show(false);
      Button.focus();
      OnChoose(Item);
    },
    { signal }
  );
  Menu.addEventListener(
    'keydown',
    (Event) => {
      const All = Items();
      const At = All.indexOf(document.activeElement as HTMLElement);
      const Next = {
        ArrowDown: (At + 1) % All.length,
        ArrowUp: (At - 1 + All.length) % All.length,
        Home: 0,
        End: All.length - 1,
      }[Event.key];
      if (Next !== undefined) All[Next]?.focus();
      else if (Event.key === 'Escape' || Event.key === 'Tab') {
        Show(false);
        Button.focus();
        // On from the button, as the page has it.
        if (Event.key === 'Tab') return;
      } else {
        return;
      }
      // Not the dialog's Escape, nor the app's arrows.
      Event.preventDefault();
      Event.stopPropagation();
    },
    { signal }
  );
  document.addEventListener(
    'pointerdown',
    (Event) => {
      const Target = Event.target as Node | null;
      if (IsOpen() && !Menu.contains(Target) && !Button.contains(Target)) Show(false);
    },
    { signal, capture: true }
  );
}
