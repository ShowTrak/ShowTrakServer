// What Multiview's popover says of a client: everything its tile in the main window has
// and its tile here has no room for. Pure, so that it can be tested without a DOM
// (remote-desktop-wall-popover.ts draws it).
import type { ClientView, TagView } from '@showtrak/protocol';
import { FormatClientVersionLabel } from '../state/client-labels';
import { GetClientCompactStatusLabel, type ClientWithKeyChange } from './client-list-layout';
import type { WallTile } from './remote-desktop-wall-model';
import { FilterDisplayableTags, ResolveEntityTags } from './tag-badges';

/** What can be read on the tile as it is now: the popover leaves it out. */
export interface WallTileShows {
  Name: boolean;
  Group: boolean;
  Warnings: boolean;
}

export interface WallDetails {
  Warnings: string[];
  Rows: { Label: string; Value: string }[];
  /** How much is in use, in percent. */
  Meters: { Label: string; Percent: number }[];
  Tags: TagView[];
}

// Said by the tile itself, by its colours or by having none.
const PLAIN_STATUS = new Set(['Online', 'Degraded']);

const KEY_HELP =
  'Its encryption key is not the one on record. If this client was reset or reinstalled, reset the key to accept its new one.';

/** 75 seconds as "00:01:15", as an offline tile in the main window counts. */
export function FormatOfflineFor(Ms: number): string {
  const Seconds = Math.max(0, Math.floor(Ms / 1000));
  return [Math.floor(Seconds / 3600), Math.floor(Seconds / 60) % 60, Seconds % 60]
    .map((Part) => String(Part).padStart(2, '0'))
    .join(':');
}

function PercentOf(Reading: { UsagePercentage?: unknown } | null | undefined): number | null {
  const Raw = Reading?.UsagePercentage;
  if (Raw === null || Raw === undefined || Raw === '') return null;
  const Percent = Number(Raw);
  return Number.isFinite(Percent) ? Math.round(Math.min(100, Math.max(0, Percent))) : null;
}

export function BuildWallDetails(
  Client: Pick<ClientView, 'UUID'> & ClientWithKeyChange,
  { Group, Key }: Pick<WallTile, 'Group' | 'Key'>,
  Tags: TagView[],
  Shows: WallTileShows,
  Now: number
): WallDetails {
  const Rows: WallDetails['Rows'] = [];
  const Add = (Label: string, Value: string) => Rows.push({ Label, Value });
  const Name = Client.Nickname || Client.Hostname || Client.UUID;

  if (!Shows.Name) Add('Name', Name);
  const Status = GetClientCompactStatusLabel(Client);
  if (!Client.Online) {
    const For = Client.LastSeen ? ` ${FormatOfflineFor(Now - Client.LastSeen)}` : '';
    Add('Status', `${Status}${For}`);
  } else if (!PLAIN_STATUS.has(Status)) Add('Status', Status);
  if (!Shows.Group) Add('Group', Group);
  if (Client.Hostname && Client.Hostname !== Name) Add('Hostname', Client.Hostname);
  Add('IP Address', Client.IP || 'Unknown');
  Add('Version', FormatClientVersionLabel(Client));

  const Meters: WallDetails['Meters'] = [];
  for (const [Label, Reading] of [
    ['CPU', Client.Vitals?.CPU],
    ['RAM', Client.Vitals?.Ram],
  ] as const) {
    const Percent = Client.Online ? PercentOf(Reading) : null;
    if (Percent !== null) Meters.push({ Label, Percent });
  }

  const Faults = Client.Online && Client.Degraded ? (Client.DegradedWarnings ?? []) : [];
  return {
    Warnings: [...(Key === 'different' ? [KEY_HELP] : []), ...(Shows.Warnings ? [] : Faults)],
    Rows,
    Meters,
    Tags: FilterDisplayableTags(
      ResolveEntityTags(Tags, { ScopedID: Client.UUID, GroupID: Client.GroupID ?? null })
    ),
  };
}
