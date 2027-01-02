// Multiview's popover: what is known of the client under the mouse, or of the one that
// was reached with Tab, beside its tile. What is in it is decided by
// lib/remote-desktop-wall-details.
//
// Only a mouse that moves opens one. Tiles also come to lie under a mouse that rests,
// and a tile gets the focus back with its window: nobody asked for anything then.
import type { TagView } from '@showtrak/protocol';
import { ScriptColourHex } from './lib/script-colours';
import { TagBadgeIconName, TagBadgeLabel, TagShowsIcon, TagShowsLabel } from './lib/tag-badges';
import type { WallDetails } from './lib/remote-desktop-wall-details';

// Not for a mouse that is only passing. Once one is up, the next is there at once.
const SHOW_AFTER_MS = 250;
/** Off the tiles for this long it goes. Crossing the gap between two takes less. */
const LEAVE_AFTER_MS = 150;
/** Up for this long with nobody moving the mouse or pressing a key, it goes too. */
export const POPOVER_IDLE_MS = 10_000;
/** What gets the focus this soon after Tab was pressed got it from that. */
const TAB_MS = 100;
const GAP_PX = 8;

export interface WallPopover {
  /** What it says may have changed. */
  Refresh(): void;
  Hide(): void;
}

function Part(Class: string, Text = ''): HTMLElement {
  const Made = document.createElement('div');
  Made.className = Class;
  Made.textContent = Text;
  return Made;
}

function TagBadge(Tag: TagView): HTMLElement {
  const Badge = Part('wall-popover-tag');
  Badge.style.setProperty('--tag-colour', ScriptColourHex(Tag.Colour));
  if (TagShowsIcon(Tag)) {
    const Icon = document.createElement('i');
    Icon.className = `bi bi-${TagBadgeIconName(Tag)}`;
    Badge.append(Icon);
  }
  if (TagShowsLabel(Tag)) Badge.append(TagBadgeLabel(Tag));
  return Badge;
}

function Meter(Label: string, Percent: number): HTMLElement[] {
  const Value = Part('wall-popover-meter');
  const Fill = Part('wall-popover-fill');
  Fill.style.width = `${Percent}%`;
  const Bar = Part('wall-popover-bar');
  Bar.append(Fill);
  Value.append(Bar, Part('wall-popover-percent', `${Percent}%`));
  return [Part('wall-popover-label', Label), Value];
}

function Contents(Details: WallDetails): HTMLElement[] {
  const Made = Details.Warnings.map((Warning) => Part('wall-popover-warning', Warning));
  const Table = Part('wall-popover-table');
  for (const { Label, Value } of Details.Rows) {
    Table.append(Part('wall-popover-label', Label), Part('wall-popover-value', Value));
  }
  for (const { Label, Percent } of Details.Meters) Table.append(...Meter(Label, Percent));
  Made.push(Table);
  if (Details.Tags.length) {
    const Tags = Part('wall-popover-tags');
    Tags.append(...Details.Tags.map(TagBadge));
    Made.push(Tags);
  }
  return Made;
}

/** Under the tile, or else over it, beside it, or on it: the first that has room. */
function PlaceBeside(Popover: HTMLElement, Tile: DOMRect): void {
  const { offsetWidth: Width, offsetHeight: Height } = Popover;
  const Right = window.innerWidth - GAP_PX;
  const Bottom = window.innerHeight - GAP_PX;
  const Across = Math.min(Tile.left, Right - Width);
  const Down = Math.min(Tile.top, Bottom - Height);
  const [Left, Top] =
    Tile.bottom + GAP_PX + Height <= Bottom
      ? [Across, Tile.bottom + GAP_PX]
      : Tile.top - GAP_PX - Height >= GAP_PX
        ? [Across, Tile.top - GAP_PX - Height]
        : Tile.right + GAP_PX + Width <= Right
          ? [Tile.right + GAP_PX, Down]
          : Tile.left - GAP_PX - Width >= GAP_PX
            ? [Tile.left - GAP_PX - Width, Down]
            : [Tile.left + GAP_PX, Tile.top + GAP_PX];
  Popover.style.left = `${Math.max(GAP_PX, Left)}px`;
  Popover.style.top = `${Math.max(GAP_PX, Top)}px`;
}

/**
 * A popover for the tiles in this grid. `DetailsOf` is asked for what to say of a tile,
 * each time it may have changed, and answers null for one that is no longer there.
 */
export function CreateWallPopover(
  Grid: HTMLElement,
  TileClass: string,
  DetailsOf: (Tile: HTMLElement) => WallDetails | null
): WallPopover {
  const Popover = Part('wall-popover d-none');
  // The tile's button says it all to a screen reader.
  Popover.setAttribute('aria-hidden', 'true');
  document.body.append(Popover);
  let Over: HTMLElement | null = null;
  let ByMouse = false;
  // Clicked: no more about this one until the mouse has been elsewhere.
  let Done: HTMLElement | null = null;
  // To show it, or to take it away: never both.
  let Timer: ReturnType<typeof setTimeout> | null = null;
  let Leaving = false;
  let IdleTimer: ReturnType<typeof setTimeout> | null = null;
  let Active = 0;
  let Mouse: PointerEvent | null = null;
  let Tabbed = -Infinity;
  let Said = '';
  const IsUp = (): boolean => !Popover.classList.contains('d-none');

  const Stop = (): void => {
    if (Timer) clearTimeout(Timer);
    Timer = null;
    Leaving = false;
  };
  const Hide = (): void => {
    Stop();
    if (IdleTimer) clearTimeout(IdleTimer);
    IdleTimer = null;
    Over = null;
    Popover.classList.add('d-none');
  };
  const HideWhenIdle = (): void => {
    const Left = Active + POPOVER_IDLE_MS - performance.now();
    if (Left <= 0) Hide();
    else IdleTimer = setTimeout(HideWhenIdle, Left);
  };
  const TileOf = (On: EventTarget | null): HTMLElement | null =>
    (On as Element | null)?.closest<HTMLElement>(`.${TileClass}`) ?? null;
  // The tile can have gone from under the mouse, which does not say so itself.
  const IsThere = (Tile: HTMLElement): boolean =>
    ByMouse && Mouse
      ? TileOf(document.elementFromPoint(Mouse.clientX, Mouse.clientY)) === Tile
      : Tile.isConnected;
  const Draw = (): void => {
    const Details = Over && IsThere(Over) ? DetailsOf(Over) : null;
    if (!Over || !Details) return Hide();
    const Saying = JSON.stringify(Details);
    if (Saying !== Said || !IsUp()) Popover.replaceChildren(...Contents(Details));
    Said = Saying;
    Popover.classList.remove('d-none');
    PlaceBeside(Popover, Over.getBoundingClientRect());
    if (!IdleTimer) HideWhenIdle();
  };
  const Show = (Tile: HTMLElement, WithMouse: boolean): void => {
    ByMouse = WithMouse;
    if (Leaving) Stop();
    if (Tile === Over) return;
    Stop();
    Over = Tile;
    if (IsUp()) Draw();
    else Timer = setTimeout(Draw, SHOW_AFTER_MS);
  };
  const Leave = (): void => {
    if (!Over || Leaving) return;
    if (!IsUp()) return Hide();
    Leaving = true;
    Timer = setTimeout(Hide, LEAVE_AFTER_MS);
  };

  document.addEventListener('pointermove', (Event) => {
    // One is also made up when the page moves under a mouse that rests.
    const IsSame = Event.screenX === Mouse?.screenX && Event.screenY === Mouse.screenY;
    if (Event.pointerType === 'touch' || IsSame) return;
    Mouse = Event;
    Active = performance.now();
    const Tile = TileOf(Event.target);
    if (Tile !== Done) Done = null;
    if (Tile && !Done) Show(Tile, true);
    else Leave();
  });
  document.addEventListener(
    'keydown',
    (Event) => {
      Active = performance.now();
      if (Event.key === 'Tab') Tabbed = Active;
    },
    true
  );
  Grid.addEventListener('focusin', (Event) => {
    const Tile = TileOf(Event.target);
    if (Tile && performance.now() - Tabbed < TAB_MS) Show(Tile, false);
  });
  Grid.addEventListener('focusout', Hide);
  Grid.addEventListener('pointerdown', (Event) => {
    Hide();
    Done = TileOf(Event.target);
  });
  // Out of the window, where nothing is heard of the mouse any more.
  document.documentElement.addEventListener('pointerleave', Hide);
  document.addEventListener('visibilitychange', Hide);
  // Whatever scrolls, the tile is somewhere else now.
  document.addEventListener('scroll', Hide, { capture: true, passive: true });
  window.addEventListener('blur', Hide);

  return {
    Refresh: () => {
      if (Over && IsUp()) Draw();
    },
    Hide,
  };
}
