// The wall of client screens (remote-desktop-wall.html): a small picture of every
// client that can show its screen, a few seconds old at most, in a window of its
// own. A click on one opens it live, in the same window, or in one of its own with
// the button in its corner.
//
// This is a page by itself, with none of the main window's modules: it hears of
// clients, groups and settings, and nothing else. Pictures are only asked for
// while there is a tile on screen to show them in, at the size it is drawn; the
// server spreads the requests out and stops when the window cannot be seen.
import type { ClientView, GroupView, RemoteDesktopStillPush } from '@showtrak/protocol';
import { HandleNonFatalError } from '@showtrak/protocol/ui/errors';
import { REMOTE_DESKTOP_SETTING_KEY } from '../../../common/remote-desktop';
import { ApplyClientPatch, IndexClients } from './lib/client-patches';
import { SetIconButton } from './lib/remote-desktop-markup';
import { RemoteDesktopView } from './lib/remote-desktop-view';
import {
  BuildWallModel,
  BuildWallRequest,
  IntervalLabel,
  ParseWallSettings,
  WALL_INTERVALS,
  type WallAbsentee,
  type WallTile,
  type WallTileSize,
} from './lib/remote-desktop-wall-model';

const STORAGE_KEY = 'showtrak.ui.clientScreens';
// The window's edge being dragged, or the grid scrolled past: asked once it rests.
const ASK_DELAY_MS = 150;
// Pictures are put on the wall together, this far apart at the least: for each one drawn by
// itself the whole window is put together again, 40 times a second with 40 clients.
const DRAW_EVERY_MS = 250;

const Element = <T extends HTMLElement>(ID: string): T => document.getElementById(ID) as T;

let Clients: Map<string, ClientView> = new Map();
let Groups: GroupView[] = [];
let FeatureEnabled = true;
// Nothing is known until the server's first list: an empty wall says so.
let Loaded = false;
let Tiles: WallTile[] = [];
let Settings = ParseWallSettings(ReadStored());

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
  Name: HTMLElement;
  Group: HTMLElement;
  Screen: HTMLSelectElement;
  PopOut: HTMLButtonElement;
  Time: HTMLElement;
  /** The tile as last drawn, so that nothing is redrawn for nothing. */
  Drawn: string;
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
      <span class="screen-tile-message">Waiting for a picture...</span>
    </button>
    <button type="button" class="screen-tile-popout"></button>
    <div class="screen-tile-foot">
      <div class="screen-tile-words">
        <div class="screen-tile-name"></div>
        <div class="screen-tile-detail">
          <span class="screen-tile-group"></span>
          <span class="screen-tile-time"></span>
        </div>
      </div>
      <select class="form-select form-select-sm screen-tile-screen" aria-label="Screen"></select>
    </div>`;
  const Part = <T extends HTMLElement>(Name: string) =>
    Root.querySelector<T>(`.screen-tile-${Name}`)!;
  const Tile: TileParts = {
    Root,
    Open: Part('open'),
    Canvas: Part('canvas'),
    Message: Part('message'),
    Name: Part('name'),
    Group: Part('group'),
    Screen: Part('screen'),
    PopOut: Part('popout'),
    Time: Part('time'),
    Drawn: '',
    Still: 0,
  };
  Tile.Open.addEventListener('click', () => OpenLive(UUID));
  SetIconButton(Tile.PopOut, 'bi-box-arrow-up-right', 'Pop Out');
  Tile.PopOut.addEventListener('click', () => PopOut(UUID));
  Tile.Screen.addEventListener('change', () => {
    Remember({ Screens: { ...Settings.Screens, [UUID]: Number(Tile.Screen.value) } });
    Render();
    // The picture there is of the other screen, and so is one still to be drawn.
    Tile.Still += 1;
    ShowMessage(Tile, 'Waiting for a picture...');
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
  Shown.Name.title = Tile.Name;
  Shown.Group.textContent = Tile.Group;
  Shown.Group.title = Tile.Group;
  Shown.Open.title = `Open ${Tile.Name}`;
  Shown.Open.setAttribute('aria-label', `Open ${Tile.Name}`);
  Shown.Screen.replaceChildren(
    ...Tile.Screens.map((Screen) => {
      const Option = new globalThis.Option(`Screen ${Screen.Number}`, String(Screen.Number));
      Option.title = Screen.Title;
      return Option;
    })
  );
  if (Tile.Screen) Shown.Screen.value = String(Tile.Screen);
  Shown.Screen.title =
    Tile.Screens.find((Screen) => Screen.Number === Tile.Screen)?.Title ?? 'Screen';
  Shown.Screen.classList.toggle('d-none', Tile.Screens.length < 2);
  return Shown;
}

function ShowMessage(Tile: TileParts, Text: string): void {
  Tile.Message.textContent = Text;
  Tile.Message.title = Text;
  Tile.Message.classList.remove('d-none');
  Tile.Root.classList.add('is-stale');
}

async function ShowStill(Still: RemoteDesktopStillPush): Promise<void> {
  const Tile = Parts.get(Still.UUID);
  const Wanted = Tiles.find((Entry) => Entry.UUID === Still.UUID);
  if (!Tile || !Wanted) return;
  // One that was already on its way when another screen was picked.
  if (Wanted.Screen && Still.ScreenNumber && Still.ScreenNumber !== Wanted.Screen) return;
  const Mine = ++Tile.Still;
  if (!Still.Image) {
    ShowMessage(Tile, Still.Error);
    return;
  }
  let Picture: ImageBitmap;
  try {
    Picture = await createImageBitmap(
      new Blob([Still.Image as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })
    );
  } catch {
    if (Mine === Tile.Still) ShowMessage(Tile, 'The client sent a picture that cannot be shown.');
    return;
  }
  Fresh.push({ Tile, Mine, Picture, At: Still.At });
  // A first one, or one by itself, is not kept waiting.
  DrawTimer ??= setTimeout(DrawFresh, Math.max(0, DrawnAt + DRAW_EVERY_MS - performance.now()));
}

const Fresh: { Tile: TileParts; Mine: number; Picture: ImageBitmap; At: number }[] = [];
let DrawTimer: ReturnType<typeof setTimeout> | null = null;
let DrawnAt = -Infinity;

function DrawFresh(): void {
  DrawTimer = null;
  DrawnAt = performance.now();
  for (const { Tile, Mine, Picture, At } of Fresh.splice(0)) {
    if (Mine === Tile.Still) {
      const { Canvas } = Tile;
      if (Canvas.width !== Picture.width) Canvas.width = Picture.width;
      if (Canvas.height !== Picture.height) Canvas.height = Picture.height;
      Canvas.getContext('2d', { alpha: false })?.drawImage(Picture, 0, 0);
      Canvas.classList.remove('d-none');
      Tile.Message.classList.add('d-none');
      Tile.Root.classList.remove('is-stale');
      Tile.Time.textContent = new Date(At).toLocaleTimeString('en-GB');
      Tile.Time.title = 'When the picture last changed';
    }
    Picture.close();
  }
}

// --- The page ------------------------------------------------------------------------

function RenderUnavailable(Unavailable: readonly WallAbsentee[]): void {
  // Switched off, there is one reason for all of them, and it is said above.
  const Hidden = Unavailable.length === 0 || !FeatureEnabled;
  Element('WALL_UNAVAILABLE').classList.toggle('d-none', Hidden);
  Element('WALL_UNAVAILABLE_COUNT').textContent = `Not available (${Unavailable.length})`;
  Element('WALL_UNAVAILABLE_LIST').replaceChildren(
    ...Unavailable.map((Client) => {
      const Row = document.createElement('li');
      Row.className = 'wall-unavailable-row';
      for (const [Class, Text] of [
        ['name', Client.Name],
        ['group', Client.Group],
        ['reason', Client.Reason],
      ] as const) {
        const Cell = document.createElement('span');
        Cell.className = `wall-unavailable-${Class}`;
        Cell.textContent = Text;
        Cell.title = Text;
        Row.append(Cell);
      }
      return Row;
    })
  );
}

function EmptyText(Unavailable: number): string {
  if (!Loaded) return 'Loading...';
  if (!FeatureEnabled) return 'Remote Desktop is switched off in ShowTrak Preferences.';
  if (Unavailable) return 'No client can show its screen right now.';
  return 'There are no clients yet.';
}

let Drawn = '';
function Render(): void {
  const Model = BuildWallModel([...Clients.values()], Groups, Settings.Screens, FeatureEnabled);
  Tiles = Model.Tiles;
  if (Viewed) {
    const Client = Clients.get(Viewed);
    // Gone from the server altogether: there is nothing left to come back to.
    if (Client) RenderLive(Client);
    else CloseLive();
  }
  // Clients report once a second and more, mostly nothing that shows here.
  const Signature = JSON.stringify([Model, Loaded, FeatureEnabled]);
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
    Parts.delete(UUID);
  }
  const Empty = Element('WALL_EMPTY');
  Empty.classList.toggle('d-none', Tiles.length > 0);
  Empty.textContent = EmptyText(Model.Unavailable.length);
  const All = Tiles.length + Model.Unavailable.length;
  Element('WALL_COUNT').textContent = Loaded
    ? `${Tiles.length} of ${All} client${All === 1 ? '' : 's'}`
    : '';
  RenderUnavailable(Model.Unavailable);
  AskSoon();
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
      : BuildWallRequest(Tiles, Visible, Settings.IntervalSeconds, {
          Width: First.Open.clientWidth,
          Height: First.Open.clientHeight,
          Scale: window.devicePixelRatio || 1,
        });
  const Signature = JSON.stringify(Request);
  if (Signature === Asked) return;
  Asked = Signature;
  window.API.SetRemoteDesktopWall(Request)
    .then(([Err]) => {
      if (Err) HandleNonFatalError('ClientScreens:Ask', Err);
    })
    .catch((Err: unknown) => HandleNonFatalError('ClientScreens:Ask', Err));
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
  const Screen = Tiles.find((Tile) => Tile.UUID === UUID)?.Screen ?? null;
  window.API.PopOutRemoteDesktop(UUID, Screen)
    .then(([Err]) => {
      if (Err) HandleNonFatalError('ClientScreens:PopOut', Err);
    })
    .catch((Err: unknown) => HandleNonFatalError('ClientScreens:PopOut', Err));
}

function OpenLive(UUID: string): void {
  const Client = Clients.get(UUID);
  if (!Client || View) return;
  if (Client.RemoteDesktop?.Popout) return PopOut(UUID);
  Viewed = UUID;
  document.body.classList.add('is-live');
  View = new RemoteDesktopView(Element('WALL_LIVE_VIEW'), {
    FeatureEnabled: () => FeatureEnabled,
    // Into a window of its own: this one has the others to show again.
    OnMoved: CloseLive,
  });
  RenderLive(Client);
  View.Connect(Tiles.find((Tile) => Tile.UUID === UUID)?.Screen ?? null);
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

// --- Start ------------------------------------------------------------------------------------

function WireControls(): void {
  const Interval = Element<HTMLSelectElement>('WALL_INTERVAL');
  Interval.replaceChildren(
    ...WALL_INTERVALS.map((Seconds) => new Option(IntervalLabel(Seconds), String(Seconds)))
  );
  Interval.value = String(Settings.IntervalSeconds);
  Interval.addEventListener('change', () => {
    Remember({ IntervalSeconds: Number(Interval.value) });
    Ask();
  });

  const Buttons = Array.from(document.querySelectorAll<HTMLElement>('[data-tile-size]'));
  const ShowSize = (): void => {
    document.body.dataset.tileSize = Settings.Size;
    for (const Button of Buttons) {
      const Active = Button.dataset.tileSize === Settings.Size;
      Button.classList.toggle('is-active', Active);
      Button.setAttribute('aria-pressed', Active ? 'true' : 'false');
    }
  };
  for (const Button of Buttons) {
    Button.addEventListener('click', () => {
      Remember({ Size: Button.dataset.tileSize as WallTileSize });
      ShowSize();
      AskSoon();
    });
  }
  ShowSize();

  const Unavailable = Element<HTMLDetailsElement>('WALL_UNAVAILABLE');
  Unavailable.open = Settings.ShowUnavailable;
  Unavailable.addEventListener('toggle', () => Remember({ ShowUnavailable: Unavailable.open }));

  const Back = Element('WALL_BACK');
  SetIconButton(Back, 'bi-arrow-left', 'All Screens');
  Back.append(' All Screens');
  Back.addEventListener('click', CloseLive);
  // Not while in control: Escape is then the client's, or a slip.
  document.addEventListener('keydown', (Event) => {
    if (Event.key === 'Escape' && View && !View.IsInControl) CloseLive();
  });
  new ResizeObserver(() => AskSoon()).observe(Element('WALL_GRID'));
  // Minimised, or behind another window: nobody is looking at any of it.
  document.addEventListener('visibilitychange', Ask);
}

function Init(): void {
  WireControls();
  window.API.SetFullClientList((List, AllGroups) => {
    Clients = IndexClients(Array.isArray(List) ? List : []);
    Groups = Array.isArray(AllGroups) ? AllGroups : [];
    Loaded = true;
    Render();
  });
  window.API.ClientPatches((Patches) => {
    for (const Patch of Patches) {
      const Client = Clients.get(Patch.UUID);
      if (Client) ApplyClientPatch(Client, Patch);
    }
    Render();
  });
  window.API.UpdateSettings((List) => {
    const Setting = List.find((Entry) => Entry && Entry.Key === REMOTE_DESKTOP_SETTING_KEY);
    FeatureEnabled = !Setting || Setting.Value !== false;
    Render();
  });
  window.API.OnRemoteDesktopStill((Still) => {
    ShowStill(Still).catch((Err: unknown) => HandleNonFatalError('ClientScreens:Still', Err));
  });
  Render();
  // Last: the server answers with the clients, the groups and the settings.
  window.API.Loaded().catch((Err: unknown) => HandleNonFatalError('ClientScreens:Loaded', Err));
}

Init();
