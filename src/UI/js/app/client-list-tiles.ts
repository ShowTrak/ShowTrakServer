// A client's tile: the markup the full list render places, and the in-place
// patch each live change of the client applies to it. Split out of
// client-list.ts, which re-exports both.
import type { ClientView } from '@showtrak/protocol';
import { AppMode, FormatClientHostnameVersionLabel, Selected, Tags } from './state';
import { UpdateOfflineIndicators } from './offline-indicators';
import { OfflineBadgeContent, UnassignedBadgeContent } from './lib/status-badges';
import { ResolveEntityTags } from './lib/tag-badges';
import { RenderTagBadgeRow } from './lib/tag-badge-view';
import {
  GetClientCompactStatusLabel,
  GetClientNewKeyText,
  GetClientOfflineWord,
  GetClientTileStateClass,
  GetTileWarningText,
  VitalsBarScale,
} from './lib/client-list-layout';
import { IsExpectedOffline } from '../../../common/power-action';
import { Safe } from './utils';
import { RenderListRowCells, RenderClientItemParts, UpdateClientItemRows } from './list-view';

// Build the HTML for a single client tile. Mirrors the monitor/dummy tile
// builders (RenderMonitoringTargetTile / RenderDummyClientTile); the live
// in-place counterpart is UpdateClientTile below.
export function RenderClientTile(Client: ClientView): string {
  const { Nickname, Hostname, IP, UUID, Online, LastSeen, Degraded, Unassigned } = Client;
  const HostnameVersionLabel = FormatClientHostnameVersionLabel(Client);
  const CompactStatusLabel = GetClientCompactStatusLabel(Client);
  const WarningText = GetTileWarningText(Client);
  const TileStateClass = GetClientTileStateClass(Client);
  const IdentifyingClass = Client && Client.Identifying ? 'IDENTIFYING' : '';
  const NewKeyClass = GetClientNewKeyText(Client) ? 'NEW_KEY' : '';
  // Tag badges take the type line's place when the client carries any: both
  // elements are emitted and exactly one is display:none, so the tile keeps its
  // fixed height either way. See lib/tag-badge-view.
  const TagBadges = RenderTagBadgeRow(
    ResolveEntityTags(Tags, { ScopedID: String(UUID), GroupID: Client.GroupID ?? null })
  );
  // List view only: the chevron and one row per monitored item (list-view.ts).
  const ItemParts = RenderClientItemParts(Client);
  const ExpandedClass = ItemParts.Expanded ? 'CHECKS_EXPANDED' : '';
  return `<div ID="CLIENT_TILE_${Safe(UUID)}" class="SHOWTRAK_PC ${TileStateClass} ${IdentifyingClass} ${NewKeyClass} ${ExpandedClass} ${
    UUID && Selected.includes(UUID) ? 'SELECTED' : ''
  }" data-uuid="${Safe(UUID)}" data-flip-key="client:${Safe(UUID)}" data-item-shape="${Safe(ItemParts.Shape)}" draggable="${AppMode === 'EDIT' ? 'true' : 'false'}">
				<button type="button" class="CLIENT_TILE_COG" aria-label="Edit Client" title="Edit Client">
					<i class="bi bi-gear"></i>
				</button>
				<label class="text-sm ${TagBadges ? 'd-none' : ''}" data-type="Hostname">
        ${Safe(HostnameVersionLabel)}
					</label>
				${TagBadges}
				<h5 class="mb-0" data-type="Nickname">
				${Nickname && Nickname.length ? Safe(Nickname) : Safe(Hostname)}
				</h5>
        <span class="CLIENT_TILE_COMPACT_STATUS" data-type="COMPACT_ONLINE_STATUS">${Safe(CompactStatusLabel)}</span>
				<small class="text-sm text-light" data-type="IP">
					${IP ? Safe(IP) : 'Unknown IP'}
				</small>
        <div class="SHOWTRAK_PC_STATUS ${Online && !Degraded ? 'd-grid' : 'd-none'} gap-2" data-type="INDICATOR_ONLINE">
					<div class="progress">
						<div data-type="CPU" class="progress-bar bg-white" role="progressbar" style="transform: scaleX(0);"></div>
					</div>
					<div class="progress">
						<div data-type="RAM" class="progress-bar bg-white" role="progressbar" style="transform: scaleX(0);"></div>
					</div>
				</div>
        <div class="SHOWTRAK_PC_STATUS ${Online && Degraded ? 'd-grid' : 'd-none'}" data-type="INDICATOR_DEGRADED">
          <h7 class="mb-0 text-warning" data-type="DEGRADED_WARNING">${Safe(WarningText)}</h7>
        </div>
				<div class="SHOWTRAK_PC_STATUS ${Online ? 'd-none' : 'd-grid'}" data-type="INDICATOR_OFFLINE">
					${
            Unassigned
              ? // Deliberately not [data-type="OFFLINE_SINCE"]: that is the
                // selector the per-second offline counter ticks, and it would
                // overwrite this label within a second.
                `<h7 class="mb-0" data-type="UNASSIGNED_LABEL">
            ${UnassignedBadgeContent()}
					</h7>`
              : `<h7 class="mb-0" data-type="OFFLINE_SINCE" data-offlinesince="${Safe(LastSeen)}">
            ${OfflineBadgeContent(undefined, GetClientOfflineWord(Client))}
					</h7>`
          }
				</div>
        ${ItemParts.Toggle}
        ${RenderListRowCells(String(UUID), CompactStatusLabel)}
			</div>${ItemParts.Rows}`;
}

// --- Live tile updates ---------------------------------------------------------
//
// A tile is patched in place on every live change of its client (the patches
// are applied in frame-sized batches, see osc-feeds). The elements it touches
// are found once per rendered tile and kept here, and every value written is
// remembered, so an update that changes nothing costs a few comparisons rather
// than a dozen child-selector scans and text rewrites.
interface ClientTileRefs {
  Tile: HTMLElement;
  Hostname: HTMLElement | null;
  Nickname: HTMLElement | null;
  IP: HTMLElement | null;
  Compact: HTMLElement | null;
  ListState: HTMLElement | null;
  IndicatorOnline: HTMLElement | null;
  IndicatorOffline: HTMLElement | null;
  IndicatorDegraded: HTMLElement | null;
  DegradedWarning: HTMLElement | null;
  Cpu: HTMLElement | null;
  Ram: HTMLElement | null;
  OfflineSince: HTMLElement | null;
  // What was last written to each slot by this module.
  Written: Map<string, string>;
}

const TileRefs = new Map<string, ClientTileRefs>();

/** Forget every tile's cached elements (a full render replaced them all). */
export function ClearClientTileRefs(): void {
  TileRefs.clear();
}

function ChildByType(Parent: Element | null, Type: string): HTMLElement | null {
  if (!Parent) return null;
  const Children = Parent.children;
  for (let Index = 0; Index < Children.length; Index++) {
    const Child = Children[Index]!;
    if (Child.getAttribute('data-type') === Type) return Child as HTMLElement;
  }
  return null;
}

function ResolveTileRefs(UUID: string): ClientTileRefs | null {
  const Cached = TileRefs.get(UUID);
  if (Cached && Cached.Tile.isConnected) return Cached;
  const Tile = document.getElementById(`CLIENT_TILE_${UUID}`);
  if (!Tile) {
    TileRefs.delete(UUID);
    return null;
  }
  const IndicatorOnline = ChildByType(Tile, 'INDICATOR_ONLINE');
  const IndicatorOffline = ChildByType(Tile, 'INDICATOR_OFFLINE');
  const IndicatorDegraded = ChildByType(Tile, 'INDICATOR_DEGRADED');
  const Bar = (Type: string): HTMLElement | null =>
    IndicatorOnline
      ? IndicatorOnline.querySelector<HTMLElement>(`.progress > [data-type="${Type}"]`)
      : null;
  const Refs: ClientTileRefs = {
    Tile,
    Hostname: ChildByType(Tile, 'Hostname'),
    Nickname: ChildByType(Tile, 'Nickname'),
    IP: ChildByType(Tile, 'IP'),
    Compact: ChildByType(Tile, 'COMPACT_ONLINE_STATUS'),
    ListState: ChildByType(Tile, 'LIST_STATE'),
    IndicatorOnline,
    IndicatorOffline,
    IndicatorDegraded,
    DegradedWarning: ChildByType(IndicatorDegraded, 'DEGRADED_WARNING'),
    Cpu: Bar('CPU'),
    Ram: Bar('RAM'),
    OfflineSince: ChildByType(IndicatorOffline, 'OFFLINE_SINCE'),
    Written: new Map(),
  };
  TileRefs.set(UUID, Refs);
  return Refs;
}

// Whether a slot needs writing: false when it already holds what this module
// last wrote there. Records the new value.
function Changed(Refs: ClientTileRefs, Slot: string, Value: string): boolean {
  if (Refs.Written.get(Slot) === Value) return false;
  Refs.Written.set(Slot, Value);
  return true;
}

function SetTileText(Refs: ClientTileRefs, Slot: string, El: HTMLElement | null, Text: string) {
  if (!El || !Changed(Refs, Slot, Text)) return;
  if (El.textContent !== Text) El.textContent = Text;
}

// See VitalsBarScale (lib/client-list-layout).
function SetVitalsBar(
  Refs: ClientTileRefs,
  Slot: string,
  Bar: HTMLElement | null,
  Reading: { UsagePercentage?: unknown } | null | undefined
): void {
  const Scale = VitalsBarScale(Reading);
  // An empty value would REMOVE the inline transform and show a full bar.
  if (!Bar || Scale === null || !Changed(Refs, Slot, Scale)) return;
  Bar.style.transform = Scale;
}

// Show or hide one indicator panel.
function SetIndicator(El: HTMLElement | null, Visible: boolean): void {
  if (!El) return;
  El.classList.toggle('d-grid', Visible);
  El.classList.toggle('d-none', !Visible);
}

// Patch an already-rendered client tile in place from a live client (called by
// the osc-feeds flush). Counterpart to UpdateMonitoringTargetTile /
// UpdateDummyClientTile. Everything is resolved within the tile itself: a
// client UUID also appears on the Update Manager's rows, which that modal
// re-renders from its own state.
export function UpdateClientTile(Data: ClientView): void {
  const { UUID, Nickname, Hostname, IP, Online, Vitals } = Data;

  const Refs = ResolveTileRefs(String(UUID));
  // No tile rendered for this client (filtered out, or a push that arrived
  // mid-rebuild). Every operation below would have been a no-op anyway.
  if (!Refs) return;

  const Degraded = !!Data.Degraded;
  const DegradedWarning =
    Array.isArray(Data.DegradedWarnings) && Data.DegradedWarnings.length
      ? String(Data.DegradedWarnings[0])
      : 'Missing USB Device';

  // Mirrors GetClientTileStateClass: a client inside its start-up window is
  // greyed rather than green, because a guard is still outstanding.
  const Initialising = !!Data.Initialising && !!Online && !Degraded;
  const Idle = Initialising || IsExpectedOffline(Data);
  const Identifying = !!Data.Identifying;
  const HasVitals = !!(Online && Vitals);
  const NewKey = GetClientNewKeyText(Data) !== null;
  if (Changed(Refs, 'new-key', String(NewKey))) Refs.Tile.classList.toggle('NEW_KEY', NewKey);

  if (Changed(Refs, 'state', `${!!Online}|${Degraded}|${Idle}|${Identifying}|${HasVitals}`)) {
    const Tile = Refs.Tile;
    Tile.classList.toggle('ONLINE', !!Online && !Degraded && !Initialising);
    Tile.classList.toggle('DEGRADED', Degraded);
    Tile.classList.toggle('IDLE', Idle);
    Tile.classList.toggle('IDENTIFYING', Identifying);
    if (HasVitals) {
      SetIndicator(Refs.IndicatorOffline, false);
      SetIndicator(Refs.IndicatorDegraded, Degraded);
      SetIndicator(Refs.IndicatorOnline, !Degraded);
    } else {
      SetIndicator(Refs.IndicatorOffline, true);
      SetIndicator(Refs.IndicatorOnline, false);
      SetIndicator(Refs.IndicatorDegraded, false);
    }
  }

  SetTileText(Refs, 'warning', Refs.DegradedWarning, DegradedWarning);
  SetTileText(Refs, 'hostname', Refs.Hostname, FormatClientHostnameVersionLabel(Data));
  SetTileText(
    Refs,
    'nickname',
    Refs.Nickname,
    (Nickname && Nickname.length ? Nickname : Hostname) || ''
  );
  SetTileText(Refs, 'ip', Refs.IP, IP ? IP : 'Unknown IP');

  const CompactLabel = GetClientCompactStatusLabel(Data);
  if (Refs.Compact && Changed(Refs, 'compact', CompactLabel)) {
    if (Refs.Compact.textContent !== CompactLabel) Refs.Compact.textContent = CompactLabel;
    Refs.Compact.classList.remove('d-none');
  }
  // The list view's state cell (as list-view's UpdateListRowState writes it).
  SetTileText(Refs, 'list-state', Refs.ListState, CompactLabel);

  if (HasVitals && Vitals) {
    SetVitalsBar(Refs, 'cpu', Refs.Cpu, Vitals.CPU);
    SetVitalsBar(Refs, 'ram', Refs.Ram, Vitals.Ram);
  }

  // The offline counter reads this, and only while the client is offline; it
  // moves with every heartbeat, so it is left alone while online.
  if (!Online) {
    const LastSeen = String(Data.LastSeen ?? '');
    if (Refs.OfflineSince && Changed(Refs, 'offline-since', LastSeen)) {
      Refs.OfflineSince.setAttribute('data-offlinesince', LastSeen);
    }
    const Word = GetClientOfflineWord(Data);
    if (Refs.OfflineSince && Changed(Refs, 'offline-word', Word)) {
      Refs.OfflineSince.innerHTML = OfflineBadgeContent(undefined, Word);
    }
    UpdateOfflineIndicators(Refs.Tile);
  }

  // The list view's monitored-item rows under the client, when it shows.
  UpdateClientItemRows(Data);
}
