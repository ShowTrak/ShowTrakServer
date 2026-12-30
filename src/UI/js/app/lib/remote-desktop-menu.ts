// Remote Desktop: the small menus under the toolbar's buttons. A click opens one; a
// choice, Escape, Tab or a click anywhere else closes it, and the arrow keys move in
// it. An entry marked `aria-disabled` can be read and not chosen. Closed without a choice,
// a menu opened with the mouse gives the keyboard back to what had it: the client's
// screen, usually, where the next key is meant for.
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
  let Before: HTMLElement | null = null;
  const CloseUnchosen = (): void => {
    Show(false);
    (Before?.isConnected ? Before : Button).focus({ preventScroll: true });
  };
  // By the click the button has the keyboard already. A key gives no pointer first.
  Button.addEventListener(
    'pointerdown',
    () => {
      const { activeElement: Now, body } = document;
      if (!IsOpen()) Before = Now === body ? null : (Now as HTMLElement | null);
    },
    { signal }
  );
  Button.addEventListener(
    'click',
    (Event) => {
      if (Event.detail === 0) Before = null;
      if (IsOpen()) CloseUnchosen();
      else Show(true);
    },
    { signal }
  );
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
      else if (Event.key === 'Tab') {
        // On from the button, as the page has it.
        Show(false);
        Button.focus();
        return;
      } else if (Event.key === 'Escape') {
        CloseUnchosen();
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
