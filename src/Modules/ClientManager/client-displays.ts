// Displays on a Client (./client): the connected list, incremental deltas,
// the rendered view and the transitions announced between trusted lists. The
// Client's methods are thin wrappers over these.
import type { ValidatedDisplay, ValidatedDisplayDelta } from '../SocketValidation';
import type { CriticalDisplay } from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { TRIGGERS } from '../AlertsManager/triggers';
import { normalizeDisplayID } from './normalizers';
import { buildDisplayView, type DisplayViewEntry } from './display';
import { diffDisplays, type DisplayTransitions } from './health';
import type { Client } from './client';

const Logger = CreateLogger('ClientManager');

// A critical display entry and the reported display it is matched to (see
// MatchCriticalDisplay).
export interface CriticalDisplayMatch {
  Critical: CriticalDisplay | null;
  Live: ValidatedDisplay | null;
}

export function ApplyDisplayList(Target: Client, DisplayList: ValidatedDisplay[]): void {
  const Previous = Target.ConnectedDisplayList;
  const PreviousView = Target.DisplayList;
  const BaselineTrusted = Target.HasDisplayTelemetry;
  const List = Array.isArray(DisplayList) ? DisplayList : [];
  if (Target._isRepeatReport('display', List) && BaselineTrusted) return;
  Target.ConnectedDisplayList = List;
  Target.HasDisplayTelemetry = true;
  Target._rebuildDisplayView();
  if (BaselineTrusted) Target._emitDisplayTransitions(Previous, PreviousView);
  Logger.debug(`Client ${Target.UUID} Display List updated`);
  BroadcastManager.emit('ClientUpdated', Target);
  return;
}

/**
 * Merge an incremental display change into the connected list.
 *
 * Keyed by DisplayID, which is the client's most durable identifier for a
 * panel (EDID fingerprint where available, falling back through port and
 * attribute composites). A display whose resolution or refresh rate changed
 * keeps its DisplayID only when identified by EDID or port; an
 * attribute-derived id bakes the configuration in, so such a change arrives
 * as a Removed plus an Added, which merges correctly either way.
 */
export function MergeDisplayDelta(Target: Client, Delta: ValidatedDisplayDelta): void {
  const current = Array.isArray(Target.ConnectedDisplayList) ? Target.ConnectedDisplayList : [];
  const PreviousView = Target.DisplayList;
  const BaselineTrusted = Target.HasDisplayTelemetry;
  const byID = new Map<string, ValidatedDisplay>();
  for (const display of current) {
    const ID = normalizeDisplayID(display.DisplayID);
    if (ID) byID.set(ID, display);
  }

  for (const rawID of Delta.Removed) {
    const ID = normalizeDisplayID(rawID);
    if (ID) byID.delete(ID);
  }
  for (const display of [...Delta.Added, ...Delta.Changed]) {
    const ID = normalizeDisplayID(display.DisplayID);
    if (ID) byID.set(ID, display);
  }

  Target.ConnectedDisplayList = Array.from(byID.values());
  Target._forgetReport('display');
  // A delta only ever follows the full list this connection opened with, so
  // by the time one lands the topology has been reported at least once.
  Target.HasDisplayTelemetry = true;
  Target._rebuildDisplayView();
  if (BaselineTrusted) Target._emitDisplayTransitions(current, PreviousView);
  Logger.debug(
    `Client ${Target.UUID} Display delta applied (${Target.ConnectedDisplayList.length} displays)`
  );
  BroadcastManager.emit('ClientUpdated', Target);
}

// A weakly identified display takes a new id when its mode changes, so the diff
// reads it as one gone and another arrived. Where both are matched to the same
// critical entry it is one display that changed.
function PairRenamedDisplays(
  Transitions: DisplayTransitions,
  PreviousView: DisplayViewEntry[],
  View: DisplayViewEntry[]
): void {
  const EntryIn = (In: DisplayViewEntry[], DisplayID: unknown) => {
    const ID = normalizeDisplayID(DisplayID);
    const Found = In.find((Entry) => Entry.IsConnected && Entry.DisplayID === ID);
    return Found?.Critical?.DisplayID ?? null;
  };
  for (const Removed of Transitions.Removed.slice()) {
    const Critical = EntryIn(PreviousView, Removed.DisplayID);
    if (!Critical) continue;
    const Added = Transitions.Added.find((One) => EntryIn(View, One.DisplayID) === Critical);
    if (!Added) continue;
    Transitions.Removed.splice(Transitions.Removed.indexOf(Removed), 1);
    Transitions.Added.splice(Transitions.Added.indexOf(Added), 1);
    Transitions.Changed.push({ Previous: Removed, Display: Added });
  }
}

// Displays that appeared, went or changed between two trusted lists. Whether
// one is critical is read from the view it was judged in: before the change
// for one that went, after it for one that arrived or changed.
export function EmitDisplayTransitions(
  Target: Client,
  Previous: ValidatedDisplay[],
  PreviousView: DisplayViewEntry[]
): void {
  const Transitions = diffDisplays(Previous, Target.ConnectedDisplayList);
  PairRenamedDisplays(Transitions, PreviousView, Target.DisplayList);
  const CriticalIn = (View: DisplayViewEntry[], DisplayID: unknown) => {
    const ID = normalizeDisplayID(DisplayID);
    return !!ID && View.some((Entry) => Entry.IsCritical && Entry.DisplayID === ID);
  };
  const Describe = (Display: ValidatedDisplay) => ({
    DisplayID: Display.DisplayID,
    Label: Display.Label ?? null,
    ScreenNumber: Display.ScreenNumber ?? null,
    Width: Display.Width,
    Height: Display.Height,
    RefreshRate: Display.RefreshRate ?? null,
    ScaleFactor: Display.ScaleFactor,
    Rotation: Display.Rotation,
    Primary: !!Display.Primary,
  });
  for (const Display of Transitions.Added) {
    const IsCritical = CriticalIn(Target.DisplayList, Display.DisplayID);
    Target._emitHealthEvent({
      TriggerTypes: IsCritical
        ? [TRIGGERS.DISPLAY_CONNECTED, TRIGGERS.CRITICAL_DISPLAY_CONNECTED]
        : [TRIGGERS.DISPLAY_CONNECTED],
      Severity: 'info',
      Details: { Display: Describe(Display), IsCritical },
    });
  }
  for (const Display of Transitions.Removed) {
    const IsCritical = CriticalIn(PreviousView, Display.DisplayID);
    Target._emitHealthEvent({
      TriggerTypes: IsCritical
        ? [TRIGGERS.DISPLAY_DISCONNECTED, TRIGGERS.CRITICAL_DISPLAY_DISCONNECTED]
        : [TRIGGERS.DISPLAY_DISCONNECTED],
      Severity: 'warning',
      Details: { Display: Describe(Display), IsCritical },
    });
  }
  for (const Change of Transitions.Changed) {
    Target._emitHealthEvent({
      TriggerTypes: [TRIGGERS.DISPLAY_CONFIGURATION_CHANGED],
      Severity: 'warning',
      Details: {
        Display: Describe(Change.Display),
        Previous: Describe(Change.Previous),
        IsCritical: CriticalIn(Target.DisplayList, Change.Display.DisplayID),
      },
    });
  }
}

/**
 * The critical entry a display id refers to, and the reported display it is
 * matched to. The id may be the entry's own or that of the display it matched
 * under another tier of identity; either finds the same pair.
 */
export function MatchCriticalDisplay(Target: Client, DisplayID: unknown): CriticalDisplayMatch {
  const Normalized = normalizeDisplayID(DisplayID);
  if (!Normalized) return { Critical: null, Live: null };
  const Entry =
    Target.DisplayList.find((View) => View.Critical?.DisplayID === Normalized) ||
    Target.DisplayList.find((View) => View.IsConnected && View.DisplayID === Normalized) ||
    null;
  const Live =
    Entry && Entry.IsConnected
      ? Target.ConnectedDisplayList.find(
          (Display) => normalizeDisplayID(Display && Display.DisplayID) === Entry.DisplayID
        ) || null
      : null;
  return { Critical: Entry?.Critical ?? null, Live };
}

export function RebuildDisplayView(Target: Client, Refresh: boolean): void {
  const Result = buildDisplayView(
    Array.isArray(Target.ConnectedDisplayList) ? Target.ConnectedDisplayList : [],
    Array.isArray(Target.CriticalDisplays) ? Target.CriticalDisplays : [],
    Target.HasDisplayTelemetry
  );
  Target.CriticalDisplayIDs = Target.CriticalDisplays.map((Entry) => Entry.DisplayID);
  Target.DisplayList = Result.List;
  Target.MissingCriticalDisplays = Result.Missing;
  Target.MismatchedCriticalDisplays = Result.Mismatched;
  Target.DisplayWarnings = Result.Warnings;
  if (Refresh) Target._refreshClientHealthState();
}
