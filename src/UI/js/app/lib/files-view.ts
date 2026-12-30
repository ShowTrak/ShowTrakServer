// The Files tab: the files of a client, as a file browser of its own. What there is, is
// ./files-browser's; what is shown of it ./files-list's; what can be done with it
// ./files-actions'. This puts them together.
import type { ClientView, FileRefusal } from '@showtrak/protocol';
import { DescribeFilesBlock, GetFilesBlock } from '../../../../common/files';
import { FilesActions, type FilesStage } from './files-actions';
import { FilesBrowser, type Folder } from './files-browser';
import { FilesDrag, PathsOfFiles } from './files-drag';
import { FilesList, IsCommand, type FilesLook } from './files-list';
import { CreateFilesParts } from './files-markup';
import { FilesMenu, type MenuRow } from './files-menu';
import {
  CrumbsOf,
  DescribeSelection,
  IsInside,
  JoinPath,
  SortItems,
  SystemWords,
  type FileItem,
  type SortKey,
  type SortOrder,
} from './files-model';
import { FilesPath } from './files-path';
import { FilesPlaces } from './files-places';
import { LabelIcons } from './remote-desktop-popover';
import { TransferBar } from './transfer-bar';

const STORAGE_KEY = 'showtrak.files';
const SAY_MS = 4000;
/** An answer that is here by then needs no spinner, which would only flicker. */
const SPIN_AFTER_MS = 150;
/** A Mac asks whoever sits there before it shows some folders. */
const HINT_AFTER_MS = 4000;

const IsMac = /Mac/.test(navigator.platform);
const Keys = (Mac: string, Other: string) => (IsMac ? Mac : Other);

interface Taste {
  Look: FilesLook;
  Sort: SortOrder;
  Hidden: boolean;
}
const SORTS: [SortKey, string][] = [
  ['name', 'Name'],
  ['type', 'Type'],
  ['size', 'Size'],
  ['modified', 'Modified'],
];

function StoredTaste(): Taste {
  const Taste: Taste = { Look: 'list', Sort: { Key: 'name', Down: false }, Hidden: false };
  try {
    const Stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Taste>;
    if (Stored.Look === 'grid') Taste.Look = 'grid';
    if (Stored.Hidden === true) Taste.Hidden = true;
    const Sort = SORTS.find(([Key]) => Key === Stored.Sort?.Key);
    if (Sort) Taste.Sort = { Key: Sort[0], Down: Stored.Sort?.Down === true };
  } catch {
    // As if nothing had been chosen yet.
  }
  return Taste;
}

export interface FilesViewHooks {
  FeatureEnabled(): boolean;
}

/** Where each client was left, for as long as the app runs. */
const LastFolder = new Map<string, string>();

export class FilesView {
  private readonly Parts = CreateFilesParts();
  private readonly Stop = new AbortController();
  private readonly Browser: FilesBrowser;
  private readonly List: FilesList;
  private readonly Actions: FilesActions;
  private readonly Menu: FilesMenu;
  private readonly Bar: TransferBar;
  private readonly Path: FilesPath;
  private readonly Places: FilesPlaces;
  private readonly Drag: FilesDrag;
  private readonly Taste = StoredTaste();
  private Client: ClientView | null = null;
  private IsActive = false;
  /** What the list shows. It lags behind the browser for a moment, rather than flicker. */
  private Drawn: Folder | null = null;
  /** To be chosen, or given another name, as soon as it is there. */
  private Awaited: { Names: string[]; Rename: boolean } | null = null;
  private SayTimer: ReturnType<typeof setTimeout> | null = null;
  private SpinTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    Host: HTMLElement,
    private readonly Hooks: FilesViewHooks
  ) {
    const { Parts } = this;
    const { signal } = this.Stop;
    Host.appendChild(Parts.Root);
    this.Browser = new FilesBrowser({
      Ask: (Request) => this.Stage.Ask(Request),
      OnChange: () => this.Follow(),
      OnPlaces: () => this.Places.Check(),
      IsBusy: () => this.List.IsBusy || this.Drag.IsActive,
    });
    this.List = new FilesList(
      Parts.Scroller,
      Parts.Head,
      Parts.Body,
      Parts.Lasso,
      {
        Open: (Item) => void this.Actions.Open(Item),
        OnChoose: () => this.DrawChosen(),
        Rename: (Item, Name) => void this.Actions.Rename(Item, Name),
      },
      signal
    );
    this.Actions = new FilesActions(this.Stage);
    this.Menu = new FilesMenu(Parts.Root, signal);
    this.Places = new FilesPlaces(
      Parts.Places,
      this.Browser,
      this.Menu,
      (Request) => this.Stage.Ask(Request),
      () => this.Focus(),
      signal
    );
    this.Path = new FilesPath(
      Parts.Path,
      (Path) => this.Browser.Go(Path),
      () => this.Focus(),
      signal
    );
    this.Drag = new FilesDrag(
      Parts.Root,
      Parts.Pane,
      this.List,
      this.Actions,
      this.DragStage,
      signal
    );
    this.Bar = new TransferBar(
      Parts.Say,
      Parts.Popover,
      { OnChange: (View) => this.Actions.Hear(View) },
      signal
    );
    LabelIcons(Parts.Top, Parts.Popover, signal);
    this.WireButtons(signal);
    this.WireKeys(signal);
    this.ApplyLook();
    this.DrawHead();
  }

  // --- What the rest of it works with -------------------------------------------------------

  private readonly Stage: FilesStage = ((View: FilesView): FilesStage => ({
    get UUID() {
      return View.Client?.UUID ?? null;
    },
    get ClientName() {
      return View.Client?.Nickname || View.Client?.Hostname || 'the client';
    },
    get Platform() {
      return View.Browser.Places?.Platform ?? null;
    },
    get Folder() {
      return View.Drawn;
    },
    get Chosen() {
      return View.List.Chosen;
    },
    async Ask(Request) {
      const Refused = (Error: string): FileRefusal => ({ Ok: false, Code: 'failed', Error });
      if (!View.Client) return Refused('No client.');
      return await window.API.RequestFiles(View.Client.UUID, Request).catch((Err: unknown) =>
        Refused(Err instanceof Error ? Err.message : 'Not possible.')
      );
    },
    Go: (Path) => View.Browser.Go(Path),
    Refresh: (Names) => {
      if (Names?.length) View.Awaited = { Names, Rename: false };
      View.Browser.Refresh();
    },
    StartRename: (Name) => {
      View.Awaited = { Names: [Name], Rename: true };
      View.Browser.Refresh();
    },
    Say: (Text) => View.Say(Text),
    OnClipboard: () => View.List.SetCut(View.Actions.CutIn(View.Drawn)),
  }))(this);

  private readonly DragStage = ((View: FilesView) => ({
    get Folder() {
      return View.Drawn;
    },
    get Drives() {
      return View.Browser.Places?.Drives ?? [];
    },
    Go: (Path: string) => View.Browser.Go(Path),
  }))(this);

  // --- What the page asks -------------------------------------------------------------------

  /** Follow the client as the server reports it. */
  SetClient(Client: ClientView): void {
    const Another = this.Client?.UUID !== Client.UUID;
    this.Client = Client;
    if (Another) {
      this.Bar.SetClient(Client.UUID);
      this.Places.SetClient(Client.UUID);
      this.Browser.Here = LastFolder.get(Client.UUID) ?? null;
    }
    this.Refresh();
  }

  /** The tab is open, or not. While it is not, nothing is asked of the client. */
  SetActive(IsActive: boolean): void {
    this.IsActive = IsActive;
    this.Refresh();
    if (IsActive) this.Focus();
  }

  Refresh(): void {
    const Block = GetFilesBlock(this.Client, this.Hooks.FeatureEnabled());
    const { Parts } = this;
    Parts.Root.classList.toggle('is-blocked', Block !== null);
    Parts.Blocked.classList.toggle('d-none', Block === null);
    Parts.Blocked.textContent = Block ? DescribeFilesBlock(Block) : '';
    if (this.IsActive && !Block) this.Browser.Start();
    else this.Browser.Pause();
    if (Block) this.Menu.Close(false);
  }

  Focus(): void {
    this.Parts.Scroller.focus({ preventScroll: true });
  }

  Dispose(): void {
    this.Browser.Pause();
    if (this.SayTimer) clearTimeout(this.SayTimer);
    if (this.SpinTimer) clearTimeout(this.SpinTimer);
    this.Stop.abort();
    this.Parts.Root.remove();
  }

  // --- Drawing ------------------------------------------------------------------------------

  /** Whatever changed in the browser. */
  private Follow(): void {
    const { Browser, Parts, Client } = this;
    if (Browser.Here !== null && Browser.Folder && Client) {
      LastFolder.set(Client.UUID, Browser.Here);
    }
    const Drives = Browser.Places?.Drives ?? [];
    if (Browser.Here !== null) this.Path.Draw(CrumbsOf(Browser.Here, Drives, Browser.Separator));
    Parts.Back.disabled = !Browser.CanGoBack;
    Parts.Forward.disabled = !Browser.CanGoForward;
    Parts.Up.disabled = Browser.Parent === null;
    this.Places.Draw();
    const IsWaiting = !Browser.Folder && !Browser.Refused;
    if (this.SpinTimer) clearTimeout(this.SpinTimer);
    this.SpinTimer = null;
    if (!IsWaiting) return this.DrawFolder();
    const Waited = performance.now() - (Browser.WaitingSince ?? performance.now());
    if (Waited >= SPIN_AFTER_MS || !this.Drawn) this.DrawFolder();
    const Next = [SPIN_AFTER_MS, HINT_AFTER_MS].find((Ms) => Ms > Waited);
    if (Next) this.SpinTimer = setTimeout(() => this.Follow(), Next - Waited + 10);
  }

  private DrawFolder(): void {
    const { Browser, Parts } = this;
    const { Folder } = Browser;
    const IsAnother = Folder?.Path !== this.Drawn?.Path;
    const IsSame = Folder === this.Drawn && Folder !== null;
    const From = this.Drawn?.Path;
    if (IsAnother && From && Folder && IsInside(From, Folder.Path, Folder.Separator)) {
      // Out of a folder: that one is chosen, as it is what was just looked at.
      const Rest = From.slice(JoinPath(Folder.Path, '', Folder.Separator).length);
      this.Awaited ??= { Names: [Rest.split(Folder.Separator)[0]!], Rename: false };
    }
    this.Drawn = Folder;
    if (IsAnother || !Folder) this.List.Reset();
    if (!IsSame) this.DrawItems();
    this.DrawOverlay();
    Parts.Make.disabled = Parts.Upload.disabled = !Folder?.Writable;
    this.Arrive();
  }

  /** Sorted, and without what is hidden. */
  private DrawItems(): void {
    const Items = this.Drawn?.Items ?? [];
    const Seen = this.Taste.Hidden ? Items : Items.filter(({ Hidden }) => !Hidden);
    this.List.SetItems(SortItems(Seen, this.Taste.Sort));
    this.List.SetCut(this.Actions.CutIn(this.Drawn));
  }

  /** What was waited for: made, renamed, pasted. */
  private Arrive(): void {
    const { Awaited, List } = this;
    if (!Awaited) return;
    const There = List.Items.filter(({ Name }) => Awaited.Names.includes(Name));
    if (!There.length) return;
    this.Awaited = null;
    List.Choose(There.map(({ Name }) => Name));
    List.Reveal(There[0]!.Name);
    if (Awaited.Rename) List.StartRename(There[0]!);
  }

  private DrawOverlay(): void {
    const { Browser, Parts, List } = this;
    const { Folder, Refused } = Browser;
    const IsWaiting = !Folder && !Refused;
    const IsEmpty = Folder !== null && !List.Items.length;
    Parts.Overlay.classList.toggle('d-none', !IsWaiting && !Refused && !IsEmpty);
    Parts.Overlay.classList.toggle('is-empty', IsEmpty);
    Parts.Spinner.classList.toggle('d-none', !IsWaiting);
    const Glyph = Refused ? (Refused.Code === 'denied' ? 'bi-lock' : 'bi-exclamation-circle') : '';
    Parts.OverlayIcon.className = `bi files-overlay-icon ${Glyph || 'd-none'}`;
    const Waited = performance.now() - (Browser.WaitingSince ?? performance.now());
    const IsAsking = Browser.Places?.Platform === 'macos' && Waited >= HINT_AFTER_MS;
    Parts.OverlayText.textContent = Refused
      ? Refused.Code === 'missing'
        ? 'This folder does not exist'
        : Refused.Error
      : IsEmpty
        ? 'This folder is empty'
        : IsAsking
          ? 'The client may be asking for permission on its own screen.'
          : '';
    Parts.Retry.classList.toggle('d-none', !Refused);
  }

  private DrawChosen(): void {
    const { List, Parts } = this;
    const Chosen = List.Chosen;
    Parts.Count.textContent = this.Drawn ? DescribeSelection(List.Items, Chosen) : '';
    Parts.Download.disabled = !Chosen.some(({ Blocked, Unusable }) => !Blocked && !Unusable);
  }

  private DrawHead(): void {
    const { Key, Down } = this.Taste.Sort;
    for (const Cell of this.Parts.Head.querySelectorAll<HTMLElement>('[data-sort]')) {
      const Arrow = Down ? 'bi-chevron-down' : 'bi-chevron-up';
      Cell.lastElementChild!.className = `bi ${Cell.dataset.sort === Key ? Arrow : ''}`;
    }
  }

  private Say(Text: string): void {
    const { Say } = this.Parts;
    Say.textContent = Text;
    Say.classList.remove('d-none');
    if (this.SayTimer) clearTimeout(this.SayTimer);
    this.SayTimer = setTimeout(() => Say.classList.add('d-none'), SAY_MS);
  }

  // --- How it is shown ----------------------------------------------------------------------

  private Keep(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.Taste));
    } catch {
      // For this time only, then.
    }
  }

  private ApplyLook(): void {
    const { Look } = this.Taste;
    this.List.SetLook(Look);
    const Buttons = [...this.Parts.Looks.querySelectorAll<HTMLElement>('[data-look]')];
    for (const Button of Buttons) {
      Button.classList.toggle('is-active', Button.dataset.look === Look);
      Button.setAttribute('aria-pressed', String(Button.dataset.look === Look));
    }
    this.Parts.Looks.style.setProperty('--rd-at', Look === 'grid' ? '1' : '0');
  }

  private SetLook(Look: FilesLook): void {
    this.Taste.Look = Look;
    this.Keep();
    this.ApplyLook();
  }

  private SortBy(Key: SortKey): void {
    const { Sort } = this.Taste;
    // The latest and the largest are what is looked for first.
    const Down = Sort.Key === Key ? !Sort.Down : Key === 'size' || Key === 'modified';
    this.Taste.Sort = { Key, Down };
    this.Keep();
    this.DrawHead();
    this.DrawItems();
  }

  private SetHidden(Hidden: boolean): void {
    this.Taste.Hidden = Hidden;
    this.Keep();
    this.DrawItems();
    this.DrawOverlay();
  }

  private ShowOptions(): void {
    const { Taste, Parts } = this;
    this.Menu.ShowUnder(Parts.More, [
      {
        Title: 'Hidden Files',
        Checked: Taste.Hidden,
        Run: () => this.SetHidden(!Taste.Hidden),
      },
      '-',
      ...SORTS.map(([Key, Name]) => ({
        Title: `Sort by ${Name}`,
        Checked: Taste.Sort.Key === Key,
        Run: () => this.SortBy(Key),
      })),
      '-',
      {
        Title: 'Go to Path...',
        Icon: 'bi-arrow-right-short',
        Keys: Keys('⇧⌘G', 'Ctrl+L'),
        Run: () => this.Path.Type(),
      },
      {
        Title: 'Refresh',
        Icon: 'bi-arrow-clockwise',
        Keys: Keys('⌘R', 'F5'),
        Run: () => this.Browser.Refresh(),
      },
    ]);
  }

  // --- The menu -----------------------------------------------------------------------------

  private ItemRows(Chosen: FileItem[]): MenuRow[] {
    const { Actions, List, Drawn } = this;
    const [First] = Chosen;
    if (!First || !Drawn) return [];
    const Path = JoinPath(Drawn.Path, First.Name, Drawn.Separator);
    const IsOne = Chosen.length === 1;
    const Closed = Chosen.every(({ Blocked, Unusable }) => Blocked || Unusable);
    const { Bin, Browser } = SystemWords(this.Stage.Platform);
    return [
      IsOne && {
        Title: First.IsFolder ? 'Open' : 'Open on Client',
        Icon: First.IsFolder ? 'bi-folder2-open' : 'bi-box-arrow-up-right',
        Disabled: Closed,
        Run: () => void Actions.Open(First),
      },
      IsOne && {
        Title: `Show in ${Browser} on Client`,
        Icon: 'bi-window-stack',
        Disabled: First.Unusable,
        Run: () => void Actions.OnClient('show', Path),
      },
      IsOne && First.IsFolder && !First.Unusable && this.Places.StarRow(Path),
      '-',
      {
        Title: 'Download',
        Icon: 'bi-download',
        Disabled: Closed,
        Run: () => void Actions.Download(false),
      },
      {
        Title: 'Download To...',
        Icon: 'bi-folder-symlink',
        Disabled: Closed,
        Run: () => void Actions.Download(true),
      },
      '-',
      {
        Title: 'Cut',
        Icon: 'bi-scissors',
        Keys: Keys('⌘X', 'Ctrl+X'),
        Run: () => Actions.Copy(true),
      },
      {
        Title: 'Copy',
        Icon: 'bi-files',
        Keys: Keys('⌘C', 'Ctrl+C'),
        Disabled: Closed,
        Run: () => Actions.Copy(false),
      },
      IsOne && {
        Title: 'Rename',
        Icon: 'bi-input-cursor-text',
        Keys: 'F2',
        Disabled: First.Unusable,
        Run: () => List.StartRename(First),
      },
      '-',
      {
        Title: `Move to ${Bin}`,
        Icon: 'bi-trash',
        Keys: Keys('⌘⌫', 'Del'),
        Danger: true,
        Run: () => void Actions.Delete(false),
      },
      {
        Title: 'Delete Permanently',
        Icon: 'bi-x-octagon',
        Keys: Keys('⌥⌘⌫', 'Shift+Del'),
        Danger: true,
        Run: () => void Actions.Delete(true),
      },
    ];
  }

  private FolderRows(Folder: Folder): MenuRow[] {
    const { Browser } = SystemWords(this.Stage.Platform);
    return [
      {
        Title: 'Paste',
        Icon: 'bi-clipboard',
        Keys: Keys('⌘V', 'Ctrl+V'),
        Disabled: !Folder.Writable,
        Run: () => this.PasteFromMenu(),
      },
      {
        Title: 'New Folder',
        Icon: 'bi-folder-plus',
        Keys: Keys('⇧⌘N', 'Ctrl+Shift+N'),
        Disabled: !Folder.Writable,
        Run: () => void this.Actions.MakeFolder(),
      },
      {
        Title: 'Send Files...',
        Icon: 'bi-upload',
        Disabled: !Folder.Writable,
        Run: () => this.Parts.Picker.click(),
      },
      '-',
      {
        Title: `Show in ${Browser} on Client`,
        Icon: 'bi-window-stack',
        // The folder itself, and not where it is.
        Run: () => void this.Actions.OnClient('open', Folder.Path),
      },
      this.Places.StarRow(Folder.Path),
      { Title: 'Refresh', Icon: 'bi-arrow-clockwise', Run: () => this.Browser.Refresh() },
    ];
  }

  private ShowMenu(X: number, Y: number): void {
    if (!this.Drawn) return;
    const Chosen = this.List.Chosen;
    this.Menu.Show(X, Y, Chosen.length ? this.ItemRows(Chosen) : this.FolderRows(this.Drawn));
  }

  /** Only a paste of the browser's own can say what files are on the clipboard. */
  private PasteFromMenu(): void {
    this.Focus();
    void window.API.PasteHere();
  }

  // --- Wiring -------------------------------------------------------------------------------

  private WireButtons(signal: AbortSignal): void {
    const { Parts, Browser, Actions } = this;
    const On = (Element: HTMLElement, Run: () => void, ThenFocus = true) =>
      Element.addEventListener(
        'click',
        () => {
          Run();
          if (ThenFocus) this.Focus();
        },
        { signal }
      );
    On(Parts.Back, () => Browser.Back());
    On(Parts.Forward, () => Browser.Forward());
    On(Parts.Up, () => Browser.Up());
    On(Parts.Retry, () => Browser.Refresh());
    On(Parts.Make, () => void Actions.MakeFolder());
    On(Parts.Upload, () => Parts.Picker.click());
    On(Parts.Download, () => void Actions.Download(false));
    On(Parts.More, () => this.ShowOptions(), false);
    Parts.Looks.addEventListener(
      'click',
      (Event) => {
        const Button = (Event.target as Element).closest<HTMLElement>('[data-look]');
        if (Button) this.SetLook(Button.dataset.look as FilesLook);
      },
      { signal }
    );
    Parts.Head.addEventListener(
      'click',
      (Event) => {
        const Cell = (Event.target as Element).closest<HTMLElement>('[data-sort]');
        if (Cell) this.SortBy(Cell.dataset.sort as SortKey);
      },
      { signal }
    );
    Parts.Picker.addEventListener(
      'change',
      () => {
        const Paths = [...(Parts.Picker.files ?? [])]
          .map((File) => window.API.PathOfDroppedFile(File))
          .filter(Boolean);
        // The same file can be chosen again.
        Parts.Picker.value = '';
        if (this.Drawn && Paths.length) void Actions.Upload(Paths, this.Drawn.Path);
      },
      { signal }
    );
  }

  private WireKeys(signal: AbortSignal): void {
    const { Parts, Browser } = this;
    Parts.Root.addEventListener(
      'contextmenu',
      (Event) => {
        // The app has a menu of its own, about clients.
        Event.preventDefault();
        Event.stopPropagation();
        const At = Event.target as Element;
        if (!Parts.Pane.contains(At) || At.closest('input')) return;
        this.ShowMenu(Event.clientX, Event.clientY);
      },
      { signal }
    );
    Parts.Root.addEventListener(
      'pointerup',
      (Event) => {
        // The buttons at the side of a mouse.
        if (Event.button === 3) Browser.Back();
        else if (Event.button === 4) Browser.Forward();
        else return;
        Event.preventDefault();
      },
      { signal }
    );
    Parts.Root.addEventListener('keydown', (Event) => this.PressKey(Event), { signal });
    Parts.Root.addEventListener(
      'paste',
      (Event) => {
        if ((Event.target as Element).closest('input')) return;
        Event.preventDefault();
        const Data = Event.clipboardData;
        void this.Actions.Paste({
          Paths: PathsOfFiles(Data),
          HasFiles: (Data?.files.length ?? 0) > 0,
          Text: Data?.getData('text/plain') ?? '',
        });
      },
      { signal }
    );
  }

  private PressKey(Event: KeyboardEvent): void {
    // Escape closes the dialog, once there is nothing here that it can undo.
    if (Event.key === 'Escape') {
      if (this.Actions.Uncut()) {
        Event.preventDefault();
        Event.stopPropagation();
      }
      return;
    }
    // Nothing else is for the app: its shortcuts are about clients and the show.
    Event.stopPropagation();
    const OnList = this.Parts.Scroller.contains(Event.target as Node);
    if (this.RunShortcut(Event, OnList) || (OnList && this.List.HandleKey(Event))) {
      Event.preventDefault();
    }
  }

  /** The shortcuts of a file browser, as both Windows and macOS have them. */
  private RunShortcut(Event: KeyboardEvent, OnList: boolean): boolean {
    const { Browser, List, Actions } = this;
    const Command = IsCommand(Event);
    const Key = Event.key.length === 1 ? Event.key.toLowerCase() : Event.key;
    const { shiftKey: Shift, altKey: Alt } = Event;
    const [First] = OnList ? List.Chosen : [];
    const Name = `${Command ? 'Command+' : ''}${Alt ? 'Alt+' : ''}${Shift ? 'Shift+' : ''}${Key}`;
    const Runs: Record<string, (() => void) | undefined> = {
      'Alt+ArrowLeft': () => Browser.Back(),
      'Alt+ArrowRight': () => Browser.Forward(),
      'Alt+ArrowUp': () => Browser.Up(),
      'Command+[': () => Browser.Back(),
      'Command+]': () => Browser.Forward(),
      'Command+ArrowUp': () => Browser.Up(),
      'Command+Shift+n': () => void Actions.MakeFolder(),
      'Command+l': () => this.Path.Type(),
      'Command+Shift+g': () => this.Path.Type(),
      'Command+r': () => Browser.Refresh(),
      F5: () => Browser.Refresh(),
    };
    if (OnList) {
      Object.assign(Runs, {
        Backspace: () => Browser.Up(),
        Enter: First && (() => void Actions.Open(First)),
        'Command+ArrowDown': First && (() => void Actions.Open(First)),
        F2: First && (() => List.StartRename(First)),
        Delete: () => void Actions.Delete(false),
        'Shift+Delete': () => void Actions.Delete(true),
        'Command+Backspace': () => void Actions.Delete(false),
        'Command+Alt+Backspace': () => void Actions.Delete(true),
        'Command+c': () => Actions.Copy(false),
        'Command+x': () => Actions.Copy(true),
        ContextMenu: () => this.ShowMenuAtChosen(),
        'Shift+F10': () => this.ShowMenuAtChosen(),
      });
    }
    const Run = Runs[Name];
    if (!Run) return false;
    // Held down, only moving about goes on.
    if (!Event.repeat || /Arrow|Backspace$/.test(Key)) Run();
    return true;
  }

  private ShowMenuAtChosen(): void {
    const At = this.Parts.Body.querySelector('.files-item.has-focus') ?? this.Parts.Scroller;
    const Here = At.getBoundingClientRect();
    this.ShowMenu(Here.left + 40, Here.top + 20);
  }
}
