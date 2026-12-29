// Remote Desktop's wall of client screens: which clients have a tile and in what
// order, which are listed apart and why, what the server is asked for, and what
// is remembered. Pure, so the rules can be tested without a DOM
// (remote-desktop-wall.ts draws it).
import type { ClientView, GroupView, RemoteDesktopWallRequest } from '@showtrak/protocol';
import {
  DescribeRemoteDesktopBlock,
  GetRemoteDesktopBlockReason,
  REMOTE_DESKTOP_MAX_TILES,
} from '../../../../common/remote-desktop';
import { BuildGroupRenderOrder } from './client-list-layout';
import { PickScreen, ScreenOptions, type ScreenOption } from './remote-desktop-model';

export interface WallTile {
  UUID: string;
  Name: string;
  Group: string;
  Screens: ScreenOption[];
  /** The screen shown. Null when the client has reported none: the server picks. */
  Screen: number | null;
}

export interface WallAbsentee {
  UUID: string;
  Name: string;
  Group: string;
  Reason: string;
}

export interface WallModel {
  Tiles: WallTile[];
  Unavailable: WallAbsentee[];
}

type WallClient = Pick<ClientView, 'UUID'> & Partial<ClientView>;

/** The clients as the main window orders them: by group, then by their place in it. */
export function BuildWallModel(
  Clients: readonly WallClient[],
  Groups: GroupView[],
  Screens: Readonly<Record<string, number>>,
  FeatureEnabled: boolean
): WallModel {
  const Order = BuildGroupRenderOrder(Groups);
  const Place = new Map<number | null, number>(
    Order.map((Group, Index) => [Group.GroupID ?? null, Index])
  );
  const GroupIndex = (Client: WallClient) => Place.get(Client.GroupID ?? null) ?? Order.length - 1;
  const Sorted = Clients.filter(
    // Something that uses the SDK is a program, not a computer with a screen.
    (Client) => !Client.Integrated && Client.OperatingSystem !== 'Integrated'
  ).sort((A, B) => GroupIndex(A) - GroupIndex(B) || (A.Weight || 0) - (B.Weight || 0));

  const Model: WallModel = { Tiles: [], Unavailable: [] };
  for (const Client of Sorted) {
    const Name = Client.Nickname || Client.Hostname || Client.UUID;
    const Group = Order[GroupIndex(Client)]?.Title || 'No Group';
    const Block = GetRemoteDesktopBlockReason(Client, FeatureEnabled);
    if (Block) {
      Model.Unavailable.push({
        UUID: Client.UUID,
        Name,
        Group,
        Reason: DescribeRemoteDesktopBlock(Block),
      });
      continue;
    }
    const Options = ScreenOptions(Client.DisplayList);
    Model.Tiles.push({
      UUID: Client.UUID,
      Name,
      Group,
      Screens: Options,
      Screen: PickScreen(Options, Screens[Client.UUID]),
    });
  }
  return Model;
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
  IntervalSeconds: number,
  Drawn: { Width: number; Height: number; Scale: number }
): RemoteDesktopWallRequest | null {
  const Seen = Tiles.filter((Tile) => Visible.has(Tile.UUID)).slice(0, REMOTE_DESKTOP_MAX_TILES);
  if (!Seen.length || Drawn.Width <= 0 || Drawn.Height <= 0) return null;
  const Pixels = (Side: number) => Math.ceil((Side * Drawn.Scale) / SIZE_STEP) * SIZE_STEP;
  return {
    Tiles: Seen.map((Tile) => ({ UUID: Tile.UUID, ScreenNumber: Tile.Screen })),
    IntervalSeconds,
    MaxWidth: Pixels(Drawn.Width),
    MaxHeight: Pixels(Drawn.Height),
  };
}

// --- What is remembered ------------------------------------------------------------

export const WALL_INTERVALS: readonly number[] = [1, 2, 5, 10, 30];
export type WallTileSize = 'small' | 'medium' | 'large';
export const WALL_TILE_SIZES: readonly WallTileSize[] = ['small', 'medium', 'large'];

export interface WallSettings {
  IntervalSeconds: number;
  Size: WallTileSize;
  /** Whether the list of clients that cannot show their screen is open. */
  ShowUnavailable: boolean;
  /** Screens picked by hand, by client. */
  Screens: Record<string, number>;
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
  const Screens: Record<string, number> = {};
  if (Read.Screens && typeof Read.Screens === 'object') {
    for (const [UUID, Screen] of Object.entries(Read.Screens)) {
      if (Number.isInteger(Screen) && Screen > 0) Screens[UUID] = Screen as number;
    }
  }
  return {
    IntervalSeconds: WALL_INTERVALS.find((Seconds) => Seconds === Read.IntervalSeconds) ?? 2,
    Size: WALL_TILE_SIZES.find((Size) => Size === Read.Size) ?? 'medium',
    ShowUnavailable: Read.ShowUnavailable === true,
    Screens,
  };
}

/** "Every second", "Every 5 seconds" */
export function IntervalLabel(Seconds: number): string {
  return Seconds === 1 ? 'Every second' : `Every ${Seconds} seconds`;
}
