// The Files tab: its menu, from a right click or from a button. One at a time; a choice,
// Escape, Tab or a click anywhere else closes it, and the keyboard goes back to where it
// was.
import { PlaceMenu } from '@showtrak/protocol/ui/menu-placement';

const EDGE_PX = 6;

export interface MenuEntry {
  Title: string;
  Icon?: string;
  /** The shortcut that does the same, as this machine writes it. */
  Keys?: string;
  Disabled?: boolean;
  /** One of several, or on and off: with a tick, or room for one. */
  Checked?: boolean;
  Danger?: boolean;
  Run(): void;
}
/** An entry, a line between two groups, or nothing. */
export type MenuRow = MenuEntry | '-' | false;

/** No line at either end, nor two in a row. */
export function TidyRows(Rows: readonly MenuRow[]): (MenuEntry | '-')[] {
  const Tidy: (MenuEntry | '-')[] = [];
  for (const Row of Rows) {
    if (!Row || (Row === '-' && (!Tidy.length || Tidy.at(-1) === '-'))) continue;
    Tidy.push(Row);
  }
  if (Tidy.at(-1) === '-') Tidy.pop();
  return Tidy;
}

export class FilesMenu {
  private Open: { Element: HTMLElement; Stop: AbortController; Before: HTMLElement | null } | null =
    null;

  constructor(
    private readonly Root: HTMLElement,
    signal: AbortSignal
  ) {
    signal.addEventListener('abort', () => this.Close(false));
  }

  get IsOpen(): boolean {
    return this.Open !== null;
  }

  Close(GiveBack = true): void {
    const { Open } = this;
    if (!Open) return;
    this.Open = null;
    Open.Stop.abort();
    Open.Element.remove();
    if (GiveBack && Open.Before?.isConnected) Open.Before.focus({ preventScroll: true });
  }

  /** At a place on the page. */
  Show(X: number, Y: number, Rows: readonly MenuRow[]): void {
    this.Close();
    const Entries = TidyRows(Rows);
    if (!Entries.length) return;
    const Element = document.createElement('div');
    Element.className = 'files-menu';
    Element.role = 'menu';
    Element.tabIndex = -1;
    const Runs = new Map<HTMLElement, MenuEntry>();
    for (const Entry of Entries) {
      if (Entry === '-') {
        Element.append(document.createElement('hr'));
        continue;
      }
      const Row = this.MakeRow(Entry);
      Runs.set(Row, Entry);
      Element.append(Row);
    }
    const Stop = new AbortController();
    const Before = document.activeElement as HTMLElement | null;
    this.Open = { Element, Stop, Before: this.Root.contains(Before) ? Before : null };
    this.Root.append(Element);
    const Room = this.Root.getBoundingClientRect();
    const { Left, Top } = PlaceMenu(
      { X: X - Room.left, Y: Y - Room.top },
      { Width: Element.offsetWidth, Height: Element.offsetHeight },
      { MinX: EDGE_PX, MinY: EDGE_PX, MaxX: Room.width - EDGE_PX, MaxY: Room.height - EDGE_PX }
    );
    Element.style.left = `${Left}px`;
    Element.style.top = `${Top}px`;
    this.Wire(Element, Runs, Stop.signal);
    Element.focus({ preventScroll: true });
  }

  /** Under a button. */
  ShowUnder(Button: HTMLElement, Rows: readonly MenuRow[]): void {
    const Here = Button.getBoundingClientRect();
    this.Show(Here.left, Here.bottom + 4, Rows);
  }

  private MakeRow(Entry: MenuEntry): HTMLElement {
    const Row = document.createElement('button');
    Row.type = 'button';
    Row.className = 'files-menu-row';
    Row.role = Entry.Checked === undefined ? 'menuitem' : 'menuitemcheckbox';
    if (Entry.Checked !== undefined) Row.ariaChecked = String(Entry.Checked);
    Row.disabled = Entry.Disabled === true;
    Row.classList.toggle('is-danger', Entry.Danger === true);
    const Icon = document.createElement('i');
    const Glyph = Entry.Checked === undefined ? Entry.Icon : Entry.Checked && 'bi-check-lg';
    Icon.className = Glyph ? `bi ${Glyph}` : 'bi';
    Icon.ariaHidden = 'true';
    const Title = document.createElement('span');
    Title.className = 'files-menu-title';
    Title.textContent = Entry.Title;
    const Keys = document.createElement('span');
    Keys.className = 'files-menu-keys';
    Keys.textContent = Entry.Keys ?? '';
    Row.append(Icon, Title, Keys);
    return Row;
  }

  private Wire(
    Element: HTMLElement,
    Runs: ReadonlyMap<HTMLElement, MenuEntry>,
    signal: AbortSignal
  ): void {
    Element.addEventListener(
      'click',
      (Event) => {
        const Row = (Event.target as Element).closest<HTMLElement>('.files-menu-row');
        const Entry = Row && Runs.get(Row);
        if (!Entry) return;
        this.Close();
        Entry.Run();
      },
      { signal }
    );
    Element.addEventListener(
      'pointermove',
      (Event) => {
        const Row = (Event.target as Element).closest<HTMLButtonElement>('.files-menu-row');
        if (Row && !Row.disabled && Row !== document.activeElement) {
          Row.focus({ preventScroll: true });
        }
      },
      { signal }
    );
    Element.addEventListener(
      'keydown',
      (Event) => {
        const Rows = [...Runs.keys()].filter((Row) => !(Row as HTMLButtonElement).disabled);
        const At = Rows.indexOf(document.activeElement as HTMLElement);
        const Next = {
          ArrowDown: (At + 1) % Rows.length,
          ArrowUp: (At < 0 ? Rows.length : At + Rows.length) - 1,
          Home: 0,
          End: Rows.length - 1,
        }[Event.key];
        // It is the menu's, and not that of what lies behind it.
        Event.stopPropagation();
        if (Next !== undefined) Rows[Next % Rows.length]?.focus();
        else if (Event.key === 'Escape' || Event.key === 'Tab') this.Close();
        else return;
        Event.preventDefault();
      },
      { signal }
    );
    Element.addEventListener(
      'contextmenu',
      (Event) => {
        Event.preventDefault();
        Event.stopPropagation();
      },
      { signal }
    );
    document.addEventListener(
      'pointerdown',
      (Event) => {
        if (!Element.contains(Event.target as Node | null)) this.Close(false);
      },
      { signal, capture: true }
    );
    window.addEventListener('blur', () => this.Close(false), { signal });
  }
}
