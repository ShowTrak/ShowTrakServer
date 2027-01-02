// Which of the clients with a tile Multiview shows, and in what order. Pure, so that it
// can be tested without a DOM (../remote-desktop-wall-filter.ts draws the choices).
import type { GroupView, TagView } from '@showtrak/protocol';
import { BuildGroupRenderOrder } from './client-list-layout';
import type { WallTile } from './remote-desktop-wall-model';
import { ResolveEntityTags, TagBadgeLabel } from './tag-badges';

/**
 * What is picked: a client is shown when any of it covers that client, and all are when
 * nothing is. Groups and tags go by their slugs: they are numbered from 1 in every show
 * file, so that a number kept from one show is some other group in the next.
 */
export interface WallFilter {
  Groups: string[];
  Tags: string[];
  Clients: string[];
}

export type WallFilterKind = keyof WallFilter;

export const NO_WALL_FILTER: WallFilter = { Groups: [], Tags: [], Clients: [] };

/** What there is in the show that is open. */
export interface WallShow {
  Groups: GroupView[];
  Tags: TagView[];
  /** All of its clients, with a tile or without. */
  Clients: { has(UUID: string): boolean };
}

/** The clients that are in no group are picked as one. */
const NO_GROUP_KEY = '';

export const GroupKeyOf = (Group: Pick<GroupView, 'GroupID' | 'Slug'> | undefined): string =>
  Group?.GroupID == null ? NO_GROUP_KEY : Group.Slug || `#${Group.GroupID}`;

const TagKeyOf = (Tag: TagView): string => Tag.Slug || `#${Tag.TagID}`;

const TagKeysOf = (Tile: WallTile, Tags: TagView[]): string[] =>
  ResolveEntityTags(Tags, { ScopedID: Tile.UUID, GroupID: Tile.GroupID }).map(TagKeyOf);

/** The picks that mean something in this show: the rest are kept for the one they are from. */
function PicksHere(Filter: WallFilter, Show: WallShow): WallFilter {
  const Groups = new Set([NO_GROUP_KEY, ...Show.Groups.map(GroupKeyOf)]);
  const Tags = new Set(Show.Tags.map(TagKeyOf));
  return {
    Groups: Filter.Groups.filter((Key) => Groups.has(Key)),
    Tags: Filter.Tags.filter((Key) => Tags.has(Key)),
    Clients: Filter.Clients.filter((UUID) => Show.Clients.has(UUID)),
  };
}

const CountPicks = ({ Groups, Tags, Clients }: WallFilter): number =>
  Groups.length + Tags.length + Clients.length;

export function FilterWallTiles(
  Tiles: readonly WallTile[],
  Filter: WallFilter,
  Show: WallShow
): WallTile[] {
  const Picks = PicksHere(Filter, Show);
  if (!CountPicks(Picks)) return [...Tiles];
  return Tiles.filter(
    (Tile) =>
      Picks.Clients.includes(Tile.UUID) ||
      Picks.Groups.includes(Tile.GroupKey) ||
      (Picks.Tags.length > 0 && TagKeysOf(Tile, Show.Tags).some((Key) => Picks.Tags.includes(Key)))
  );
}

/** The filter with one thing picked, or no longer. */
export function TogglePick(
  Filter: WallFilter,
  Kind: WallFilterKind,
  Key: string,
  On: boolean
): WallFilter {
  const Others = Filter[Kind].filter((Entry) => Entry !== Key);
  return { ...Filter, [Kind]: On ? [...Others, Key] : Others };
}

// --- What there is to pick ---------------------------------------------------------

export interface WallChoice {
  Key: string;
  Label: string;
  /** How many clients it stands for, or the group or tag that a client is shown by. */
  Detail: string;
  On: boolean;
  /** A picked group or tag has it: that is what to take away. */
  Fixed: boolean;
  Tag?: TagView;
}

export interface WallChoices {
  Groups: WallChoice[];
  Tags: WallChoice[];
  Clients: WallChoice[];
  /** How much of this show is picked. */
  Picked: number;
}

/** Everything that can be picked: a group or tag without a single tile only while it is. */
export function BuildWallChoices(
  Tiles: readonly WallTile[],
  Filter: WallFilter,
  Show: WallShow
): WallChoices {
  const Picks = PicksHere(Filter, Show);
  const Counts = new Map<string, number>();
  const Count = (Name: string) => Counts.set(Name, (Counts.get(Name) ?? 0) + 1);
  const TagKeys = new Map(Tiles.map((Tile) => [Tile.UUID, TagKeysOf(Tile, Show.Tags)]));
  for (const Tile of Tiles) {
    Count(`group ${Tile.GroupKey}`);
    for (const Key of TagKeys.get(Tile.UUID) ?? []) Count(`tag ${Key}`);
  }
  const Choice = (Kind: string, Key: string, Label: string, Picked: string[]): WallChoice => ({
    Key,
    Label,
    Detail: String(Counts.get(`${Kind} ${Key}`) ?? 0),
    On: Picked.includes(Key),
    Fixed: false,
  });
  const IsOffered = ({ Detail, On }: WallChoice) => Detail !== '0' || On;

  const Groups = BuildGroupRenderOrder(Show.Groups)
    .map((Group) =>
      Choice('group', GroupKeyOf(Group), Group.Title || `Group ${Group.GroupID}`, Picks.Groups)
    )
    .filter(IsOffered);
  const Tags = Show.Tags.map((Tag) => ({
    ...Choice('tag', TagKeyOf(Tag), TagBadgeLabel(Tag), Picks.Tags),
    Tag,
  })).filter(IsOffered);
  const Clients = Tiles.map((Tile): WallChoice => {
    const By =
      Groups.find((Group) => Group.On && Group.Key === Tile.GroupKey) ??
      Tags.find((Tag) => Tag.On && TagKeys.get(Tile.UUID)?.includes(Tag.Key));
    return {
      Key: Tile.UUID,
      Label: Tile.Name,
      Detail: By?.Label ?? '',
      On: !!By || Picks.Clients.includes(Tile.UUID),
      Fixed: !!By,
    };
  });
  return { Groups, Tags, Clients, Picked: CountPicks(Picks) };
}

// --- In what order -----------------------------------------------------------------

export const WALL_SORTS = [
  { Key: 'default', Label: 'Main Window Order' },
  { Key: 'name', Label: 'Name' },
  { Key: 'group', Label: 'Group Name' },
  { Key: 'problems', Label: 'Problems First' },
  { Key: 'ip', Label: 'IP Address' },
] as const;

export type WallSort = (typeof WALL_SORTS)[number]['Key'];

// "Stage 2" before "Stage 10", and .9 before .10.
const Words = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const Trouble = (Tile: WallTile): number => (Tile.Offline || Tile.Key ? 0 : Tile.Degraded ? 1 : 2);

const COMPARE: Record<Exclude<WallSort, 'default'>, (A: WallTile, B: WallTile) => number> = {
  name: (A, B) => Words.compare(A.Name, B.Name),
  // Those in no group last, as everywhere.
  group: (A, B) =>
    Number(A.GroupKey === NO_GROUP_KEY) - Number(B.GroupKey === NO_GROUP_KEY) ||
    Words.compare(A.Group, B.Group) ||
    Words.compare(A.Name, B.Name),
  problems: (A, B) => Trouble(A) - Trouble(B),
  ip: (A, B) => Number(!A.IP) - Number(!B.IP) || Words.compare(A.IP, B.IP),
};

/** Those that are equal stay in the order of the main window, which they come in. */
export function SortWallTiles(Tiles: readonly WallTile[], Sort: WallSort): WallTile[] {
  return Sort === 'default' ? [...Tiles] : [...Tiles].sort(COMPARE[Sort]);
}
