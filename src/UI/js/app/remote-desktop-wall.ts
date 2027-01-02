// Multiview, the wall of client screens (remote-desktop-wall.html): a small picture of every
// client that can show its screen, a few seconds old at most, in a window of its
// own. A click on one selects it, here and in the main window; a double click opens it
// live, in the same window, or in one of its own with
// the button in its corner.
//
// This is a page by itself, with none of the main window's modules: it hears of
// clients, groups and settings, and nothing else. What is selected, and what can be done
// with it, is the main window's to say (lib/multiview-link). Pictures are only asked for
// while there is a tile on screen to show them in, at the size it is drawn; the
// server spreads the requests out and stops when the window cannot be seen.
import type { ClientView, GroupView, RemoteDesktopStillPush, TagView } from '@showtrak/protocol';
import { HandleNonFatalError } from '@showtrak/protocol/ui/errors';
import {
  IsSettingOn,
  MULTIVIEW_INTERVAL_SETTING_KEY,
  MultiviewInterval,
  REMOTE_DESKTOP_PIN_SETTING_KEY,
  REMOTE_DESKTOP_SETTING_KEY,
} from '../../../common/remote-desktop';
import { ApplyClientPatch, IndexClients } from './lib/client-patches';
import { DetectKeyPlatform } from './lib/remote-desktop-keys';
import { SetIconButton } from './lib/remote-desktop-markup';
import { RemoteDesktopView } from './lib/remote-desktop-view';
import { BuildWallDetails, type WallDetails } from './lib/remote-desktop-wall-details';
import {
  BuildWallTiles,
  BuildWallRequest,
  OFFLINE_PICTURE_MS,
  ParseWallSettings,
  WALL_MAX_COLUMNS,
  WarningLabel,
  type WallTile,
} from './lib/remote-desktop-wall-model';
import {
  BuildWallChoices,
  FilterWallTiles,
  NO_WALL_FILTER,
  SortWallTiles,
  type WallFilter,
} from './lib/remote-desktop-wall-filter';
import { CreateWallFilter, type WallFilterPanel } from './remote-desktop-wall-filter';
import { WireWallSort } from './remote-desktop-wall-sort';
import { LinkToMainWindow, type FromMainWindow } from './lib/multiview-link';
import { CreateWallMenu } from './remote-desktop-wall-menu';
import { CreateWallPopover, type WallPopover } from './remote-desktop-wall-popover';

const STORAGE_KEY = 'showtrak.ui.clientScreens';
// The window's edge being dragged, or the grid scrolled past: asked once it rests.
const ASK_DELAY_MS = 150;
// Pictures are put on the wall together, this far apart or as far as they are asked for: for
// each one drawn by itself the whole window is put together again, 40 times a second with 40
// clients.
const DRAW_EVERY_MS = 250;
const WAITING = 'Waiting for a picture...';
// The bar comes up for a mouse this near the window's lower edge, and goes this long after.
const BAR_NEAR_PX = 80;
const BAR_LINGERS_MS = 400;
// At first it is there by itself for a moment, or nobody would know of it.
const BAR_GREETS_MS = 2500;

const Element = <T extends HTMLElement>(ID: string): T => document.getElementById(ID) as T;

let Clients: Map<string, ClientView> = new Map();
let Groups: GroupView[] = [];
let Tags: TagView[] = [];
let FeatureEnabled = true;
let PinnedByDefault = true;
let IntervalMs = MultiviewInterval(null);
// Nothing is known until the server's first list: an empty wall says so.
let Loaded = false;
// Every client that could have a tile, and those that do: the filter's, in the order picked.
let AllTiles: WallTile[] = [];
let Tiles: WallTile[] = [];
let Settings = ParseWallSettings(ReadStored());
// Screens picked on a tile: until this window closes, or the client is given another.
const Picked = new Map<string, number>();

let View: RemoteDesktopView | null = null;
let Viewed: string | null = null;

function ReadStored(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function Remember(Change: Partial<typeof Settings>): void {
  Settings = { ...Settings, ...Change };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Settings));
  } catch {
    /* intentional: it holds for as long as the window is open */
  }
}

// --- Tiles -------------------------------------------------------------------------

interface TileParts {
  Root: HTMLElement;
  Open: HTMLButtonElement;
  Canvas: HTMLCanvasElement;
  Message: HTMLElement;
  Warning: HTMLElement;
  Name: HTMLElement;
  Group: HTMLElement;
  Screen: HTMLSelectElement;
  PopOut: HTMLButtonElement;
  /** The screen it shows (a number), once one is known. */
  Of: number | null;
  /** The tile as last drawn, so that nothing is redrawn for nothing. */
  Drawn: string;
  /** There is a picture of the screen that is picked. */
  HasPicture: boolean;
  /** Runs while a client that went offline still shows its last picture. */
  OfflineTimer: ReturnType<typeof setTimeout> | null;
  /** The newest still, by when it came: decoding takes longer for some. */
  Still: number;
}

const Parts = new Map<string, TileParts>();
const Visible = new Set<string>();
const TileOf = new WeakMap<globalThis.Element, string>();

const Seen = new IntersectionObserver((Entries) => {
  for (const Entry of Entries) {
    const UUID = TileOf.get(Entry.target);
    if (!UUID) continue;
    if (Entry.isIntersecting) Visible.add(UUID);
    else Visible.delete(UUID);
  }
  AskSoon();
});

function CreateTile(UUID: string): TileParts {
  const Root = document.createElement('article');
  Root.className = 'screen-tile';
  Root.innerHTML = `
    <button type="button" class="screen-tile-open">
      <canvas class="screen-tile-canvas d-none" width="1" height="1"></canvas>
      <span class="screen-tile-message"><span></span><span aria-hidden="true"></span></span>
      <span class="screen-tile-offline" aria-hidden="true">
        <i class="bi bi-wifi-off"></i>
        <span class="screen-tile-offline-text">Client Offline</span>
      </span>
    </button>
    <button type="button" class="screen-tile-popout"></button>
    <div class="screen-tile-foot">
      <span class="screen-tile-warning d-none"></span>
      <span class="screen-tile-name"></span>
      <span class="screen-tile-group"></span>
      <select class="form-select form-select-sm screen-tile-screen" aria-label="Screen"></select>
    </div>`;
  const Part = <T extends HTMLElement>(Name: string) =>
    Root.querySelector<T>(`.screen-tile-${Name}`)!;
  const Tile: TileParts = {
    Root,
    Open: Part('open'),
    Canvas: Part('canvas'),
    Message: Part('message'),
    Warning: Part('warning'),
    Name: Part('name'),
    Group: Part('group'),
    Screen: Part('screen'),
    PopOut: Part('popout'),
    Of: null,
    Drawn: '',
    HasPicture: false,
    OfflineTimer: null,
    Still: 0,
  };
  ShowMessage(Tile, WAITING);
  Tile.Open.addEventListener('click', () => Link.Say({ Kind: 'toggle', UUID }));
  // Its two clicks have selected it and let it go again, as in the main window.
  Tile.Open.addEventListener('dblclick', () => OpenLive(UUID));
  Tile.Open.addEventListener('keydown', (Event) => {
    // Space is the click.
    if (Event.key !== 'Enter') return;
    Event.preventDefault();
    if (!Event.repeat) OpenLive(UUID);
  });
  SetIconButton(Tile.PopOut, 'bi-box-arrow-up-right', 'Pop Out');
  Tile.PopOut.addEventListener('click', () => PopOut(UUID));
  Tile.Screen.addEventListener('change', () => {
    Picked.set(UUID, Number(Tile.Screen.value));
    Render();
    Ask();
  });
  TileOf.set(Root, UUID);
  Seen.observe(Root);
  return Tile;
}

function RenderTile(Tile: WallTile): TileParts {
  let Shown = Parts.get(Tile.UUID);
  if (!Shown) {
    Shown = CreateTile(Tile.UUID);
    Parts.set(Tile.UUID, Shown);
  }
  const Signature = JSON.stringify(Tile);
  if (Signature === Shown.Drawn) return Shown;
  Shown.Drawn = Signature;
  Shown.Name.textContent = Tile.Name;
  Shown.Group.textContent = Tile.Group;
  // The colours say how it is, and this says it in words. The popover is for the eyes.
  const Action = Tile.Offline ? `${Tile.Name} is offline` : Tile.Name;
  const Words = [Action, ...Tile.Warnings].join('\n');
  Shown.Open.setAttribute('aria-label', Words);
  Shown.Root.classList.toggle('is-degraded', Tile.Degraded);
  Shown.Warning.classList.toggle('d-none', !Tile.Degraded);
  Shown.Warning.textContent = WarningLabel(Tile.Warnings);
  SetOffline(Shown, Tile.Offline);
  Shown.Screen.replaceChildren(
    ...Tile.Screens.map((Screen) => {
      const Option = new globalThis.Option(`Screen ${Screen.Number}`, String(Screen.Number));
      Option.title = Screen.Title;
      return Option;
    })
  );
  if (Tile.Screen) Shown.Screen.value = String(Tile.Screen);
  if (Shown.Of && Shown.Of !== Tile.Screen && !Tile.Offline) {
    // The picture there is of the other screen, and so is one still to be drawn.
    Shown.Still += 1;
    Shown.HasPicture = false;
    ShowMessage(Shown, WAITING);
  }
  Shown.Of = Tile.Screen;
  Shown.Screen.title =
    Tile.Screens.find((Screen) => Screen.Number === Tile.Screen)?.Title ?? 'Screen';
  Shown.Screen.classList.toggle('d-none', Tile.Offline || Tile.Screens.length < 2);
  return Shown;
}

/** Offline, a tile shows its last picture in grey for a while, and then the offline icon. */
function SetOffline(Tile: TileParts, Offline: boolean): void {
  if (Tile.Root.classList.contains('is-offline') === Offline) return;
  Tile.Root.classList.toggle('is-offline', Offline);
  StopOfflineTimer(Tile);
  const ShowIcon = (On: boolean) => Tile.Root.classList.toggle('is-gone', On);
  ShowIcon(Offline && !Tile.HasPicture);
  if (!Offline) ShowMessage(Tile, WAITING);
  else if (Tile.HasPicture) {
    Tile.OfflineTimer = setTimeout(() => {
      Tile.HasPicture = false;
      // Too old to come back to, as well.
      Tile.Canvas.classList.add('d-none');
      ShowIcon(true);
    }, OFFLINE_PICTURE_MS);
  }
}

function StopOfflineTimer(Tile: TileParts): void {
  if (Tile.OfflineTimer) clearTimeout(Tile.OfflineTimer);
  Tile.OfflineTimer = null;
}

/** In words, and in one or two for a tile that has no room for more (the styles choose). */
function ShowMessage(Tile: TileParts, Text: string): void {
  const [Full, Short] = Tile.Message.children as unknown as [HTMLElement, HTMLElement];
  Full.textContent = Text;
  Short.textContent = Text === WAITING ? 'Waiting...' : 'No picture';
  Tile.Message.title = Text;
  Tile.Message.classList.remove('d-none');
  Tile.Root.classList.add('is-stale');
}

/** Not in the DOM types yet. */
declare const ImageDecoder: new (Options: { data: Uint8Array; type: string }) => {
  decode(): Promise<{ image: VideoFrame }>;
  close(): void;
};

// Not by way of a Blob: that one is handed to the main process and read back from it,
// which with forty clients was more work than everything else here.
async function DecodeStill(Jpeg: Uint8Array): Promise<VideoFrame> {
  const Decoder = new ImageDecoder({ data: Jpeg, type: 'image/jpeg' });
  try {
    return (await Decoder.decode()).image;
  } finally {
    Decoder.close();
  }
}

async function ShowStill(Still: RemoteDesktopStillPush): Promise<void> {
  const Tile = Parts.get(Still.UUID);
  const Wanted = Tiles.find((Entry) => Entry.UUID === Still.UUID);
  // What was still on its way when a client went offline, or the news that it has.
  if (!Tile || !Wanted || Wanted.Offline) return;
  // One that was already on its way when another screen was picked.
  if (Wanted.Screen && Still.ScreenNumber && Still.ScreenNumber !== Wanted.Screen) return;
  const Mine = ++Tile.Still;
  if (!Still.Image) {
    ShowMessage(Tile, Still.Error);
    return;
  }
  let Picture: VideoFrame;
  try {
    Picture = await DecodeStill(Still.Image);
  } catch {
    if (Mine === Tile.Still) ShowMessage(Tile, 'The client sent a picture that cannot be shown.');
    return;
  }
  Fresh.push({ Tile, Mine, Picture });
  // A first one, or one by itself, is not kept waiting.
  const Next = DrawnAt + Math.min(DRAW_EVERY_MS, IntervalMs);
  DrawTimer ??= setTimeout(DrawFresh, Math.max(0, Next - performance.now()));
}

const Fresh: { Tile: TileParts; Mine: number; Picture: VideoFrame }[] = [];
let DrawTimer: ReturnType<typeof setTimeout> | null = null;
let DrawnAt = -Infinity;

function DrawFresh(): void {
  DrawTimer = null;
  DrawnAt = performance.now();
  for (const { Tile, Mine, Picture } of Fresh.splice(0)) {
    if (Mine === Tile.Still) {
      const { Canvas } = Tile;
      const { displayWidth: Width, displayHeight: Height } = Picture;
      if (Canvas.width !== Width) Canvas.width = Width;
      if (Canvas.height !== Height) Canvas.height = Height;
      Canvas.getContext('2d', { alpha: false })?.drawImage(Picture, 0, 0);
      Canvas.classList.remove('d-none');
      Tile.Message.classList.add('d-none');
      Tile.Root.classList.remove('is-stale');
      Tile.HasPicture = true;
    }
    Picture.close();
  }
}

// --- More about one of them -----------------------------------------------------------

let Popover: WallPopover | null = null;

const IsReadable = (Words: HTMLElement): boolean =>
  Words.offsetWidth > 0 && Words.scrollWidth <= Words.clientWidth;

function DetailsOf(Root: HTMLElement): WallDetails | null {
  const UUID = TileOf.get(Root) ?? '';
  const Client = Clients.get(UUID);
  const Tile = Tiles.find((Entry) => Entry.UUID === UUID);
  const Shown = Parts.get(UUID);
  if (!Client || !Tile || !Shown) return null;
  const Shows = {
    Name: IsReadable(Shown.Name),
    Group: IsReadable(Shown.Group),
    Warnings: Tile.Warnings.length < 2 && IsReadable(Shown.Warning),
  };
  return BuildWallDetails(Client, Tile.Group, Tags, Shows, Date.now());
}

function WirePopover(): void {
  Popover = CreateWallPopover(Element('WALL_GRID'), 'screen-tile', DetailsOf);
  // How long it has been offline is counted in it.
  setInterval(() => Popover?.Refresh(), 1000);
}

// --- The page ------------------------------------------------------------------------

function EmptyText(): string {
  if (!Loaded) return 'Loading...';
  if (!FeatureEnabled) return 'Remote Desktop is switched off in ShowTrak Preferences.';
  if (AllTiles.length) return 'No clients match the filter.';
  return 'There are no clients with Remote Desktop on.';
}

let FilterPanel: WallFilterPanel | null = null;
const Show = () => ({ Groups, Tags, Clients });

function FilterBy(Filter: WallFilter): void {
  Remember({ Filter });
  Render();
}

let Drawn = '';
function Render(): void {
  AllTiles = BuildWallTiles([...Clients.values()], Groups, Picked, FeatureEnabled);
  Tiles = SortWallTiles(FilterWallTiles(AllTiles, Settings.Filter, Show()), Settings.Sort);
  FilterPanel?.Refresh();
  if (Viewed) {
    const Client = Clients.get(Viewed);
    // Gone from the server altogether: there is nothing left to come back to.
    if (Client) RenderLive(Client);
    else CloseLive();
  }
  Popover?.Refresh();
  // Clients report once a second and more, mostly nothing that shows here.
  const Signature = JSON.stringify([Tiles, AllTiles.length, Loaded, FeatureEnabled]);
  if (Signature === Drawn) return;
  Drawn = Signature;

  const Rows = Tiles.map(RenderTile).map((Tile) => Tile.Root);
  const Grid = Element('WALL_GRID');
  const Here = Array.from(Grid.children);
  if (Rows.length !== Here.length || Rows.some((Row, Index) => Row !== Here[Index])) {
    Grid.replaceChildren(...Rows);
  }
  const Kept = new Set(Tiles.map((Tile) => Tile.UUID));
  for (const [UUID, Tile] of Parts) {
    if (Kept.has(UUID)) continue;
    Seen.unobserve(Tile.Root);
    Visible.delete(UUID);
    StopOfflineTimer(Tile);
    Parts.delete(UUID);
  }
  const Empty = Element('WALL_EMPTY');
  Empty.classList.toggle('d-none', Tiles.length > 0);
  Element('WALL_EMPTY_TEXT').textContent = EmptyText();
  Element('WALL_SHOW_ALL').classList.toggle('d-none', !AllTiles.length);
  ShowSelection();
  AskSoon();
}

// --- What is selected, and its menu ------------------------------------------------------

/** All of it: monitors as well, and clients that have no tile here. */
let Selected: ReadonlySet<string> = new Set();

function ShowSelection(): void {
  for (const [UUID, Tile] of Parts) {
    const On = Selected.has(UUID);
    Tile.Root.classList.toggle('is-selected', On);
    Tile.Open.setAttribute('aria-pressed', String(On));
  }
}

const Link = LinkToMainWindow((Message: FromMainWindow) => {
  if (Message.Kind === 'selection') {
    Selected = new Set(Message.UUIDs);
    ShowSelection();
  } else if (Message.Kind === 'menu') {
    if (!Viewed) Menu.Show(Message.Menu, Message.Rows);
  } else {
    Menu.Question(Message.Question, Message.Ask).catch((Err: unknown) =>
      HandleNonFatalError('Multiview:Question', Err)
    );
  }
});

const SelectAll = () => Link.Say({ Kind: 'select', UUIDs: Tiles.map((Tile) => Tile.UUID) });

const Menu = CreateWallMenu({
  Link,
  // An action runs on all that is selected, and some of it may be out of sight.
  Notice() {
    const Shown = Tiles.filter((Tile) => Selected.has(Tile.UUID)).length;
    const Unseen = Selected.size - Shown;
    return Unseen ? `${Selected.size} Selected, ${Unseen} Not Shown Here` : null;
  },
  OpenSelected() {
    const [Only] = Selected;
    if (Only) OpenLive(Only);
  },
  SelectAll,
});

function OpenMenuAt(Event: JQuery.TriggeredEvent, On: globalThis.Element | null): void {
  // Live, a right click is the client's.
  if (Viewed) return;
  Popover?.Hide();
  const Tile = On?.closest('.screen-tile');
  Menu.Ask(Event, (Tile && TileOf.get(Tile)) ?? null);
}

/** Without a mouse: on the tile with the keyboard, or in the middle. */
function OpenMenuByKey(): void {
  const Tile = document.activeElement?.closest('.screen-tile') ?? null;
  const Box = (Tile ?? document.body).getBoundingClientRect();
  const Event = $.Event('contextmenu') as unknown as JQuery.TriggeredEvent;
  Event.clientX = Box.left + Box.width / 2;
  Event.clientY = Box.top + Box.height / 2;
  Event.pageX = Event.clientX;
  Event.pageY = Event.clientY;
  OpenMenuAt(Event, Tile);
}

/** The main window's shortcuts for the selection. */
function OnSelectionKey(Event: KeyboardEvent): void {
  const Target = Event.target as HTMLElement;
  // Answered already, by the menu or the live view.
  if (Event.defaultPrevented) return;
  if (Viewed || Menu.IsBusy() || Target.closest('input, select')) return;
  // The filter's panel has its own Escape.
  if (document.querySelector(':popover-open')) return;
  const Key = Event.key.toLowerCase();
  const IsCommand = (Event.ctrlKey || Event.metaKey) && !Event.altKey;
  const Does = (): (() => void) | null => {
    if (Event.key === 'Escape') return () => Link.Say({ Kind: 'clear' });
    if (Event.key === 'ContextMenu' || (Event.shiftKey && Event.key === 'F10')) {
      return OpenMenuByKey;
    }
    if (!IsCommand) return null;
    if (Key === 'a') return SelectAll;
    if (Key === 'd') return () => Link.Say({ Kind: 'clear' });
    return Event.shiftKey && Key === 'm' ? OpenMenuByKey : null;
  };
  const Do = Does();
  if (!Do) return;
  Event.preventDefault();
  Do();
}

function WireSelection(): void {
  $(document).on('contextmenu', (Event) => {
    Event.preventDefault();
    OpenMenuAt(Event, Event.target as unknown as globalThis.Element);
  });
  document.addEventListener('keydown', OnSelectionKey);
  Link.Say({ Kind: 'hello' });
}

// --- Asking for pictures ----------------------------------------------------------------

let AskTimer: ReturnType<typeof setTimeout> | null = null;
let Asked = '';

function AskSoon(): void {
  if (!AskTimer) AskTimer = setTimeout(Ask, ASK_DELAY_MS);
}

/** Say what this window is showing, if that is not what the server was told last. */
function Ask(): void {
  if (AskTimer) clearTimeout(AskTimer);
  AskTimer = null;
  const First = Tiles.map((Tile) => Parts.get(Tile.UUID)).find((Tile) => Tile);
  const Request =
    Viewed || !First || document.hidden
      ? null
      : BuildWallRequest(Tiles, Visible, IntervalMs, {
          Width: First.Open.clientWidth,
          Height: First.Open.clientHeight,
          Scale: window.devicePixelRatio || 1,
        });
  const Signature = JSON.stringify(Request);
  if (Signature === Asked) return;
  Asked = Signature;
  window.API.SetRemoteDesktopWall(Request)
    .then(([Err]) => {
      if (Err) HandleNonFatalError('Multiview:Ask', Err);
    })
    .catch((Err: unknown) => HandleNonFatalError('Multiview:Ask', Err));
}

// --- One client, live ---------------------------------------------------------------------

function RenderLive(Client: ClientView): void {
  const Name = Client.Nickname || Client.Hostname || Client.UUID;
  const Title = Element('WALL_LIVE_NAME');
  if (Title.textContent !== Name) {
    Title.textContent = Name;
    Title.title = Name;
  }
  View?.SetClient(Client);
}

/** In a window of its own, or that brought to the front. */
function PopOut(UUID: string): void {
  const Screen = Tiles.find((Tile) => Tile.UUID === UUID)?.LiveScreen ?? null;
  window.API.PopOutRemoteDesktop(UUID, Screen)
    .then(([Err]) => {
      if (Err) HandleNonFatalError('Multiview:PopOut', Err);
    })
    .catch((Err: unknown) => HandleNonFatalError('Multiview:PopOut', Err));
}

function OpenLive(UUID: string): void {
  const Client = Clients.get(UUID);
  const IsOffline = Tiles.find((Tile) => Tile.UUID === UUID)?.Offline ?? !Client?.Online;
  if (!Client || View || IsOffline) return;
  if (Client.RemoteDesktop?.Popout) return PopOut(UUID);
  Viewed = UUID;
  Popover?.Hide();
  document.body.classList.add('is-live');
  View = new RemoteDesktopView(Element('WALL_LIVE_VIEW'), {
    FeatureEnabled: () => FeatureEnabled,
    PinnedByDefault: () => PinnedByDefault,
    // Into a window of its own: this one has the others to show again.
    OnMoved: CloseLive,
  });
  RenderLive(Client);
  View.Connect(Tiles.find((Tile) => Tile.UUID === UUID)?.LiveScreen ?? null);
  // The tiles cannot be seen meanwhile.
  Ask();
}

function CloseLive(): void {
  const UUID = Viewed;
  View?.Dispose();
  View = null;
  Viewed = null;
  document.body.classList.remove('is-live');
  AskSoon();
  if (UUID) Parts.get(UUID)?.Open.focus();
}

// --- The bar at the bottom -----------------------------------------------------------------

function WireBar(): void {
  const Bar = Element('WALL_BAR');
  let Leaving: ReturnType<typeof setTimeout> | null = null;
  const Stay = (): void => {
    if (Leaving) clearTimeout(Leaving);
    Leaving = null;
    Bar.classList.add('is-near');
  };
  const LeaveIn = (Ms: number): void => {
    Leaving ??= setTimeout(() => {
      Leaving = null;
      Bar.classList.remove('is-near');
    }, Ms);
  };
  const Follow = (Event: PointerEvent): void => {
    // The slider keeps the mouse while it is dragged, wherever that goes.
    const IsDragging = Event.buttons > 0 && Bar.contains(Event.target as Node);
    if (IsDragging || Event.clientY >= window.innerHeight - BAR_NEAR_PX) Stay();
    else LeaveIn(BAR_LINGERS_MS);
  };
  document.addEventListener('pointermove', Follow);
  document.addEventListener('pointerdown', Follow);
  document.documentElement.addEventListener('pointerleave', () => LeaveIn(BAR_LINGERS_MS));
  Stay();
  LeaveIn(BAR_GREETS_MS);
}

// --- Full screen on a Mac -----------------------------------------------------------------

interface TitleBarOverlay extends EventTarget {
  readonly visible: boolean;
}

/** macOS puts its window buttons away in full screen: the title bar has nothing to hold. */
function FollowFullScreen(): void {
  const Overlay = (navigator as Navigator & { windowControlsOverlay?: TitleBarOverlay })
    .windowControlsOverlay;
  if (DetectKeyPlatform(navigator.userAgent) !== 'mac' || !Overlay) return;
  // The width as well: a page that is still loading has no buttons yet either.
  const Follow = () =>
    document.body.classList.toggle(
      'is-full-screen',
      !Overlay.visible && window.innerWidth === window.screen.width
    );
  Overlay.addEventListener('geometrychange', Follow);
  window.addEventListener('resize', Follow);
  Follow();
}

// --- Start ------------------------------------------------------------------------------------

function WireControls(): void {
  WireWallSort(Settings.Sort, (Sort) => {
    Remember({ Sort });
    Render();
  });

  for (const ID of ['WALL_SHOW_ALL', 'WALL_FILTER_CLEAR']) {
    Element(ID).addEventListener('click', () => FilterBy(NO_WALL_FILTER));
  }
  FilterPanel = CreateWallFilter(
    () => BuildWallChoices(AllTiles, Settings.Filter, Show()),
    () => Settings.Filter,
    FilterBy
  );

  // To the right is closer: fewer tiles side by side, each one larger.
  const Zoom = Element<HTMLInputElement>('WALL_ZOOM');
  const ZoomTo = (Columns: number): void => {
    Remember({ Columns: Math.min(WALL_MAX_COLUMNS, Math.max(1, Columns)) });
    ShowZoom();
    AskSoon();
  };
  const ShowZoom = (): void => {
    const { Columns } = Settings;
    Zoom.value = String(WALL_MAX_COLUMNS + 1 - Columns);
    Zoom.setAttribute('aria-valuetext', `${Columns} side by side`);
    document.body.style.setProperty('--wall-columns', String(Columns));
  };
  Zoom.max = String(WALL_MAX_COLUMNS);
  Zoom.addEventListener('input', () => ZoomTo(WALL_MAX_COLUMNS + 1 - Number(Zoom.value)));
  for (const [ID, Icon, Words, Step] of [
    ['WALL_ZOOM_OUT', 'bi-zoom-out', 'Zoom Out', 1],
    ['WALL_ZOOM_IN', 'bi-zoom-in', 'Zoom In', -1],
  ] as const) {
    const Button = Element(ID);
    SetIconButton(Button, Icon, Words);
    Button.title = Words;
    Button.addEventListener('click', () => ZoomTo(Settings.Columns + Step));
  }
  ShowZoom();

  const Back = Element('WALL_BACK');
  SetIconButton(Back, 'bi-arrow-left', 'All Screens');
  Back.append(' All Screens');
  Back.addEventListener('click', CloseLive);
  // Not while in control: Escape is then the client's, or a slip.
  document.addEventListener('keydown', (Event) => {
    if (Event.key !== 'Escape' || !View || View.IsInControl) return;
    Event.preventDefault();
    CloseLive();
  });
  new ResizeObserver(() => AskSoon()).observe(Element('WALL_GRID'));
  // Minimised, or behind another window: nobody is looking at any of it.
  document.addEventListener('visibilitychange', Ask);
}

function Init(): void {
  WireControls();
  WireSelection();
  WireBar();
  FollowFullScreen();
  WirePopover();
  window.API.OnSetTagList((List) => {
    Tags = Array.isArray(List) ? List : [];
    Render();
  });
  window.API.SetFullClientList((List, AllGroups) => {
    Clients = IndexClients(Array.isArray(List) ? List : []);
    Groups = Array.isArray(AllGroups) ? AllGroups : [];
    Loaded = true;
    Render();
  });
  window.API.ClientPatches((Patches) => {
    for (const Patch of Patches) {
      const Client = Clients.get(Patch.UUID);
      if ('MultiviewScreen' in Patch) Picked.delete(Patch.UUID);
      if (Client) ApplyClientPatch(Client, Patch);
    }
    Render();
  });
  window.API.UpdateSettings((List) => {
    FeatureEnabled = IsSettingOn(List, REMOTE_DESKTOP_SETTING_KEY);
    PinnedByDefault = IsSettingOn(List, REMOTE_DESKTOP_PIN_SETTING_KEY);
    IntervalMs = MultiviewInterval(
      List.find(({ Key }) => Key === MULTIVIEW_INTERVAL_SETTING_KEY)?.Value
    );
    Render();
    AskSoon();
  });
  window.API.OnRemoteDesktopStill((Still) => {
    ShowStill(Still).catch((Err: unknown) => HandleNonFatalError('Multiview:Still', Err));
  });
  Render();
  // Last: the server answers with the clients, the groups and the settings.
  window.API.Loaded().catch((Err: unknown) => HandleNonFatalError('Multiview:Loaded', Err));
}

Init();
