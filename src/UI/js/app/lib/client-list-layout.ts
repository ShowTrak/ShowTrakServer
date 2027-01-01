// Pure layout and status decisions for the client list.
//
// Extracted from client-list.ts so the rules that decide what the operator
// sees can be tested without a DOM. Everything here takes plain data and
// returns plain data: no jQuery, no `document`, no module state. The rendering
// functions in client-list.ts keep the HTML; these keep the decisions.
//
// The point is not coverage for its own sake. These are the rules that decide
// what colour a tile is mid-show, which clients a group-title click selects,
// and what order tiles appear in after a drag, and every one of them fails
// silently when it is wrong.

import type {
  ClientView,
  DummyClientView,
  FreeKioskTerminalView,
  GroupView,
  MonitoringTargetView,
} from '@showtrak/protocol';
import { SCRIPT_COLOURS } from './script-colours';
import { DescribeElevationBlock, GetElevationBlockReason } from '../../../../common/elevation';
import {
  IsKeyChangeUnaccepted,
  type ClientKeyChangeView,
  type ClientNewKeyView,
} from '../../../../common/key-change';
import {
  ExpectedOfflineWord,
  IsExpectedOffline,
  type ExpectedOfflineSubject,
} from '../../../../common/power-action';

/** A single tile in a group's merged order, across every client-like type. */
export type MergedTileEntry =
  | { kind: 'client'; weight: number; data: ClientView }
  | { kind: 'monitor'; weight: number; data: MonitoringTargetView }
  | { kind: 'dummy'; weight: number; data: DummyClientView }
  | { kind: 'freekiosk'; weight: number; data: FreeKioskTerminalView };

/** The subset of a settings row this module reads. */
interface SettingRow {
  Key?: string | null;
  Value?: unknown;
}

// --- Status -----------------------------------------------------------------

/**
 * The status word shown in the client-info modal.
 *
 * Identifying wins over everything: the operator has physically asked "which
 * machine is this?" and is looking at the screen for the answer.
 */
export function GetClientStatusDisplayText(Client: Partial<ClientView> | null | undefined): string {
  if (Client && Client.Identifying) return 'Identifying';
  if (Client && Client.Online) {
    if (Client.Outdated) return 'Outdated';
    if (Client.Degraded) return 'Degraded';
    return Client.Initialising ? 'Starting Up' : 'Online';
  }
  // The machine is there and trying to connect, which "Offline" would hide.
  if (Client && Client.EncryptionBlock) return BlockedStatusWord(Client.EncryptionBlock);
  return GetClientOfflineWord(Client);
}

/** "Offline", or what a script is doing to a client that is offline because of it. */
export function GetClientOfflineWord(Client: Partial<ClientView> | null | undefined): string {
  return ExpectedOfflineWord(Client as ExpectedOfflineSubject | null | undefined) ?? 'Offline';
}

// The machine is there and trying, which "Offline" would hide. Refused is the
// server turning the client away; Refusing is the client turning the server
// away (it trusts another server's certificate).
function BlockedStatusWord(Block: string): string {
  return Block === 'certificate' ? 'Refusing' : 'Refused';
}

/**
 * How the client is connected, for the view modal's Connection field: whether
 * the link is encrypted, or why the server is refusing it.
 */
export function GetClientConnectionDisplayText(
  Client: Partial<ClientView> | null | undefined
): string {
  if (!Client) return 'Not connected';
  if (Client.EncryptionBlock === 'key') return 'Refused - its encryption key does not match';
  if (Client.EncryptionBlock === 'required') {
    return 'Refused - encryption is required and this client is not using it';
  }
  if (Client.EncryptionBlock === 'certificate') {
    return "Refusing this server - it trusts a different server's certificate";
  }
  if (!Client.Online) return 'Not connected';
  if (Client.Encrypted === true) return 'Encrypted';
  if (Client.Encrypted === false) return 'Not encrypted';
  return 'Connected';
}

/**
 * What to tell the operator while two machines are connected as this one
 * client (see ClientView.DuplicateIdentity), or null when that is not so.
 */
export function GetClientDuplicateIdentityText(
  Client: Partial<ClientView> | null | undefined
): string | null {
  const Duplicate = Client ? Client.DuplicateIdentity : null;
  if (!Duplicate) return null;
  const Addresses = (Array.isArray(Duplicate.Addresses) ? Duplicate.Addresses : [])
    .map((Address) => String(Address || '').trim())
    .filter(Boolean);
  const From =
    Addresses.length > 1
      ? ` (${Addresses.slice(0, -1).join(', ')} and ${Addresses[Addresses.length - 1]})`
      : Addresses.length === 1
        ? ` (both from ${Addresses[0]})`
        : '';
  return (
    `Two machines are connected as this client${From}. One is a copy of the other, ` +
    'and everything sent to this client reaches both. Take the copy off the network until it has ' +
    'an identity of its own: ShowTrak Client 3.31.0 or newer gives a copied machine one.'
  );
}

/**
 * A client as this server shows it: the shared ClientView, and what the server
 * says beside it about a connection with a different encryption key from the
 * one on record (see common/key-change).
 */
export type ClientWithKeyChange = Partial<ClientView> & {
  EncryptionKeyChange?: ClientKeyChangeView | null;
  NewEncryptionKey?: ClientNewKeyView | null;
};

/** What to tell the operator about a client's new key, or null when it has none to look at. */
export function GetClientNewKeyText(Client: ClientWithKeyChange | null | undefined): string | null {
  const Key = Client ? Client.NewEncryptionKey : null;
  if (!Key) return null;
  return (
    `This client had no encryption key on record, and connected with a new one from ${Key.Address} ` +
    `on ${new Date(Key.At).toLocaleString()}. The key was accepted and everything works as before. ` +
    'If that is not the machine you expect at this address, find it and take it off the network.'
  );
}

/**
 * What to tell the operator while a connection is here as this client with a
 * different encryption key from the one on record, or null when that is not
 * so. `OnServer`: this is the server's own window, the one place where the new
 * key can be accepted.
 */
export function GetClientKeyChangeText(
  Client: ClientWithKeyChange | null | undefined,
  OnServer: boolean
): string | null {
  const Change = Client ? Client.EncryptionKeyChange : null;
  if (!Change) return null;
  const Addresses = (Array.isArray(Change.Addresses) ? Change.Addresses : [])
    .map((Address) => String(Address || '').trim())
    .filter(Boolean);
  const From = Addresses.length > 0 ? ` (from ${Addresses.join(', ')})` : '';
  if (!Change.Alone) {
    return (
      `A second connection is here as this client, with a different encryption key from the one on record${From}. ` +
      'It gets no Live Terminal and no administrator scripts. The connection whose key matches keeps both. ' +
      "If it stays, two machines are using this client's ID: find the one that does not belong and take it off the network."
    );
  }
  return (
    `This client connected with a different encryption key from the one on record${From}. ` +
    'Live Terminal and administrator scripts are off for it until the key is accepted. ' +
    'If the client was reset or reinstalled, ' +
    (OnServer
      ? 'press Reset Encryption Key to accept its new key.'
      : 'its new key can be accepted in the desktop app, with Reset Encryption Key on this tab.')
  );
}

/**
 * Whether the new key of a client can be accepted here (Reset Encryption Key):
 * only while the connection that presented it is all there is of the client.
 * With a connection whose key matches also here, forgetting the key on record
 * would let whichever of the two came back first become the client.
 */
export function CanAcceptClientKeyChange(Client: ClientWithKeyChange | null | undefined): boolean {
  return IsKeyChangeUnaccepted(Client);
}

/**
 * Whether a script can be run as administrator on the client, for the view
 * modal: a few words for the field, and the whole sentence for its tooltip.
 */
export function GetClientElevationDisplay(Client: ClientWithKeyChange | null | undefined): {
  Text: string;
  Title: string;
} {
  const Reason = GetElevationBlockReason(Client);
  if (Reason === null) {
    const Native = !!Client && !!Client.Elevation && Client.Elevation.Mode === 'native';
    return Native
      ? {
          Text: 'Available - the client runs as administrator',
          Title: 'ShowTrak Client itself runs as administrator on this machine.',
        }
      : {
          Text: 'Available - administrator helper installed',
          Title: 'The administrator helper is installed on this client.',
        };
  }
  const Words: Record<typeof Reason, string> = {
    offline: 'Unknown while offline',
    'client-too-old': 'Needs ShowTrak Client 3.32.0 or newer',
    'not-installed': 'Not available - administrator helper not installed',
    unencrypted: 'Not available - connection not encrypted',
    unsupported: 'Not available on this client',
    'start-failed': 'Not available - administrator helper did not start',
    'key-changed': 'Not available - different encryption key',
  };
  return { Text: Words[Reason], Title: DescribeElevationBlock(Reason) };
}

/**
 * The status word shown on the tile itself.
 *
 * Differs from the above only by knowing about unassigned slots, and the
 * ordering matters: Unassigned is checked AFTER Online, so a slot that somehow
 * has a device reporting in shows its real state rather than a stale
 * reservation label.
 */
export function GetClientCompactStatusLabel(
  Client: Partial<ClientView> | null | undefined
): string {
  if (Client && Client.Identifying) return 'Identifying';
  if (Client && Client.Online) {
    if (Client.Outdated) return 'Outdated';
    if (Client.Degraded) return 'Degraded';
    // A machine that connected seconds ago with its show software still
    // launching is neither healthy nor faulty yet, and saying "Online" would
    // claim the first of those. See CLIENT_STARTUP_GRACE_MS.
    return Client.Initialising ? 'Starting Up' : 'Online';
  }
  if (Client && Client.Unassigned) return 'Unassigned';
  if (Client && Client.EncryptionBlock) return BlockedStatusWord(Client.EncryptionBlock);
  return GetClientOfflineWord(Client);
}

/**
 * The CSS state class for a client tile.
 *
 * A reserved (unassigned) slot takes the same offline colour as any other
 * client without a device on it: an empty slot is something still to be filled,
 * and greying it out let it fade into the layout. A client still inside its
 * start-up window does grey out: it has a guard outstanding, so green would be
 * a claim we cannot yet make, and amber would be a fault we have not
 * established. So does one that a script is restarting or has shut down: it is
 * offline because somebody asked for that.
 */
export function GetClientTileStateClass(Client: Partial<ClientView> | null | undefined): string {
  if (!Client) return '';
  if (Client.Degraded) return 'DEGRADED';
  if (Client.Initialising) return 'IDLE';
  if (Client.Online) return 'ONLINE';
  return IsExpectedOffline(Client as ExpectedOfflineSubject) ? 'IDLE' : '';
}

/**
 * The warning line shown on a degraded tile.
 *
 * Only the first warning fits; the rest are in the client-info modal. The
 * fallback exists because a client can be marked degraded by a rule that did
 * not populate a message, and an empty warning band is worse than a generic one.
 */
export function GetTileWarningText(
  Client: Partial<ClientView> | null | undefined,
  Fallback = 'Missing USB Device'
): string {
  const Warnings = Client && Client.DegradedWarnings;
  if (Array.isArray(Warnings) && Warnings.length && Warnings[0] != null) {
    const First = String(Warnings[0]).trim();
    if (First) return First;
  }
  return Fallback;
}

// --- Group layout -----------------------------------------------------------

export const DEFAULT_GROUP_COLUMN_COUNT = 2;
export const MIN_GROUP_COLUMN_COUNT = 2;
export const MAX_GROUP_COLUMN_COUNT = 6;

/**
 * Read the configured group column count, clamped to a layout that works.
 *
 * Fails to the default on anything unparseable: the value comes from a settings
 * row, and a bad one must not be able to produce a zero-column or
 * thousand-column grid.
 */
export function ParseGroupColumnCount(
  Settings: SettingRow[] | null | undefined,
  Key = 'UI_GROUP_COLUMN_COUNT'
): number {
  if (!Array.isArray(Settings)) return DEFAULT_GROUP_COLUMN_COUNT;
  const Row = Settings.find((S) => S && S.Key === Key);
  if (!Row) return DEFAULT_GROUP_COLUMN_COUNT;

  const Count = parseInt(String(Row.Value), 10);
  if (!Number.isFinite(Count)) return DEFAULT_GROUP_COLUMN_COUNT;
  return Math.min(MAX_GROUP_COLUMN_COUNT, Math.max(MIN_GROUP_COLUMN_COUNT, Count));
}

export const GROUP_COLOUR_SATURATION_KEY = 'UI_GROUP_COLOUR_SATURATION';
const DEFAULT_GROUP_COLOUR_SATURATION = 100;
const MAX_GROUP_COLOUR_SATURATION = 100;

/**
 * How strongly group colours tint their groups, as a multiplier of the standard
 * tint (1 = 100%, the look every group had before the preference existed).
 * Clamped to the slider's 0-100% so a bad settings row cannot paint a group
 * louder than the standard tint; anything unparseable falls back to the standard tint.
 */
export function ParseGroupColourScale(Settings: SettingRow[] | null | undefined): number {
  const Row = Array.isArray(Settings)
    ? Settings.find((S) => S && S.Key === GROUP_COLOUR_SATURATION_KEY)
    : null;
  const Raw = Row ? Row.Value : null;
  // Number(null) and Number('') are 0, which would read as "colours off".
  const Percent = Raw === null || Raw === undefined || Raw === '' ? NaN : Number(Raw);
  if (!Number.isFinite(Percent)) return DEFAULT_GROUP_COLOUR_SATURATION / 100;
  return Math.min(MAX_GROUP_COLOUR_SATURATION, Math.max(0, Percent)) / 100;
}

/** Shorten a group title for the vertical group tab. */
export function TruncateGroupLabel(value: string, maxLen = 16): string {
  const text = value == null ? '' : String(value).trim();
  if (!text) return '';
  if (text.length <= maxLen) return text;
  return `${text.substring(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
}

/**
 * The render order for groups, with the synthetic "No Group" bucket appended
 * and pinned to the bottom.
 *
 * Pinning is by the null GroupID rather than by the weight, so a real group
 * given a very high weight can never sort below the ungrouped bucket and hide
 * itself under it.
 */
export function BuildGroupRenderOrder(
  Groups: GroupView[] | null | undefined,
  Title = 'No Group'
): GroupView[] {
  const Ordered = (Array.isArray(Groups) ? Groups.slice() : []).concat([
    {
      GroupID: null as unknown as number,
      Title,
      Weight: 100000,
      isFullWidth: true,
    } as GroupView,
  ]);

  return Ordered.sort((a, b) => {
    const ADefault = a && a.GroupID == null;
    const BDefault = b && b.GroupID == null;
    if (ADefault !== BDefault) return ADefault ? 1 : -1;
    return (a.Weight || 0) - (b.Weight || 0);
  });
}

/**
 * How many grid columns a group spans. Full-width groups take every column;
 * the rest take their ColumnSpan, clamped to the columns actually configured so
 * lowering the column count shrinks a wide group instead of overflowing the
 * grid. The stored span is left alone, so raising the count restores it.
 */
export function GetGroupSpan(
  Group: Partial<GroupView> | null | undefined,
  ColumnCount: number
): number {
  if (!Group || Group.isFullWidth !== false) return ColumnCount;
  const Span = Math.trunc(Number(Group.ColumnSpan));
  if (!Number.isFinite(Span) || Span < 1) return 1;
  return Math.min(Span, ColumnCount);
}

/** The group editor's Width select value: 'full', or the stored column span. */
export function GetGroupWidthValue(Group: Partial<GroupView> | null | undefined): string {
  if (!Group || Group.isFullWidth !== false) return 'full';
  const Span = Math.trunc(Number(Group.ColumnSpan));
  return String(Number.isFinite(Span) && Span >= 1 ? Span : 1);
}

/**
 * Options for the group editor's Width select: Full Width, then one entry per
 * configured column. A stored span wider than the current column count (the
 * count was lowered after it was set) stays listed so the select can show it,
 * labelled with the width it is actually drawn at.
 */
export function BuildGroupWidthOptions(
  Group: Partial<GroupView> | null | undefined,
  ColumnCount: number
): { Value: string; Label: string }[] {
  const Options = [{ Value: 'full', Label: 'Full Width' }];
  for (let Span = 1; Span <= ColumnCount; Span++) {
    Options.push({ Value: String(Span), Label: `${Span} Column${Span === 1 ? '' : 's'}` });
  }
  const Current = GetGroupWidthValue(Group);
  if (Current !== 'full' && Number(Current) > ColumnCount) {
    Options.push({
      Value: Current,
      Label: `${Current} Columns (shown as ${ColumnCount})`,
    });
  }
  return Options;
}

/**
 * The palette hex a group's box is tinted with, or null for no tint. Unlike
 * ScriptColourHex there is no grey fallback: a missing or out-of-range index
 * means the operator never chose a tint, so the box stays plain.
 */
export function GetGroupTintHex(Group: Partial<GroupView> | null | undefined): string | null {
  const Index = Group ? Group.Colour : null;
  if (typeof Index !== 'number' || !Number.isInteger(Index)) return null;
  const Entry = SCRIPT_COLOURS[Index];
  return Entry ? Entry.hex : null;
}

// --- Group membership -------------------------------------------------------

export interface GroupMembers {
  Clients: ClientView[];
  Monitors: MonitoringTargetView[];
  Dummies: DummyClientView[];
  Kiosks: FreeKioskTerminalView[];
}

/**
 * Everything that belongs to one group.
 *
 * Monitors and dummies normalise a falsy GroupID to null before comparing,
 * because a 0 from the database would otherwise never match the ungrouped
 * bucket and the entity would vanish from the layout entirely.
 */
export function SelectGroupMembers(
  GroupID: number | null,
  Clients: ClientView[] | null | undefined,
  Monitors: MonitoringTargetView[] | null | undefined,
  Dummies: DummyClientView[] | null | undefined,
  Kiosks?: FreeKioskTerminalView[] | null
): GroupMembers {
  return {
    Clients: (Array.isArray(Clients) ? Clients : [])
      .filter((C) => C && C.GroupID === GroupID)
      .sort((a, b) => (a.Weight || 0) - (b.Weight || 0)),
    Monitors: (Array.isArray(Monitors) ? Monitors : []).filter(
      (M) => M && (M.GroupID || null) === GroupID
    ),
    Dummies: (Array.isArray(Dummies) ? Dummies : []).filter(
      (D) => D && (D.GroupID || null) === GroupID
    ),
    Kiosks: (Array.isArray(Kiosks) ? Kiosks : []).filter(
      (K) => K && (K.GroupID || null) === GroupID
    ),
  };
}

/**
 * The scoped ids a group-title click should select.
 *
 * These must mirror the tile `data-uuid` values exactly, including the
 * `monitor:` / `dummy:` prefixes from the shared slug-namespace convention;
 * otherwise "select the whole group" quietly selects only the ShowTrak clients
 * and an action the operator believed was group-wide skips everything else.
 */
export function BuildGroupSelectableIDs(Members: GroupMembers): string[] {
  return [
    ...Members.Clients.map((C) => C.UUID),
    ...Members.Monitors.map((M) => `monitor:${M.TargetID}`),
    ...Members.Dummies.map((D) => `dummy:${D.UUID}`),
    ...(Members.Kiosks || []).map((K) => `kiosk:${K.UUID}`),
  ];
}

/**
 * Merge a group's three entity types into one weight-ordered tile list, so a
 * unified order set by drag/drop survives across the types.
 */
export function BuildMergedTiles(Members: GroupMembers): MergedTileEntry[] {
  return ([] as MergedTileEntry[])
    .concat(
      Members.Clients.map((c) => ({ kind: 'client' as const, weight: c.Weight || 0, data: c })),
      Members.Monitors.map((m) => ({ kind: 'monitor' as const, weight: m.Weight || 0, data: m })),
      Members.Dummies.map((d) => ({ kind: 'dummy' as const, weight: d.Weight || 0, data: d })),
      (Members.Kiosks || []).map((k) => ({
        kind: 'freekiosk' as const,
        weight: k.Weight || 0,
        data: k,
      }))
    )
    .sort((a, b) => a.weight - b.weight);
}

/**
 * Whether a group should be rendered at all.
 *
 * Only the synthetic ungrouped bucket is hidden when empty; a real group the
 * operator created stays visible so they can drag clients into it.
 */
export function ShouldRenderGroup(GroupID: number | null, Members: GroupMembers): boolean {
  if (GroupID != null) return true;
  return (
    Members.Clients.length > 0 ||
    Members.Monitors.length > 0 ||
    Members.Dummies.length > 0 ||
    (Members.Kiosks || []).length > 0
  );
}

/**
 * Whether to show the first-run welcome panel: no real groups and nothing of
 * any kind to display. (One group means only the synthetic bucket exists.)
 */
export function ShouldShowWelcomePanel(
  GroupCount: number,
  Clients: unknown[] | null | undefined,
  Monitors: unknown[] | null | undefined,
  Dummies: unknown[] | null | undefined,
  Kiosks?: unknown[] | null
): boolean {
  return (
    GroupCount === 1 &&
    (Clients || []).length === 0 &&
    (Monitors || []).length === 0 &&
    (Dummies || []).length === 0 &&
    (Kiosks || []).length === 0
  );
}

// A vitals bar's fill as a horizontal scale (see the CPU/RAM bar CSS): scaling
// is composited, where animating width re-laid-out the tile every frame. An
// unreadable reading leaves the bar where it was.
export function VitalsBarScale(
  Reading: { UsagePercentage?: unknown } | null | undefined
): string | null {
  const Raw = Reading ? Reading.UsagePercentage : null;
  if (Raw == null || Raw === '') return null;
  const Pct = Number(Raw);
  if (!Number.isFinite(Pct)) return null;
  return `scaleX(${Math.min(100, Math.max(0, Pct)) / 100})`;
}

// Above this many client tiles the CPU/RAM bars stop animating between values.
// Each bar animating its transform is its own compositor layer, and with a bar
// moving somewhere on every frame Chromium re-layerises the whole page every
// frame: measured at 300 tiles, the renderer's main thread was 77% busy in
// PaintArtifactCompositor::Update with the transitions and 1.8% without them.
// At a couple of dozen tiles the cost is small (~2.7% vs 0.5%), so smaller rigs
// keep the smooth bars.
export const ANIMATED_BAR_TILE_LIMIT = 40;

/** Whether the bars should animate for a list of this many client tiles. */
export function ShouldAnimateBars(ClientCount: number): boolean {
  return ClientCount <= ANIMATED_BAR_TILE_LIMIT;
}
