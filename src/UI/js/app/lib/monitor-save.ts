// The save of the monitor editor (../monitoring-editor/autosave.ts), worked out
// against the monitor as it is on the server at that moment.
//
// The server replaces a monitor's checks with the list it is sent: a check left
// out is DELETED, and one it does not know is added. The editor's own list dates
// from when it was opened, so sending that would delete a check added elsewhere
// since, bring back one deleted or moved away, and undo changes to the others.
// The list sent is the server's own, with only the operator's changes put in.
import { ChangedFields, SameValue } from './changed-fields';

export interface DraftCheck {
  CheckID?: number | null;
  Name: string;
  Address: string;
  Method: string;
  Settings: Record<string, unknown>;
  DegradedThresholdMs: number;
  FailureThreshold: number | null;
}

/** The parts of the editor's state that are saved. */
export interface MonitorDraft {
  Nickname: string;
  Interval: number;
  FailureThreshold: number | null;
  Slug: string;
  Checks: DraftCheck[];
}

/** A check as the server returns it. */
export interface LiveCheck {
  CheckID: number;
  Name?: string | null;
  Address?: string | null;
  Method: string;
  Settings?: Record<string, unknown> | null;
  DegradedThresholdMs?: number | null;
  FailureThreshold?: number | null;
}

export interface MonitorSave {
  /** Only what changed; empty when there is nothing to save. */
  Payload: {
    Nickname?: string;
    Interval?: number;
    FailureThreshold?: number | null;
    Slug?: string;
    Checks?: DraftCheck[];
  };
  /** Per entry of Payload.Checks: the new check of the draft it came from, or null. */
  Added: Array<DraftCheck | null>;
  /** The operator changed a check that is no longer on this monitor. */
  LostCheck: boolean;
}

/** A copy of what is saved, to compare the next save with. */
export function SnapshotMonitorDraft(Draft: MonitorDraft): MonitorDraft {
  const { Nickname, Interval, FailureThreshold, Slug, Checks } = Draft;
  return JSON.parse(
    JSON.stringify({ Nickname, Interval, FailureThreshold, Slug, Checks })
  ) as MonitorDraft;
}

export function CleanCheck(Check: DraftCheck | LiveCheck): DraftCheck {
  const Out: DraftCheck = {
    Name: Check.Name || '',
    Address: String(Check.Address || '').trim(),
    Method: Check.Method,
    Settings: Check.Settings || {},
    DegradedThresholdMs: Math.max(0, Number(Check.DegradedThresholdMs) || 0),
    FailureThreshold: Check.FailureThreshold ?? null,
  };
  if (Check.CheckID != null) Out.CheckID = Check.CheckID;
  return Out;
}

// The server's settings with the operator's changes, setting by setting.
function MergeSettings(Before: DraftCheck, After: DraftCheck, Live: DraftCheck) {
  const Out = { ...Live.Settings, ...ChangedFields(Before.Settings, After.Settings) };
  for (const Key of Object.keys(Before.Settings)) {
    if (!(Key in After.Settings)) delete Out[Key];
  }
  return Out;
}

function MergeCheck(Before: DraftCheck, After: DraftCheck, Live: DraftCheck): DraftCheck {
  const { Method, Settings, ...Rest } = ChangedFields(Before, After);
  const Out: DraftCheck = { ...Live, ...Rest };
  if (Method !== undefined) {
    // Settings belong to their method.
    Out.Method = After.Method;
    Out.Settings = After.Settings;
  } else if (Settings !== undefined && Live.Method === Before.Method) {
    Out.Settings = MergeSettings(Before, After, Live);
  }
  return Out;
}

export function BuildMonitorSave(
  Before: MonitorDraft,
  Draft: MonitorDraft,
  LiveChecks: readonly LiveCheck[]
): MonitorSave {
  const Settings = (From: MonitorDraft) => ({
    Nickname: String(From.Nickname || '').trim(),
    Interval: From.Interval,
    FailureThreshold: From.FailureThreshold ?? null,
    Slug: String(From.Slug || '').trim(),
  });
  const Payload: MonitorSave['Payload'] = ChangedFields(Settings(Before), Settings(Draft));
  // An emptied slug leaves the existing one standing.
  if (!Payload.Slug) delete Payload.Slug;

  const ByID = (Checks: readonly DraftCheck[]) =>
    new Map(
      Checks.filter((Check) => Check.CheckID != null).map((Check) => [
        Number(Check.CheckID),
        CleanCheck(Check),
      ])
    );
  const BeforeByID = ByID(Before.Checks);
  const DraftByID = ByID(Draft.Checks);
  const Live = LiveChecks.map(CleanCheck);

  const Checks: DraftCheck[] = [];
  for (const Check of Live) {
    const ID = Number(Check.CheckID);
    const Old = BeforeByID.get(ID);
    const New = DraftByID.get(ID);
    if (!Old) Checks.push(Check);
    else if (New) Checks.push(MergeCheck(Old, New, Check));
    // Neither: the operator deleted it here.
  }
  const Added: Array<DraftCheck | null> = Checks.map(() => null);
  for (const Check of Draft.Checks) {
    if (Check.CheckID != null) continue;
    Checks.push(CleanCheck(Check));
    Added.push(Check);
  }
  if (!SameValue(Checks, Live)) Payload.Checks = Checks;

  const LiveIDs = new Set(Live.map((Check) => Number(Check.CheckID)));
  const LostCheck = [...DraftByID].some(
    ([ID, New]) => !LiveIDs.has(ID) && !SameValue(BeforeByID.get(ID), New)
  );
  return { Payload, Added, LostCheck };
}
