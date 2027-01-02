// Remote Desktop's wall of client screens: which clients have a tile and in what
// order, what the server is asked for, and what is remembered. Pure, so the rules
// can be tested without a DOM (remote-desktop-wall.ts draws it).
import type { ClientView, GroupView, RemoteDesktopWallRequest } from '@showtrak/protocol';
import {
  GetRemoteDesktopBlockReason,
  REMOTE_DESKTOP_MAX_TILES,
  type RemoteDesktopBlockReason,
} from '../../../../common/remote-desktop';
import { BuildGroupRenderOrder, type ClientWithKeyChange } from './client-list-layout';
import {
  GroupKeyOf,
  WALL_SORTS,
  type WallFilter,
  type WallSort,
} from './remote-desktop-wall-filter';
import { PickScreen, ScreenOptions, type ScreenOption } from './remote-desktop-model';

export interface WallTile {
  UUID: string;
  Name: string;
  Group: string;
  GroupID: number | null;
  /** The group, as the filter knows it. */
  GroupKey: string;
  IP: string;
  Screens: ScreenOption[];
  /** The screen shown. Null when the client has reported none: the server picks. */
  Screen: number | null;
  /** The one a double click opens. */
  LiveScreen: number | null;
  /** It keeps its place, with nothing to ask it for. */
  Offline: boolean;
  /** Online, with something monitored on it that is not right. */
  Degraded: boolean;
  /** What that is, a line each. */
  Warnings: string[];
  /**
   * Its encryption key is not the one on record, which is all that keeps its screen from
   * being seen: 'different'. 'reset' from when the new one was accepted until it is back.
   */
  Key: 'different' | 'reset' | null;
}

type WallClient = Pick<ClientView, 'UUID'> & ClientWithKeyChange;

/** Whether the key is all there is in the way. */
function HasDifferentKey(Client: WallClient, Block: RemoteDesktopBlockReason): boolean {
  // Let in, and not believed. It says itself whether its screen could be seen: the server
  // has 'unencrypted' for one that could, if the client were proven.
  if (Block === 'key-changed') return Client.RemoteDesktop?.Reason === 'unencrypted';
  // Refused, where encryption is required: nothing else is heard from it.
  return (
    Block === 'offline' && Client.EncryptionBlock === 'key' && Client.RemoteDesktopSeen === true
  );
}

/** Gone, or here without having said yet what it offers. */
const IsComingBack = (Block: RemoteDesktopBlockReason): boolean =>
  Block === 'offline' || Block === 'key-changed' || Block === 'client-too-old';

/**
 * The clients whose screen can be seen, could be when they went offline, or could be with
 * another key on record, as the main window orders them: by group, then by their place in
 * it. `Picked` is the screens picked on the tiles themselves, by client.
 */
export function BuildWallTiles(
  Clients: readonly WallClient[],
  Groups: GroupView[],
  Picked: ReadonlyMap<string, number>,
  FeatureEnabled: boolean,
  IsResetting: (UUID: string) => boolean = () => false
): WallTile[] {
  const Order = BuildGroupRenderOrder(Groups);
  const Place = new Map<number | null, number>(
    Order.map((Group, Index) => [Group.GroupID ?? null, Index])
  );
  const GroupIndex = (Client: WallClient) => Place.get(Client.GroupID ?? null) ?? Order.length - 1;
  const Sorted = [...Clients].sort(
    (A, B) => GroupIndex(A) - GroupIndex(B) || (A.Weight || 0) - (B.Weight || 0)
  );

  const Tiles: WallTile[] = [];
  for (const Client of Sorted) {
    const Block = GetRemoteDesktopBlockReason(Client, FeatureEnabled);
    const Key = !Block
      ? null
      : IsResetting(Client.UUID) && IsComingBack(Block)
        ? 'reset'
        : HasDifferentKey(Client, Block)
          ? 'different'
          : null;
    const Offline = Block === 'offline' && Client.RemoteDesktopSeen === true;
    if (Block && !Key && !Offline) continue;
    const Degraded = !Offline && !Key && Client.Degraded === true;
    const Options = ScreenOptions(Client.DisplayList);
    Tiles.push({
      UUID: Client.UUID,
      Name: Client.Nickname || Client.Hostname || Client.UUID,
      Group: Order[GroupIndex(Client)]?.Title || 'No Group',
      GroupID: Client.GroupID ?? null,
      GroupKey: GroupKeyOf(Order[GroupIndex(Client)]),
      IP: Client.IP ?? '',
      Screens: Options,
      Screen: PickScreen(Options, Picked.get(Client.UUID), Client.MultiviewScreen),
      LiveScreen: PickScreen(
        Options,
        Picked.get(Client.UUID),
        Client.RemoteDesktopScreen,
        Client.MultiviewScreen
      ),
      Offline,
      Degraded,
      Warnings: Degraded ? (Client.DegradedWarnings ?? []) : [],
      Key,
    });
  }
  return Tiles;
}

/** Whether there is a screen to be seen: a picture, or all of it, live. */
export const CanBeSeen = (Tile: WallTile): boolean => !Tile.Offline && !Tile.Key;

/** How long a client that went offline keeps its last picture. */
export const OFFLINE_PICTURE_MS = 30_000;

/** What is said on the tile of a degraded client: the first reason, and how many more. */
export function WarningLabel(Warnings: readonly string[]): string {
  const [First, ...More] = Warnings.map((Warning) => Warning.trim()).filter(Boolean);
  if (!First) return 'Degraded';
  return More.length ? `${First} +${More.length}` : First;
}

// --- What is asked for -----------------------------------------------------------

// Sizes are asked for in steps, or dragging the window's edge would have every
// client scale its picture afresh for each pixel.
const SIZE_STEP = 32;

/**
 * The request for the tiles that can be seen, in the order they are drawn, at
 * the size they are drawn. Null when there is nothing to ask for.
 */
export function BuildWallRequest(
  Tiles: readonly WallTile[],
  Visible: ReadonlySet<string>,
  IntervalMs: number,
  Drawn: { Width: number; Height: number; Scale: number }
): RemoteDesktopWallRequest | null {
  const Seen = Tiles.filter((Tile) => CanBeSeen(Tile) && Visible.has(Tile.UUID)).slice(
    0,
    REMOTE_DESKTOP_MAX_TILES
  );
  if (!Seen.length || Drawn.Width <= 0 || Drawn.Height <= 0) return null;
  const Pixels = (Side: number) => Math.ceil((Side * Drawn.Scale) / SIZE_STEP) * SIZE_STEP;
  return {
    Tiles: Seen.map((Tile) => ({ UUID: Tile.UUID, ScreenNumber: Tile.Screen })),
    IntervalMs,
    MaxWidth: Pixels(Drawn.Width),
    // A picture fills its tile, and what is too tall is cut off: it has to be sharp at the
    // tile's full width, so no less height is asked for than that.
    MaxHeight: Pixels(Math.max(Drawn.Width, Drawn.Height)),
  };
}

// --- What is remembered ------------------------------------------------------------

/** The most tiles side by side: the far end of the zoom slider. */
export const WALL_MAX_COLUMNS = 12;

export interface WallSettings {
  /** How many tiles are side by side. */
  Columns: number;
  /** Which clients are shown, and in what order. */
  Filter: WallFilter;
  Sort: WallSort;
}

const IsColumns = (Value: unknown): Value is number =>
  Number.isInteger(Value) && (Value as number) >= 1 && (Value as number) <= WALL_MAX_COLUMNS;

function ParseFilter(Stored: unknown): WallFilter {
  const Read = (Stored && typeof Stored === 'object' ? Stored : {}) as Record<string, unknown>;
  const Keys = (List: unknown): string[] =>
    Array.isArray(List) ? List.filter((Key): Key is string => typeof Key === 'string') : [];
  return {
    Groups: Keys(Read.Groups),
    Tags: Keys(Read.Tags),
    Clients: Keys(Read.Clients),
  };
}

/** The remembered settings, each checked: the default for any that is not one. */
export function ParseWallSettings(Stored: string | null): WallSettings {
  let Read: Partial<Record<keyof WallSettings, unknown>> = {};
  try {
    const Value: unknown = Stored ? JSON.parse(Stored) : null;
    if (Value && typeof Value === 'object') Read = Value;
  } catch {
    /* intentional: unreadable is the same as nothing remembered */
  }
  return {
    Columns: IsColumns(Read.Columns) ? Read.Columns : 4,
    Filter: ParseFilter(Read.Filter),
    Sort: WALL_SORTS.find(({ Key }) => Key === Read.Sort)?.Key ?? 'default',
  };
}
