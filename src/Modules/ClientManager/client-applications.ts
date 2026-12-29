// Running applications on a Client (./client): the snapshot and delta
// handlers, the view the renderer draws, and the transitions announced between
// two trusted samples. The Client's methods are thin wrappers over these.
import type { ValidatedApplicationDelta, ValidatedRunningApplications } from '../SocketValidation';
import type {
  RunningApplicationItem,
  RunningApplicationsCapabilities,
  RunningApplicationsViewStatus,
} from '@showtrak/protocol';
import { Manager as BroadcastManager } from '../Broadcast';
import { TRIGGERS } from '../AlertsManager/triggers';
import { AsRecord, normalizeApplicationName, normalizeApplicationKey } from './normalizers';
import type { CriticalApplicationEntry } from './applications';
import type {
  ObservedRunningApplicationsState,
  RunningApplicationViewEntry,
} from './client-shapes';
import {
  ApplicationListReceived,
  LastGoodApplications,
  type ApplicationReading,
} from './client-working-state';
import type { Client } from './client';

// The application faults a view shows (see ApplicationFaults).
export interface ApplicationFaultMaps {
  Hung: Map<string, RunningApplicationViewEntry>;
  Unfocused: Map<string, RunningApplicationViewEntry>;
}

// Running applications are ordered busiest-first, then alphabetically. Shared by
// the snapshot setter and the delta applier: the stored signature is derived
// from this order, so the two paths must sort identically or an applied delta
// would look like a change to the very next full snapshot.
function sortRunningApplications(Items: RunningApplicationItem[]): RunningApplicationItem[] {
  return Items.sort((left, right) => {
    if (right.Count !== left.Count) return right.Count - left.Count;
    return left.Name.localeCompare(right.Name);
  });
}

// Responsiveness is part of the signature so a hang (or recovery) is stored and
// judged even when the set of applications is unchanged, and so is whether one
// takes administrator rights to close.
function runningApplicationsSignature(
  TotalCount: number,
  Truncated: boolean,
  Items: RunningApplicationItem[]
): string {
  return `${TotalCount}|${Truncated ? '1' : '0'}|${Items.map(
    (Entry) =>
      `${Entry.Name}:${Entry.Count}${Entry.Responding === false ? ':hung' : ''}${
        Entry.Administrator ? ':admin' : ''
      }`
  ).join('|')}`;
}

// One application's responsiveness across its instances: hung if ANY is hung,
// unknown if any could not be read, absent when the client cannot say at all.
function mergeResponding(
  A: boolean | null | undefined,
  B: boolean | null | undefined
): boolean | null | undefined {
  if (A === false || B === false) return false;
  if (A === null || B === null) return null;
  if (A === true || B === true) return true;
  return undefined;
}

function normalizeResponding(Value: unknown): boolean | null | undefined {
  if (Value === undefined) return undefined;
  return typeof Value === 'boolean' ? Value : null;
}

// What the client says its application collector can report. Null for a client
// that predates the field, which reports neither.
function normalizeApplicationCapabilities(Value: unknown): RunningApplicationsCapabilities | null {
  if (!Value || typeof Value !== 'object') return null;
  const C = Value as Record<string, unknown>;
  return {
    Responding: C.Responding === true,
    Foreground: C.Foreground === true,
    ...(C.Control === true ? { Control: true } : {}),
  };
}

// The instance count stored for a reported application: at least one.
function ApplicationCount(Value: unknown): number {
  return Math.max(1, parseInt(String(Value), 10) || 1);
}

// One stored application. Responding stays absent when the client cannot tell,
// and Administrator when it takes no such rights.
function ApplicationItem(
  Name: string,
  Count: number,
  Responding: boolean | null | undefined,
  Administrator: boolean
): RunningApplicationItem {
  return {
    Name,
    Count,
    ...(Responding !== undefined ? { Responding } : {}),
    ...(Administrator ? { Administrator } : {}),
  };
}

// The collector status a report carries. A snapshot falls back to 'ok' and no
// platform; a delta to what the stored snapshot said.
function NormalizeApplicationStatus(
  RawStatus: Record<string, unknown>,
  FallbackState: string,
  FallbackPlatform: string | null
): RunningApplicationsViewStatus {
  return {
    State:
      typeof RawStatus.State === 'string' && RawStatus.State.trim().length > 0
        ? RawStatus.State.trim().toLowerCase()
        : FallbackState,
    Message:
      typeof RawStatus.Message === 'string' && RawStatus.Message.trim().length > 0
        ? RawStatus.Message.trim()
        : null,
    Platform:
      typeof RawStatus.Platform === 'string' && RawStatus.Platform.trim().length > 0
        ? RawStatus.Platform.trim()
        : FallbackPlatform,
  };
}

// Absent stays absent (the client cannot say); anything else is a name or null.
function NormalizeForeground(Value: unknown): string | null | undefined {
  return Value === undefined
    ? undefined
    : typeof Value === 'string' && Value.trim()
      ? Value.trim()
      : null;
}

function ReportedSampledAt(Value: unknown): number {
  return Number.isFinite(Number(Value)) ? Number(Value) : Date.now();
}

// The counts a "nothing changed" report leaves stored: its own where it
// carries them, else the stored ones.
function KeptTotalCount(
  S: Record<string, unknown>,
  Observed: ObservedRunningApplicationsState
): number {
  return Math.max(0, parseInt(String(S.TotalCount), 10) || Observed.TotalCount || 0);
}

function KeptTruncated(
  S: Record<string, unknown>,
  Observed: ObservedRunningApplicationsState
): boolean {
  return typeof S.Truncated === 'boolean' ? S.Truncated : !!Observed.Truncated;
}

// A critical application that must hold the focused window and does not. Only
// judged when the client can report the foreground and named one: an unknown
// owner (null: a lock screen, an elevation prompt, or an unreadable window)
// is not evidence that the show application lost focus.
export function IsOutOfForeground(Target: Client, Entry: RunningApplicationViewEntry): boolean {
  if (!Entry.RequireForeground || !Entry.IsRunning) return false;
  const View = Target.RunningApplications;
  if (!View.Capabilities || !View.Capabilities.Foreground) return false;
  if (typeof View.Foreground !== 'string' || !View.Foreground) return false;
  return !Entry.IsForeground;
}

export function RebuildRunningApplicationsView(Target: Client): void {
  Target.CriticalApplicationKeys = Target.CriticalApplications.map((Entry) => Entry.Key);
  const Observed = Array.isArray(Target.ObservedRunningApplications?.Items)
    ? Target.ObservedRunningApplications.Items
    : [];
  const CriticalByKey = new Map<string, CriticalApplicationEntry>(
    (Array.isArray(Target.CriticalApplications) ? Target.CriticalApplications : [])
      .map((Entry: CriticalApplicationEntry) => {
        if (!Entry || !Entry.Key) return null;
        return [Entry.Key, Entry] as [string, CriticalApplicationEntry];
      })
      .filter((Entry): Entry is [string, CriticalApplicationEntry] => !!Entry)
  );

  const ForegroundKey =
    typeof Target.ObservedRunningApplications?.Foreground === 'string'
      ? normalizeApplicationKey(Target.ObservedRunningApplications.Foreground)
      : null;
  const Running: RunningApplicationViewEntry[] = Observed.map((Entry) => {
    const Name = normalizeApplicationName(Entry && Entry.Name) || 'Unknown Application';
    const Key = normalizeApplicationKey(Name);
    const CriticalEntry = Key ? CriticalByKey.get(Key) : null;
    return {
      Name,
      Count: ApplicationCount(Entry.Count),
      Key,
      IsRunning: true,
      IsCritical: !!CriticalEntry,
      Missing: false,
      ...(Entry.Responding !== undefined ? { Responding: Entry.Responding } : {}),
      ...(Entry.Administrator ? { Administrator: true } : {}),
      IsForeground: !!Key && Key === ForegroundKey,
      RequireForeground: !!(CriticalEntry && CriticalEntry.RequireForeground),
      RequireResponding: !!(CriticalEntry && CriticalEntry.RequireResponding),
    };
  });

  const RunningKeys = new Set(Running.map((Entry) => Entry.Key).filter(Boolean));
  const Missing: RunningApplicationViewEntry[] = [];
  for (const Entry of Target.CriticalApplications) {
    if (!Entry || !Entry.Key) continue;
    if (RunningKeys.has(Entry.Key)) continue;
    Missing.push({
      Name: Entry.Name,
      Count: 0,
      Key: Entry.Key,
      IsRunning: false,
      IsCritical: true,
      Missing: true,
      IsForeground: false,
      RequireForeground: Entry.RequireForeground,
      RequireResponding: Entry.RequireResponding,
    });
  }

  Target.MissingCriticalApplications = Missing;
  Target.RunningApplications = {
    SampledAt: Target.ObservedRunningApplications?.SampledAt || null,
    TotalCount: Target.ObservedRunningApplications?.TotalCount || Running.length,
    Truncated: !!Target.ObservedRunningApplications?.Truncated,
    Items: Running.concat(Missing),
    Status: Target.ObservedRunningApplications?.Status || {
      State: 'unknown',
      Message: null,
      Platform: null,
    },
    ...(Target.ObservedRunningApplications?.Foreground !== undefined
      ? { Foreground: Target.ObservedRunningApplications.Foreground }
      : {}),
    Capabilities: Target.ObservedRunningApplications?.Capabilities ?? null,
  };
  Target.RunningApplicationsSignature = `${Target.RunningApplications.TotalCount}|${
    Target.RunningApplications.Truncated ? '1' : '0'
  }|${Target.RunningApplications.Items.map(
    (Entry) =>
      `${Entry.Name}:${Entry.IsRunning ? '1' : '0'}:${Entry.IsCritical ? '1' : '0'}:${
        Entry.Responding === false ? 'h' : ''
      }:${Entry.IsForeground ? 'f' : ''}:${
        Entry.RequireResponding ? 'h' : ''
      }${Entry.RequireForeground ? 'g' : ''}:${Entry.Administrator ? 'a' : ''}`
  ).join('|')}`;
  Target._refreshClientHealthState();
}

/** One application of the client's view, by its name in any spelling, or null. */
export function ViewedApplication(
  Target: Client,
  Name: string
): RunningApplicationViewEntry | null {
  const Key = normalizeApplicationKey(normalizeApplicationName(Name));
  return (Key && Target.RunningApplications.Items.find((Entry) => Entry.Key === Key)) || null;
}

// The connection ended. The list stays to look at, but whether the client can be
// asked to start and stop what is on it is for its next connection to say: that
// can be an older version.
export function RetireApplicationControl(Target: Client): void {
  const { Capabilities } = Target.ObservedRunningApplications;
  if (!Capabilities?.Control) return;
  const { Control: _Ended, ...Kept } = Capabilities;
  void _Ended;
  Target.ObservedRunningApplications = {
    ...Target.ObservedRunningApplications,
    Capabilities: Kept,
  };
  Target.RunningApplications = { ...Target.RunningApplications, Capabilities: Kept };
}

// The reported applications, one per case-insensitive name (instances summed,
// responsiveness merged), in stored order.
function DedupeApplications(RawItems: unknown[]): RunningApplicationItem[] {
  const Deduped = new Map<string, RunningApplicationItem>();

  for (const Raw of RawItems) {
    const Entry = AsRecord(Raw);
    const Name = normalizeApplicationName(Entry.Name);
    const Key = normalizeApplicationKey(Name);
    if (!Name || !Key) continue;
    const Count = ApplicationCount(Entry.Count);
    const Responding = normalizeResponding(Entry.Responding);
    const Administrator = Entry.Administrator === true;
    const Existing = Deduped.get(Key);
    if (Existing) {
      Existing.Count += Count;
      if (Administrator) Existing.Administrator = true;
      const Merged = mergeResponding(Existing.Responding, Responding);
      if (Merged === undefined) delete Existing.Responding;
      else Existing.Responding = Merged;
      continue;
    }
    Deduped.set(Key, ApplicationItem(Name, Count, Responding, Administrator));
  }

  return sortRunningApplications(Array.from(Deduped.values()));
}

// A keepalive whose counts repeat the stored ones moves only the sample time.
// Returns whether it did, in which case the report is done.
function TouchApplicationsKeepalive(Target: Client, S: Record<string, unknown>): boolean {
  const Observed = Target.ObservedRunningApplications;
  const KeepTotal = KeptTotalCount(S, Observed);
  const KeepTruncated = KeptTruncated(S, Observed);
  if (KeepTotal !== Observed.TotalCount || KeepTruncated !== !!Observed.Truncated) return false;
  const SampledAt = ReportedSampledAt(S.SampledAt);
  Observed.SampledAt = SampledAt;
  Target.RunningApplications.SampledAt = SampledAt;
  return true;
}

export function ApplyApplicationsSnapshot(
  Target: Client,
  Snapshot: ValidatedRunningApplications
): void {
  const S = AsRecord(Snapshot);
  if (!S.NoChanges) ApplicationListReceived.add(Target);
  else if (!ApplicationListReceived.has(Target)) return;
  const PreviousForeground = Target.ObservedRunningApplications?.Foreground;
  const RawItems: unknown[] = Array.isArray(S.Items) ? S.Items : [];
  const NextStatus = NormalizeApplicationStatus(AsRecord(S.Status), 'ok', null);
  const PreviousStatus = Target.ObservedRunningApplications?.Status || {
    State: 'unknown',
    Message: null,
    Platform: null,
  };
  const StatusChanged =
    PreviousStatus.State !== NextStatus.State ||
    PreviousStatus.Message !== NextStatus.Message ||
    PreviousStatus.Platform !== NextStatus.Platform;
  const NextForeground = NormalizeForeground(S.Foreground);
  const NextCapabilities = normalizeApplicationCapabilities(S.Capabilities);
  const PreviousCapabilities = Target.ObservedRunningApplications?.Capabilities ?? null;
  const FocusChanged =
    NextForeground !== PreviousForeground ||
    JSON.stringify(NextCapabilities) !== JSON.stringify(PreviousCapabilities);

  // Started/stopped are DIFFS, and a diff is only meaningful against a
  // snapshot we trust. Two cases produce a baseline we do not:
  //
  //   - the first snapshot of a connection, where the stored list is empty
  //     because this server process has never seen the client. Diffing
  //     against it announces every application on the machine as freshly
  //     started, so restarting the server used to fire a start alert for
  //     every application on every client at once;
  //   - a snapshot whose sampler failed. The client reports an EMPTY list
  //     with a non-ok status in that case (macOS automation permission being
  //     the common one at client start-up), and diffing against it announces
  //     every application as stopped when nothing stopped at all.
  //
  // Either way the snapshot is still stored (the UI shows the sampler
  // status, and the critical-application health check already ignores a
  // non-ok state), but no transition is derived from it. The next trusted
  // sample diffs against a trusted baseline and reports real changes.
  const SampleTrusted = NextStatus.State === 'ok';
  const BaselineTrusted = Target.HasApplicationTelemetry;
  const ShouldSkipItems = !!S.NoChanges;

  // The 20-second keepalive ("nothing changed") on a trusted baseline: when
  // the status, focus and counts all repeat, only the sample time moves. It
  // is updated in place, so the view keeps its reference and no push or
  // re-judgement follows for a report that changes nothing.
  if (ShouldSkipItems && SampleTrusted && BaselineTrusted && !StatusChanged && !FocusChanged) {
    if (TouchApplicationsKeepalive(Target, S)) return;
  }

  const Items = DedupeApplications(RawItems);
  const TotalCount = Math.max(0, parseInt(String(S.TotalCount), 10) || Items.length);
  const Truncated = !!S.Truncated;
  const SampledAt = ReportedSampledAt(S.SampledAt);
  const Signature = runningApplicationsSignature(TotalCount, Truncated, Items);

  if (
    !ShouldSkipItems &&
    Target.ObservedRunningApplicationsSignature === Signature &&
    !StatusChanged &&
    !FocusChanged
  ) {
    Target.HasApplicationTelemetry = SampleTrusted;
    return;
  }

  // Read before the stored snapshot is replaced; only a report that goes on
  // to change something pays for them.
  const Resumed = SampleTrusted && !ShouldSkipItems ? TakeLastGood(Target) : null;
  const PreviousByKey = Target._observedApplicationsByKey();
  const PreviousFaults = Resumed ? Resumed.Faults : Target._applicationFaults();
  Target.HasApplicationTelemetry = SampleTrusted;

  const Focus = {
    ...(NextForeground !== undefined ? { Foreground: NextForeground } : {}),
    Capabilities: NextCapabilities,
  };
  if (!ShouldSkipItems) {
    if (!SampleTrusted && BaselineTrusted) {
      LastGoodApplications.set(Target, {
        Items: Target.ObservedRunningApplications.Items,
        Faults: PreviousFaults,
        Foreground: PreviousForeground,
      });
    }
    Target.ObservedRunningApplications = {
      SampledAt,
      TotalCount,
      Truncated,
      Items,
      Status: NextStatus,
      ...Focus,
    };
    Target.ObservedRunningApplicationsSignature = Signature;
  } else {
    const Observed = Target.ObservedRunningApplications;
    const { Foreground: _Stale, ...Kept } = Observed;
    void _Stale;
    Target.ObservedRunningApplications = {
      ...Kept,
      SampledAt,
      TotalCount: KeptTotalCount(S, Observed),
      Truncated: KeptTruncated(S, Observed),
      Status: NextStatus,
      ...Focus,
    };
  }

  Target._rebuildRunningApplicationsView();
  if (SampleTrusted && (BaselineTrusted || Resumed)) {
    Target._emitApplicationTransitions(
      PreviousByKey,
      PreviousFaults,
      Resumed ? Resumed.Foreground : PreviousForeground,
      !ShouldSkipItems
    );
  }
  BroadcastManager.emit('ClientUpdated', Target);
}

// Go back to the applications read before a failed sample, if one just failed.
function TakeLastGood(Target: Client): ApplicationReading | null {
  const Reading = LastGoodApplications.get(Target);
  if (!Reading) return null;
  LastGoodApplications.delete(Target);
  Target.ObservedRunningApplications = {
    ...Target.ObservedRunningApplications,
    Items: Reading.Items,
  };
  return Reading;
}

// The stored applications keyed by their case-insensitive name.
export function ObservedApplicationsByKey(Target: Client): Map<string, RunningApplicationItem> {
  const ByKey = new Map<string, RunningApplicationItem>();
  for (const Entry of Array.isArray(Target.ObservedRunningApplications?.Items)
    ? Target.ObservedRunningApplications.Items
    : []) {
    const Name = normalizeApplicationName(Entry && Entry.Name);
    const Key = normalizeApplicationKey(Name);
    if (!Name || !Key) continue;
    const Responding = normalizeResponding(Entry.Responding);
    ByKey.set(
      Key,
      ApplicationItem(Name, ApplicationCount(Entry.Count), Responding, !!Entry.Administrator)
    );
  }
  return ByKey;
}

// The application faults the current view shows: every hung application, and
// the critical ones that must hold the foreground and do not.
export function ApplicationFaults(Target: Client): ApplicationFaultMaps {
  const Hung = new Map<string, RunningApplicationViewEntry>();
  const Unfocused = new Map<string, RunningApplicationViewEntry>();
  for (const Entry of Target.RunningApplications.Items || []) {
    if (!Entry.Key || !Entry.IsRunning) continue;
    if (Entry.Responding === false) Hung.set(Entry.Key, Entry);
    if (Entry.IsCritical && Target._isOutOfForeground(Entry)) Unfocused.set(Entry.Key, Entry);
  }
  return { Hung, Unfocused };
}

/**
 * Announce what changed between two trusted application samples: starts and
 * stops (when the item list was reported), hangs and recoveries, a critical
 * application gaining a second instance, the foreground moving, and a
 * critical application losing (or regaining) the foreground it must hold.
 */
export function EmitApplicationTransitions(
  Target: Client,
  PreviousByKey: Map<string, RunningApplicationItem>,
  PreviousFaults: ApplicationFaultMaps,
  PreviousForeground: string | null | undefined,
  ItemsReported: boolean
): void {
  if (ItemsReported) EmitApplicationStartsAndStops(Target, PreviousByKey);
  const Faults = Target._applicationFaults();
  EmitApplicationHangs(Target, Faults, PreviousFaults);
  EmitApplicationFocus(Target, Faults, PreviousFaults, PreviousForeground);
}

function EmitApplicationStartsAndStops(
  Target: Client,
  PreviousByKey: Map<string, RunningApplicationItem>
): void {
  const Items = Target.ObservedRunningApplications.Items;
  const NextKeys = new Set(
    Items.map((Entry) => normalizeApplicationKey(Entry.Name)).filter(Boolean)
  );
  for (const Entry of Items) {
    const Key = normalizeApplicationKey(Entry.Name);
    if (!Key) continue;
    const Before = PreviousByKey.get(Key);
    if (!Before) {
      BroadcastManager.emit('ApplicationStarted', Target, {
        Name: Entry.Name,
        Count: Entry.Count,
      });
      continue;
    }
    if (Before.Count <= 1 && Entry.Count > 1 && Target.IsApplicationCritical(Entry.Name)) {
      Target._emitHealthEvent({
        TriggerTypes: [TRIGGERS.CRITICAL_APPLICATION_MULTIPLE_INSTANCES],
        Severity: 'warning',
        Details: { Application: { Name: Entry.Name, Count: Entry.Count }, IsCritical: true },
      });
    }
  }
  for (const [Key, Entry] of PreviousByKey.entries()) {
    if (NextKeys.has(Key)) continue;
    BroadcastManager.emit('ApplicationStopped', Target, {
      Name: Entry.Name,
      Count: Entry.Count,
    });
  }
}

function EmitApplicationHangs(
  Target: Client,
  Faults: ApplicationFaultMaps,
  PreviousFaults: ApplicationFaultMaps
): void {
  for (const [Key, Entry] of Faults.Hung) {
    if (PreviousFaults.Hung.has(Key)) continue;
    Target._emitHealthEvent({
      TriggerTypes:
        Entry.IsCritical && Entry.RequireResponding
          ? [TRIGGERS.APPLICATION_NOT_RESPONDING, TRIGGERS.CRITICAL_APPLICATION_NOT_RESPONDING]
          : [TRIGGERS.APPLICATION_NOT_RESPONDING],
      Severity: 'warning',
      Details: {
        Application: { Name: Entry.Name, Count: Entry.Count },
        IsCritical: Entry.IsCritical,
      },
      Condition: { Key: `app-hung:${Key}`, Active: true },
    });
  }
  for (const [Key, Entry] of PreviousFaults.Hung) {
    if (Faults.Hung.has(Key)) continue;
    // Responding again (rather than gone, or no longer readable) is news.
    const Now = (Target.RunningApplications.Items || []).find(
      (Item) => Item.Key === Key && Item.IsRunning
    );
    Target._emitHealthEvent({
      TriggerTypes: Now && Now.Responding === true ? [TRIGGERS.APPLICATION_RESPONDING] : [],
      Severity: 'success',
      Details: {
        Application: { Name: Entry.Name, Count: Entry.Count },
        IsCritical: Entry.IsCritical,
      },
      Condition: { Key: `app-hung:${Key}`, Active: false },
    });
  }
}

function EmitApplicationFocus(
  Target: Client,
  Faults: ApplicationFaultMaps,
  PreviousFaults: ApplicationFaultMaps,
  PreviousForeground: string | null | undefined
): void {
  const NextForeground = Target.ObservedRunningApplications.Foreground;
  if (
    PreviousForeground !== undefined &&
    NextForeground !== undefined &&
    typeof NextForeground === 'string' &&
    NextForeground !== PreviousForeground
  ) {
    Target._emitHealthEvent({
      TriggerTypes: [TRIGGERS.FOREGROUND_APPLICATION_CHANGED],
      Severity: 'info',
      Details: { Application: { Name: NextForeground }, PreviousForeground },
    });
  }
  for (const [Key, Entry] of Faults.Unfocused) {
    if (PreviousFaults.Unfocused.has(Key)) continue;
    Target._emitHealthEvent({
      TriggerTypes: [TRIGGERS.CRITICAL_APPLICATION_LOST_FOREGROUND],
      Severity: 'warning',
      Details: {
        Application: { Name: Entry.Name, Count: Entry.Count },
        IsCritical: true,
        Foreground: NextForeground ?? null,
      },
      Condition: { Key: `app-foreground:${Key}`, Active: true },
    });
  }
  for (const [Key, Entry] of PreviousFaults.Unfocused) {
    if (Faults.Unfocused.has(Key)) continue;
    Target._emitHealthEvent({
      TriggerTypes: [],
      Severity: 'success',
      Details: { Application: { Name: Entry.Name, Count: Entry.Count }, IsCritical: true },
      Condition: { Key: `app-foreground:${Key}`, Active: false },
    });
  }
}

/**
 * Merge an incremental running-application change into the observed snapshot.
 *
 * The `ApplicationStarted` / `ApplicationStopped` broadcasts this emits are the
 * same ones SetRunningApplications derives by diffing consecutive snapshots,
 * and they drive the alert rules. There is no double-firing risk: once a delta
 * has been applied, the next full snapshot matches the stored state and its
 * own diff finds nothing to report.
 */
export function MergeApplicationDelta(Target: Client, Delta: ValidatedApplicationDelta): void {
  if (!ApplicationListReceived.has(Target)) return;
  const D = AsRecord(Delta);
  const Resumed = TakeLastGood(Target);
  const PreviousByKey = Target._observedApplicationsByKey();
  const PreviousFaults = Resumed ? Resumed.Faults : Target._applicationFaults();
  const PreviousForeground = Resumed
    ? Resumed.Foreground
    : Target.ObservedRunningApplications?.Foreground;
  const byKey = new Map<string, RunningApplicationItem>(
    Array.from(PreviousByKey.entries()).map(([Key, Entry]) => [Key, { ...Entry }])
  );

  for (const raw of Array.isArray(D.Stopped) ? D.Stopped : []) {
    // Stopped carries bare names; the started/changed lists carry entries.
    const Name = normalizeApplicationName(typeof raw === 'string' ? raw : AsRecord(raw).Name);
    const Key = normalizeApplicationKey(Name);
    if (!Key) continue;
    byKey.delete(Key);
  }

  for (const key of ['Started', 'Changed'] as const) {
    for (const raw of Array.isArray(D[key]) ? (D[key] as unknown[]) : []) {
      const Entry = AsRecord(raw);
      const Name = normalizeApplicationName(Entry.Name);
      const AppKey = normalizeApplicationKey(Name);
      if (!Name || !AppKey) continue;
      const Count = ApplicationCount(Entry.Count);
      const Responding = normalizeResponding(Entry.Responding);
      // Only a genuinely new key is a start. A "Changed" entry for something
      // we had not seen still counts as one, which keeps the alert correct
      // when a delta arrives against a stale baseline.
      byKey.set(AppKey, ApplicationItem(Name, Count, Responding, Entry.Administrator === true));
    }
  }

  const Items = sortRunningApplications(Array.from(byKey.values()));
  const TotalCount = Number.isFinite(Number(D.TotalCount))
    ? Math.max(0, Number(D.TotalCount))
    : Items.length;
  const Truncated = !!D.Truncated;
  const SampledAt = ReportedSampledAt(D.SampledAt);
  const Status = NormalizeApplicationStatus(
    AsRecord(D.Status),
    Target.ObservedRunningApplications?.Status?.State || 'ok',
    Target.ObservedRunningApplications?.Status?.Platform || null
  );
  const Foreground = NormalizeForeground(D.Foreground);
  const Capabilities =
    D.Capabilities === undefined
      ? (Target.ObservedRunningApplications?.Capabilities ?? null)
      : normalizeApplicationCapabilities(D.Capabilities);

  Target.ObservedRunningApplications = {
    SampledAt,
    TotalCount,
    Truncated,
    Items,
    Status,
    ...(Foreground !== undefined ? { Foreground } : {}),
    Capabilities,
  };
  Target.ObservedRunningApplicationsSignature = runningApplicationsSignature(
    TotalCount,
    Truncated,
    Items
  );

  // Same rule as the full snapshot: a delta describes a step away from the
  // stored list, so it only carries meaning when that list came from a
  // sample we trust.
  const BaselineTrusted = Target.HasApplicationTelemetry || !!Resumed;
  Target.HasApplicationTelemetry = Status.State === 'ok';

  Target._rebuildRunningApplicationsView();
  if (BaselineTrusted && Status.State === 'ok') {
    Target._emitApplicationTransitions(PreviousByKey, PreviousFaults, PreviousForeground, true);
  }
  BroadcastManager.emit('ClientUpdated', Target);
}
