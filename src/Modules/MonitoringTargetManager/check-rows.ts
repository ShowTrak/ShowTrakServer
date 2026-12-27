// A target's check rows: inserting them, migrating legacy single-method
// targets into one, and reconciling a target's checks against an edit.
import { Manager as MonitoringMethods } from '../MonitoringMethods';
import type { TxRun } from '../DB';
import type { MonitoringTargetRow } from '../DB/rows';
import { ParseSettings, ClampThreshold, ClampFailureThreshold } from './normalize';
import { MonitoringTarget, MonitoringCheck } from './target';
import type { MonitoringCheckInput } from './target';
import { ChecksRepo } from './target-store';

// Incoming check description from the create/update payloads (already validated
// upstream; Method is guaranteed present).
export interface MonitoringCheckPayload {
  CheckID?: unknown;
  Name?: string | null;
  Address?: string | null;
  Method: string;
  Settings?: unknown;
  DegradedThresholdMs?: unknown;
  FailureThreshold?: unknown;
}

function ToRowSettings(Method: string, Settings: unknown): string {
  const Normalized = MonitoringMethods.NormalizeSettings(Method, Settings || {});
  return JSON.stringify(Normalized);
}

// Insert a single check row for a target and return the persisted row shape.
// `run`, when supplied, enlists the insert in a caller-owned transaction.
export async function InsertCheckRow(
  TargetID: number,
  Check: MonitoringCheckPayload,
  Weight: number,
  Now: number,
  run?: TxRun
): Promise<MonitoringCheckInput | null> {
  const SettingsJson = ToRowSettings(Check.Method, Check.Settings);
  const Threshold = ClampThreshold(Check.DegradedThresholdMs);
  const FailureThreshold = ClampFailureThreshold(Check.FailureThreshold);
  const [Err, Res] = await ChecksRepo.Insert(
    TargetID,
    Check.Name || '',
    Check.Address || '',
    Check.Method,
    SettingsJson,
    Threshold,
    FailureThreshold,
    Weight,
    null,
    Now,
    run
  );
  if (Err || !Res) return null;
  return {
    CheckID: Res.lastID,
    TargetID,
    Name: Check.Name || '',
    Address: Check.Address || '',
    Method: Check.Method,
    Settings: SettingsJson,
    DegradedThresholdMs: Threshold,
    FailureThreshold,
    Weight,
    LastSuccessAt: null,
    Timestamp: Now,
  };
}

// Monitoring method IDs that have been renamed. Persisted checks and legacy
// migrations are normalized to the current ID so previously-created probes keep
// running after a rename (e.g. 'qlab-workspace' -> 'qlab5').
export const RENAMED_METHODS: Record<string, string> = {
  // The QLab workspace check evolved and was renamed 'qlab-workspace' -> 'qlab5';
  // the earlier 'qlab' and interim health id map to the same current method.
  qlab: 'qlab5',
  'qlab-workspace': 'qlab5',
  'qlab-workspace-health': 'qlab5',
  'qlab4-workspace': 'qlab4',
};

function NormalizeMethod(Method: string): string {
  return RENAMED_METHODS[Method] || Method;
}

// Migrate a legacy single-method MonitoringTargets row into one MonitoringChecks
// row. Returns the persisted check row (or null on failure). Idempotent: only
// called for targets that currently have zero checks.
export async function MigrateLegacyTargetToCheck(
  Row: MonitoringTargetRow
): Promise<MonitoringCheckInput | null> {
  const Now = Date.now();
  let SettingsJson =
    typeof Row.Settings === 'string' && Row.Settings ? Row.Settings : JSON.stringify({});
  const Threshold = ClampThreshold(Row.DegradedThresholdMs);
  let Method = NormalizeMethod(Row.Method);

  // Migrate old 'https' method to unified 'http' method with Protocol='https'
  if (Method === 'https') {
    Method = 'http';
    try {
      // The check's own Settings column; a value that is not an object throws
      // here and takes the catch below, as it always did.
      const Settings = JSON.parse(SettingsJson) as Record<string, unknown>;
      Settings.Protocol = 'https';
      SettingsJson = JSON.stringify(Settings);
    } catch {
      // If parsing fails, create new settings with just the Protocol
      SettingsJson = JSON.stringify({ Protocol: 'https' });
    }
  }
  // Migrate old 'http' method to explicitly set Protocol='http'
  else if (Method === 'http') {
    try {
      const Settings = JSON.parse(SettingsJson) as Record<string, unknown>;
      if (!Settings.Protocol) Settings.Protocol = 'http';
      SettingsJson = JSON.stringify(Settings);
    } catch {
      SettingsJson = JSON.stringify({ Protocol: 'http' });
    }
  }

  const [Err, Res] = await ChecksRepo.Insert(
    Row.TargetID,
    '',
    Row.Address || '',
    Method,
    SettingsJson,
    Threshold,
    null,
    100,
    Row.LastSuccessAt || null,
    Row.Timestamp || Now
  );
  if (Err || !Res) return null;
  return {
    CheckID: Res.lastID,
    TargetID: Row.TargetID,
    Name: '',
    Address: Row.Address || '',
    Method,
    Settings: SettingsJson,
    DegradedThresholdMs: Threshold,
    Weight: 100,
    LastSuccessAt: Row.LastSuccessAt || null,
    Timestamp: Row.Timestamp || Now,
  };
}

// Reconcile a target's checks against an incoming list: checks that carry an
// existing CheckID are updated in place (preserving runtime state), checks with
// no CheckID are inserted, and existing checks absent from the list are deleted.
export async function ReconcileChecks(
  Target: MonitoringTarget,
  Incoming: MonitoringCheckPayload[]
): Promise<void> {
  const Now = Date.now();
  const ExistingById = new Map<number, MonitoringCheck>(
    Target.Checks.map((C) => [Number(C.CheckID), C])
  );
  const KeepIds = new Set<number>();
  const NextChecks: MonitoringCheck[] = [];
  let CheckWeight = 100;

  for (const C of Incoming) {
    const CID = Number(C.CheckID);
    if (Number.isFinite(CID) && ExistingById.has(CID)) {
      KeepIds.add(CID);
      const Instance = ExistingById.get(CID)!;
      const SettingsJson = ToRowSettings(C.Method, C.Settings);
      const ProbeChanged =
        Instance.Method !== C.Method ||
        Instance.Address !== (C.Address || '') ||
        ToRowSettings(Instance.Method, Instance.Settings) !== SettingsJson;
      const Threshold = ClampThreshold(C.DegradedThresholdMs);
      const FailureThreshold = ClampFailureThreshold(C.FailureThreshold);
      await ChecksRepo.UpdateDetails(
        C.Name || '',
        C.Address || '',
        C.Method,
        SettingsJson,
        Threshold,
        FailureThreshold,
        CheckWeight,
        CID
      );
      Instance.Name = C.Name || '';
      Instance.Address = C.Address || '';
      Instance.Method = C.Method;
      Instance.Settings = ParseSettings(SettingsJson);
      Instance.DegradedThresholdMs = Threshold;
      Instance.FailureThreshold = FailureThreshold;
      Instance.Weight = CheckWeight;
      if (ProbeChanged) {
        // The verdict and any run of misses describe what was probed before
        Instance.ResetRuntimeState();
      }
      NextChecks.push(Instance);
    } else {
      const Row = await InsertCheckRow(Target.TargetID, C, CheckWeight, Now);
      if (Row) NextChecks.push(new MonitoringCheck(Row));
    }
    CheckWeight += 10;
  }

  // Delete checks that were removed from the target.
  for (const Existing of Target.Checks) {
    if (!KeepIds.has(Number(Existing.CheckID))) {
      await ChecksRepo.Delete(Existing.CheckID);
    }
  }

  Target.Checks = NextChecks;
  Target.RecomputeAggregate();
}
