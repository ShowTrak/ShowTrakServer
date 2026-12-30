// The Files tab: what is in a folder, as a list or a grid, and what of it is chosen.
//
// Only what can be seen is on the page, so a folder of a hundred thousand files scrolls
// like one of ten. The keyboard stays on the list itself, and not on an entry, for the
// same reason: the entry may not be there.
import { NextTypeaheadBuffer } from '@showtrak/protocol/ui/menu-typeahead';
import {
  DescribeItem,
  DescribeModified,
  DescribeSize,
  DescribeType,
  PictureOf,
  StemLength,
  type FileItem,
} from './files-model';
import { EvenRows, NameMeasure, RowsOf, RowsTouched, type FileRows } from './files-rows';

export type FilesLook = 'list' | 'grid';

const ROW_PX = 30;
const HEAD_PX = 28;
/** Of a grid: a cell with one line of name, what another adds, and what is beside the name. */
const CELL_PX = { Width: 108, Height: 78, Line: 16, Beside: 23 };
/** Between the cells of a grid, and around them (`.is-grid .files-body`). */
const GUTTER_PX = 8;
/** Entries beyond the edge that are there already when it is scrolled. */
const SPARE_ROWS = 6;
const LASSO_AFTER_PX = 5;

/** The first and the last column that a stretch touches, of columns this far apart. */
function Touched(From: number, To: number, Step: number, Gutter: number): [number, number] {
  const First = Math.floor(From / Step) + (From % Step > Step - Gutter ? 1 : 0);
  return [First, Math.floor(To / Step)];
}

export interface FilesListHooks {
  Open(Item: FileItem): void;
  /** Another selection. */
  OnChoose(): void;
  Rename(Item: FileItem, Name: string): void;
}

interface Lasso {
  /** Where it began, in the list and not on the page. */
  X: number;
  Y: number;
  /** Where the mouse is now, on the page. */
  At: { X: number; Y: number };
  IsOn: boolean;
  /** What stays chosen besides what it catches. */
  Kept: ReadonlySet<string>;
  /** What was under it: chosen alone when it turns out to be a click. */
  Under: FileItem | null;
}

const IsMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);
/** The key that goes with a shortcut on this machine. */
export const IsCommand = (Event: { metaKey: boolean; ctrlKey: boolean }): boolean =>
  IsMac ? Event.metaKey : Event.ctrlKey;

export class FilesList {
  private Look: FilesLook = 'list';
  private Shown: readonly FileItem[] = [];
  private Rows: FileRows = EvenRows(0, ROW_PX);
  private readonly WidthOfName = NameMeasure(() => {
    const { fontFamily } = getComputedStyle(this.Scroller);
    const Size = getComputedStyle(document.documentElement).getPropertyValue('--fs-sm');
    return `${Size.trim() || '12px'} ${fontFamily}`;
  });
  private Index = new Map<string, number>();
  private Selected = new Set<string>();
  private Cut: ReadonlySet<string> = new Set();
  /** Where the keyboard is, and where a range with Shift begins. */
  private Focus: string | null = null;
  private Anchor: string | null = null;
  private readonly Drawn = new Map<number, HTMLElement>();
  private Renaming: { Name: string; Input: HTMLInputElement } | null = null;
  /** The mouse button is down on something. */
  private IsPressed = false;
  private Band: Lasso | null = null;
  private Typed = '';
  private TypedAt = 0;
  private DropOn: string | null = null;
  private readonly Observer: ResizeObserver;

  constructor(
    readonly Scroller: HTMLElement,
    private readonly Head: HTMLElement,
    private readonly Body: HTMLElement,
    private readonly LassoBox: HTMLElement,
    private readonly Hooks: FilesListHooks,
    signal: AbortSignal
  ) {
    this.Observer = new ResizeObserver(() => this.Resize());
    this.Observer.observe(Scroller);
    signal.addEventListener('abort', () => this.Observer.disconnect());
    Scroller.addEventListener('scroll', () => this.Draw(), { signal, passive: true });
    Body.addEventListener(
      'dblclick',
      (Event) => {
        const Item = this.ItemOf(Event.target);
        if (Item && !this.Renaming) this.Hooks.Open(Item);
      },
      { signal }
    );
    this.WirePointer(signal);
  }

  // --- What is shown ----------------------------------------------------------------------

  get Items(): readonly FileItem[] {
    return this.Shown;
  }

  get Chosen(): FileItem[] {
    if (!this.Selected.size) return [];
    return this.Shown.filter(({ Name }) => this.Selected.has(Name));
  }

  get IsBusy(): boolean {
    return this.Renaming !== null || this.IsPressed || this.Band?.IsOn === true;
  }

  SetItems(Items: readonly FileItem[]): void {
    this.Shown = Items;
    this.Index = new Map(Items.map(({ Name }, At) => [Name, At]));
    // What is gone is no longer chosen.
    for (const Name of this.Selected) if (!this.Index.has(Name)) this.Selected.delete(Name);
    this.Redraw();
    this.Hooks.OnChoose();
  }

  SetLook(Look: FilesLook): void {
    this.Look = Look;
    this.Scroller.classList.toggle('is-grid', Look === 'grid');
    this.Redraw();
    if (this.Focus) this.Reveal(this.Focus);
  }

  /** Those that were cut, and wait to be pasted. */
  SetCut(Names: ReadonlySet<string>): void {
    this.Cut = Names;
    this.Redraw();
  }

  /** The folder that something would be dropped on. */
  MarkDrop(Name: string | null): void {
    if (this.DropOn === Name) return;
    this.DropOn = Name;
    this.Mark();
  }

  ItemOf(Target: EventTarget | null): FileItem | null {
    const Element = (Target as Element | null)?.closest?.<HTMLElement>('.files-item');
    return Element ? (this.Shown[Number(Element.dataset.at)] ?? null) : null;
  }

  // --- Where things are -------------------------------------------------------------------

  private get Columns(): number {
    if (this.Look === 'list') return 1;
    return Math.max(
      1,
      Math.floor((this.Body.clientWidth + GUTTER_PX) / (CELL_PX.Width + GUTTER_PX))
    );
  }

  /** What is left free after each of them, to the right and below. */
  private get Gutter(): number {
    return this.Look === 'list' ? 0 : GUTTER_PX;
  }

  /** After anything that changes which items there are, or how many fit beside each other. */
  private PlaceRows(): void {
    if (this.Look === 'list') {
      this.Rows = EvenRows(this.Shown.length, ROW_PX);
      return;
    }
    const Room = Math.floor(this.ColumnWidth - GUTTER_PX) - CELL_PX.Beside;
    const HeightOf = ({ Name }: FileItem) =>
      CELL_PX.Height + (this.WidthOfName(Name) > Room ? CELL_PX.Line : 0);
    this.Rows = RowsOf(this.Shown, this.Columns, HeightOf, GUTTER_PX);
  }

  /** From one column to the next. */
  private get ColumnWidth(): number {
    return (this.Body.clientWidth + this.Gutter) / this.Columns;
  }

  private get Top(): number {
    return this.Look === 'list' ? HEAD_PX : 0;
  }

  private Place(Element: HTMLElement, At: number): void {
    const { Columns, ColumnWidth, Rows, Gutter } = this;
    const Left = Math.round((At % Columns) * ColumnWidth);
    const Row = Math.floor(At / Columns);
    Element.style.transform = `translate(${Left}px, ${Rows.TopOf(Row)}px)`;
    if (!Gutter) return;
    Element.style.width = `${Math.floor(ColumnWidth - Gutter)}px`;
    Element.style.height = `${Rows.HeightOf(Row)}px`;
  }

  /**
   * Nothing is made again for it: the dialog grows as the tab opens, and what is under
   * the mouse between two clicks has to stay the same thing.
   */
  private Resize(): void {
    if (this.Look === 'grid') {
      this.PlaceRows();
      for (const [At, Element] of this.Drawn) this.Place(Element, At);
    }
    this.Draw();
  }

  private Redraw(): void {
    const Kept = this.Renaming ? this.Index.get(this.Renaming.Name) : undefined;
    for (const [At, Element] of this.Drawn) {
      if (At === Kept && Element.contains(this.Renaming!.Input)) continue;
      Element.remove();
      this.Drawn.delete(At);
    }
    this.Head.classList.toggle('d-none', this.Look === 'grid');
    this.PlaceRows();
    this.Draw();
  }

  private Draw(): void {
    const { Columns, Rows, Drawn, Scroller } = this;
    this.Body.style.height = `${Rows.Height}px`;
    const { scrollTop: Above, clientHeight: Seen } = Scroller;
    const From = Math.max(0, Rows.RowAt(Above) - SPARE_ROWS) * Columns;
    const To = Math.min(this.Shown.length, (Rows.RowAt(Above + Seen) + 1 + SPARE_ROWS) * Columns);
    for (const [At, Element] of Drawn) {
      if (At >= From && At < To) continue;
      if (this.Renaming && Element.contains(this.Renaming.Input)) continue;
      Element.remove();
      Drawn.delete(At);
    }
    const Made: HTMLElement[] = [];
    for (let At = From; At < To; At += 1) {
      if (Drawn.has(At)) continue;
      const Element = this.Make(this.Shown[At]!, At);
      this.Place(Element, At);
      Drawn.set(At, Element);
      Made.push(Element);
    }
    this.Body.append(...Made);
    this.Mark();
  }

  private Make(Item: FileItem, At: number): HTMLElement {
    const Element = document.createElement('div');
    const Put = (Class: string, Text: string, Into: HTMLElement = Element): HTMLElement => {
      const Part = document.createElement('span');
      Part.className = Class;
      Part.textContent = Text;
      Into.append(Part);
      return Part;
    };
    Element.className = 'files-item';
    Element.id = `FILES_ITEM_${At}`;
    Element.dataset.at = String(At);
    Element.role = 'option';
    Element.title = DescribeItem(Item);
    Element.classList.toggle('is-blocked', Item.Blocked || Item.Unusable);
    Element.classList.toggle('is-hidden', Item.Hidden);
    const Name = Put('files-name', '');
    const { Icon, Look } = PictureOf(Item);
    const Picture = Put(`files-icon bi ${Icon}`, '', Name);
    Picture.dataset.look = Look;
    Picture.ariaHidden = 'true';
    // On the picture, where it is in the way of no name.
    const Badge =
      Item.Blocked || Item.Unusable ? 'bi-lock-fill' : Item.Admin ? 'bi-shield-fill' : '';
    if (Badge) Put(`files-badge bi ${Badge}`, '', Picture);
    else if (Item.Link) Put('files-badge bi bi-arrow-up-right-square-fill', '', Picture);
    Put('files-label', Item.Name, Name);
    if (this.Look === 'list') {
      Put('files-cell', DescribeType(Item));
      Put('files-cell is-size', DescribeSize(Item));
      Put('files-cell', DescribeModified(Item.Modified));
    }
    return Element;
  }

  /** What changes about an entry without another one being there. */
  private Mark(): void {
    for (const [At, Element] of this.Drawn) {
      const Item = this.Shown[At];
      if (!Item) continue;
      const IsChosen = this.Selected.has(Item.Name);
      Element.classList.toggle('is-chosen', IsChosen);
      Element.classList.toggle('has-focus', Item.Name === this.Focus);
      Element.classList.toggle('is-cut', this.Cut.has(Item.Name));
      Element.classList.toggle('is-drop', this.DropOn === Item.Name);
      Element.ariaSelected = String(IsChosen);
      // Beside its name, one that is not chosen has room to start drawing a box.
      const CanDrag = !Item.Unusable && !this.Renaming;
      Element.draggable = CanDrag && (IsChosen || this.Look === 'grid');
      (Element.firstElementChild as HTMLElement).draggable = CanDrag;
    }
    const At = this.Focus === null ? undefined : this.Index.get(this.Focus);
    if (At !== undefined && this.Drawn.has(At)) {
      this.Scroller.setAttribute('aria-activedescendant', `FILES_ITEM_${At}`);
    } else {
      this.Scroller.removeAttribute('aria-activedescendant');
    }
  }

  // --- Choosing ---------------------------------------------------------------------------

  Choose(Names: Iterable<string>, Focus?: string): void {
    this.Selected = new Set([...Names].filter((Name) => this.Index.has(Name)));
    const At = Focus ?? this.Selected.values().next().value ?? null;
    if (At !== null) this.Focus = this.Anchor = At;
    this.Mark();
    this.Hooks.OnChoose();
  }

  /** Forgets where it was too: this is another folder. */
  Reset(): void {
    this.Selected.clear();
    this.Focus = this.Anchor = null;
    this.Scroller.scrollTop = 0;
  }

  Reveal(Name: string): void {
    const At = this.Index.get(Name);
    if (At === undefined) return;
    const { Rows, Scroller } = this;
    const Row = Math.floor(At / this.Columns);
    const Up = Rows.TopOf(Row);
    const Down = Up + Rows.HeightOf(Row) + this.Gutter;
    const Room = Scroller.clientHeight - this.Top - this.Gutter;
    if (Up < Scroller.scrollTop) Scroller.scrollTop = Up;
    else if (Down > Scroller.scrollTop + Room) Scroller.scrollTop = Down - Room;
    this.Draw();
  }

  private ChooseTo(At: number, Range: boolean): void {
    const Item = this.Shown[At];
    if (!Item) return;
    if (Range) {
      const From = this.Index.get(this.Anchor ?? '') ?? At;
      const Names = this.Shown.slice(Math.min(From, At), Math.max(From, At) + 1);
      this.Selected = new Set(Names.map(({ Name }) => Name));
      this.Anchor ??= Item.Name;
    } else {
      this.Selected = new Set([Item.Name]);
      this.Anchor = Item.Name;
    }
    this.Focus = Item.Name;
    this.Mark();
    this.Hooks.OnChoose();
  }

  private Toggle(Item: FileItem): void {
    if (!this.Selected.delete(Item.Name)) this.Selected.add(Item.Name);
    this.Focus = this.Anchor = Item.Name;
    this.Mark();
    this.Hooks.OnChoose();
  }

  // --- Keys -------------------------------------------------------------------------------

  /** Whether it was one of the list's own. */
  HandleKey(Event: KeyboardEvent): boolean {
    const { key: Key } = Event;
    if (!this.Shown.length) return false;
    if (IsCommand(Event) && !Event.shiftKey && !Event.altKey && Key.toLowerCase() === 'a') {
      this.Choose(this.Index.keys(), this.Focus ?? undefined);
      return true;
    }
    if (Event.ctrlKey || Event.metaKey || Event.altKey) return false;
    const { Columns } = this;
    const Now = this.Focus === null ? -1 : (this.Index.get(this.Focus) ?? -1);
    const { scrollTop: Above, clientHeight: Seen } = this.Scroller;
    const Fit = this.Rows.RowAt(Above + Seen - this.Top) - this.Rows.RowAt(Above);
    const Page = Math.max(1, Fit - 1) * Columns;
    const Last = this.Shown.length - 1;
    const Steps: Record<string, number> = {
      ArrowDown: Now + Columns,
      ArrowUp: Now - Columns,
      PageDown: Now + Page,
      PageUp: Now - Page,
      Home: 0,
      End: Last,
    };
    if (Columns > 1) Object.assign(Steps, { ArrowRight: Now + 1, ArrowLeft: Now - 1 });
    const Next = Steps[Key];
    if (Next !== undefined) {
      // From nowhere, the first one.
      let To = Now < 0 && Key !== 'End' ? 0 : Math.min(Last, Math.max(0, Next));
      // Up from the first row of a grid stays where it is, rather than go to the left.
      if (Key === 'ArrowUp' && Next < 0 && Now >= 0) To = Now;
      this.ChooseTo(To, Event.shiftKey);
      this.Reveal(this.Shown[To]!.Name);
      return true;
    }
    if (Key.length === 1 && !(Key === ' ' && !this.Typed)) return this.TypeAhead(Key);
    return false;
  }

  private TypeAhead(Key: string): boolean {
    const Now = performance.now();
    this.Typed = NextTypeaheadBuffer(this.Typed, this.TypedAt, Key, Now);
    this.TypedAt = Now;
    const At = this.Focus === null ? -1 : (this.Index.get(this.Focus) ?? -1);
    // More of the same name may still mean the one it is on.
    const Start = this.Typed.length > 1 ? Math.max(At, 0) : At + 1;
    const Count = this.Shown.length;
    for (let Step = 0; Step < Count; Step += 1) {
      const Index = (Start + Step) % Count;
      if (!this.Shown[Index]!.Name.toLowerCase().startsWith(this.Typed)) continue;
      this.ChooseTo(Index, false);
      this.Reveal(this.Shown[Index]!.Name);
      break;
    }
    return true;
  }

  // --- The mouse --------------------------------------------------------------------------

  private WirePointer(signal: AbortSignal): void {
    const { Scroller } = this;
    Scroller.addEventListener(
      'pointerdown',
      (Event) => {
        if (this.Renaming?.Input.contains(Event.target as Node)) return;
        if (this.Head.contains(Event.target as Node)) return;
        // On the scroll bar.
        if (Event.target === Scroller && Event.offsetX >= Scroller.clientWidth) return;
        this.IsPressed = Event.button === 0;
        this.PressDown(Event);
      },
      { signal }
    );
    // Let go of anywhere.
    for (const Type of ['pointerup', 'pointercancel', 'blur'] as const) {
      window.addEventListener(Type, () => (this.IsPressed = false), { signal, capture: true });
    }
    Scroller.addEventListener(
      'pointermove',
      (Event) => {
        const { Band } = this;
        if (!Band) return;
        Band.At = { X: Event.clientX, Y: Event.clientY };
        this.Stretch();
      },
      { signal }
    );
    for (const Type of ['pointerup', 'pointercancel', 'dragstart'] as const) {
      Scroller.addEventListener(
        Type,
        () => {
          const { Band } = this;
          this.Band = null;
          this.LassoBox.classList.add('d-none');
          if (Type === 'pointerup' && Band?.Under && !Band.IsOn) this.Choose([Band.Under.Name]);
        },
        { signal }
      );
    }
  }

  private PressDown(Event: PointerEvent): void {
    const Item = this.ItemOf(Event.target);
    const IsAdding = IsCommand(Event) || Event.shiftKey;
    if (Event.button === 2) {
      // The menu is about what was pointed at.
      if (!Item) this.Choose([]);
      else if (!this.Selected.has(Item.Name)) this.Choose([Item.Name]);
      return;
    }
    if (Event.button !== 0) return;
    if (Item && Event.shiftKey) return this.ChooseTo(this.Index.get(Item.Name)!, true);
    if (Item && IsCommand(Event)) return this.Toggle(Item);
    const WasChosen = Item !== null && this.Selected.has(Item.Name);
    if (Item && !WasChosen) this.Choose([Item.Name]);
    else if (!Item && !IsAdding) this.Choose([]);
    // On a name it is dragged, and one of many that are chosen stays one of them until it
    // turns out to have been a click.
    const OnName = (Event.target as Element).closest('.files-name') !== null;
    const Bounds = this.Body.getBoundingClientRect();
    if (Item && (WasChosen || OnName || this.Look === 'grid')) {
      if (WasChosen) this.Band = this.NewBand(Event, Bounds, Item, true);
      return;
    }
    this.Scroller.setPointerCapture(Event.pointerId);
    this.Band = this.NewBand(Event, Bounds, Item, false);
  }

  private NewBand(
    Event: PointerEvent,
    Bounds: DOMRect,
    Under: FileItem | null,
    Fixed: boolean
  ): Lasso {
    const { clientX: X, clientY: Y } = Event;
    return {
      X: Fixed ? NaN : X - Bounds.left,
      Y: Y - Bounds.top,
      At: { X, Y },
      IsOn: false,
      Kept: IsCommand(Event) || Event.shiftKey ? new Set(this.Selected) : new Set(),
      Under,
    };
  }

  /** The box from where it began to the mouse, and everything that it touches. */
  private Stretch(): void {
    const { Band, Scroller } = this;
    if (!Band || Number.isNaN(Band.X)) return;
    const Bounds = this.Body.getBoundingClientRect();
    const X = Math.min(Bounds.width, Math.max(0, Band.At.X - Bounds.left));
    const Y = Math.max(0, Band.At.Y - Bounds.top);
    if (!Band.IsOn && Math.hypot(X - Band.X, Y - Band.Y) < LASSO_AFTER_PX) return;
    if (!Band.IsOn) {
      Band.IsOn = true;
      this.ScrollAlong();
    }
    const [Left, Right] = [Math.min(X, Band.X), Math.max(X, Band.X)];
    const [Up, Down] = [Math.min(Y, Band.Y), Math.max(Y, Band.Y)];
    Object.assign(this.LassoBox.style, {
      transform: `translate(${Left}px, ${Up}px)`,
      width: `${Right - Left}px`,
      height: `${Math.min(Down, Math.max(this.Body.clientHeight, Scroller.clientHeight)) - Up}px`,
    });
    this.LassoBox.classList.remove('d-none');
    const Names = new Set(Band.Kept);
    const { Columns, Gutter } = this;
    const [FirstRow, LastRow] = RowsTouched(this.Rows, Up, Down);
    const [FirstColumn, LastColumn] = Touched(Left, Right, this.ColumnWidth, Gutter);
    for (let Row = FirstRow; Row <= LastRow; Row += 1) {
      for (let Column = FirstColumn; Column <= Math.min(LastColumn, Columns - 1); Column += 1) {
        const Item = this.Shown[Row * Columns + Column];
        if (Item) Names.add(Item.Name);
      }
    }
    this.Selected = Names;
    this.Mark();
    this.Hooks.OnChoose();
  }

  /** Past the edge it scrolls, for as long as the mouse is out there. */
  private ScrollAlong(): void {
    const { Band, Scroller } = this;
    if (!Band?.IsOn) return;
    const Bounds = Scroller.getBoundingClientRect();
    const Above = Band.At.Y - (Bounds.top + this.Top);
    const Below = Band.At.Y - Bounds.bottom;
    const By = Above < 0 ? Above : Math.max(0, Below);
    if (By) {
      Scroller.scrollTop += Math.sign(By) * Math.min(30, Math.ceil(Math.abs(By) / 4));
      this.Stretch();
    }
    requestAnimationFrame(() => this.ScrollAlong());
  }

  // --- Another name -----------------------------------------------------------------------

  /** Write over the name of an entry, where it is. */
  StartRename(Item: FileItem): void {
    this.EndRename(false);
    this.Reveal(Item.Name);
    const Element = this.Drawn.get(this.Index.get(Item.Name) ?? -1);
    const Label = Element?.querySelector<HTMLElement>('.files-label');
    if (!Label) return;
    const Input = document.createElement('input');
    Input.type = 'text';
    Input.className = 'files-rename';
    Input.value = Item.Name;
    Input.spellcheck = false;
    Input.ariaLabel = 'Name';
    this.Renaming = { Name: Item.Name, Input };
    Label.replaceWith(Input);
    this.Mark();
    Input.focus({ preventScroll: true });
    Input.setSelectionRange(0, StemLength(Item));
    Input.addEventListener('keydown', (Event) => {
      // What is typed is for the name, whatever it means elsewhere.
      Event.stopPropagation();
      if (Event.key !== 'Enter' && Event.key !== 'Escape') return;
      Event.preventDefault();
      this.EndRename(Event.key === 'Enter');
      this.Scroller.focus({ preventScroll: true });
    });
    Input.addEventListener('blur', () => this.EndRename(true));
  }

  private EndRename(Keep: boolean): void {
    const { Renaming } = this;
    if (!Renaming) return;
    this.Renaming = null;
    const At = this.Index.get(Renaming.Name);
    const Item = At === undefined ? undefined : this.Shown[At];
    const Name = Renaming.Input.value.trim();
    this.Redraw();
    if (Keep && Item && Name && Name !== Item.Name) this.Hooks.Rename(Item, Name);
  }
}
