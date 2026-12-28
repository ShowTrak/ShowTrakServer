// MonitoringTargetManager
// Owns the lifecycle of monitoring targets and their checks.
import { Manager as DB } from '../DB';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as MonitoringMethods } from '../MonitoringMethods';
import { Ok, Fail } from '../Utils';
import * as SlugService from '../Slug';
import { createGroupOrdering } from '../Shared/group-ordering';
import type {
  MonitoringActionOutcome,
  MonitoringActionSummary,
  MonitoringCheckDebug,
  MonitoringTargetView,
  Result,
  MonitorLiveLevelChange,
  MonitorLiveLevelResult,
} from '@showtrak/protocol';
import type { MonitoringTargetLike } from '../MonitoringMethods/types';
import { RecordAction } from '../AuditLog/edits';
import { Line, Value } from '../AuditLog/message';
import { AuditStep, RecordGroupMove } from '../Shared/audit-names';

import { MIN_INTERVAL_MS, MAX_INTERVAL_MS } from './normalize';
import { MonitoringTarget } from './target';
import type { MonitoringCheckInput } from './target';
import { ChecksRepo, SetTargetList, TargetList, TargetsRepo } from './target-store';
import { MigrateLegacyTargetToCheck, RENAMED_METHODS } from './check-rows';
import { CheckName, MonitorAuditBase } from './monitor-audit';
import { CreateTarget, DeleteTarget, MoveCheck, UpdateTarget } from './monitor-edits';

export type { MonitoringTargetCreatePayload } from './monitor-edits';

const Logger = CreateLogger('MonitoringTargetManager');

// In-flight Init(), so concurrent callers share one run instead of each building
// their own TargetList. `Initialized` only flips at the very end of Init, so
// every `if (!Initialized) await Init()` call site that fires during boot would
// otherwise start a competing rebuild, and the losing batch's targets stay in
// their StartLoop()'d state, broadcasting stale snapshots forever.
let InitPromise: Promise<void> | null = null;

// Rebuild TargetList from the DB and start every target's polling loop. Always
// reached through Manager.Init(), which serialises concurrent callers.
async function RunInit(Opening: boolean): Promise<void> {
  // Retire any loops from a previous TargetList before it is discarded:
  // an orphaned target keeps ticking and broadcasting a stale snapshot
  // (old Nickname, old check set) against the same TargetID.
  for (const T of TargetList) T.StopLoop();

  // Normalize any persisted checks that use a renamed method ID so existing
  // probes keep resolving to a registered method after a rename. When a show is
  // opened this is an edit only if a check did have a former name: it runs on
  // every load, and would otherwise leave each show unsaved.
  // At start-up it always counts, for two reasons. The save it leads to is what
  // stamps a show whose upgrade was confirmed; without it the question comes
  // back. And it is what gets the work of a session that ended without a save (a
  // crash, a forced shutdown, an update) written to the show file: the working
  // data is then ahead of the file, and nothing else says so. Do not drop it
  // unless a save leaves a mark that says the file is current.
  for (const [OldMethod, NewMethod] of Object.entries(RENAMED_METHODS)) {
    await ChecksRepo.RenameMethod(NewMethod, OldMethod, !Opening);
  }

  const [Err, Rows] = await TargetsRepo.GetAll();
  if (Err) {
    Manager.Initialized = true;
    SetTargetList([]);
    return;
  }

  const [CheckErr, CheckRows] = await ChecksRepo.GetAll();
  const ChecksByTarget = new Map<number, MonitoringCheckInput[]>();
  if (!CheckErr) {
    for (const CR of CheckRows || []) {
      const list = ChecksByTarget.get(CR.TargetID) || [];
      list.push(CR);
      ChecksByTarget.set(CR.TargetID, list);
    }
  }

  const Next: MonitoringTarget[] = [];
  for (const Row of Rows || []) {
    let Checks: MonitoringCheckInput[] = ChecksByTarget.get(Row.TargetID) || [];
    if (!CheckErr && !Checks.length && Row.Method) {
      const Migrated = await MigrateLegacyTargetToCheck(Row);
      if (Migrated) Checks = [Migrated];
    }
    Checks = Checks.slice().sort(
      (a, b) => (a.Weight || 0) - (b.Weight || 0) || (a.CheckID || 0) - (b.CheckID || 0)
    );
    Next.push(new MonitoringTarget(Row, Checks));
  }

  // Publish the rebuilt list in one assignment: while the loop above awaits its
  // DB reads, a GetAll() landing mid-rebuild would otherwise see a half-filled
  // list and push it to every renderer as the complete set.
  SetTargetList(Next);

  // Spread: the whole list starting at once would otherwise probe in one burst.
  for (const T of TargetList) T.StartLoop({ Spread: true });
  Manager.Initialized = true;
  BroadcastManager.emit('MonitoringTargetListChanged');
}

const Manager = {
  Initialized: false,
  MIN_INTERVAL_MS,
  MAX_INTERVAL_MS,

  // `Opening` is set by Reload only: a show was opened, rather than the app started.
  async Init({ Opening = false }: { Opening?: boolean } = {}): Promise<void> {
    if (Manager.Initialized) return;
    if (InitPromise) return InitPromise;
    InitPromise = RunInit(Opening).finally(() => {
      InitPromise = null;
    });
    return InitPromise;
  },

  // Rebuild runtime state from DB after external bulk changes (e.g., config import).
  async Reload(): Promise<void> {
    // Let any in-flight Init settle first, otherwise Manager.Init() below just
    // hands back that older run's promise and the reload reads pre-import rows.
    if (InitPromise) await InitPromise.catch(() => undefined);
    for (const Target of TargetList) Target.StopLoop();
    SetTargetList([]);
    Manager.Initialized = false;
    await Manager.Init({ Opening: true });
  },

  async Shutdown(): Promise<void> {
    for (const Target of TargetList) {
      try {
        Target.StopLoop();
      } catch {
        /* intentional: stopping each target loop during shutdown is best-effort */
      }
    }
    // A healthy check writes LastSuccessAt only every few minutes; write the
    // latest of each now so a restart's "offline since" starts from the truth.
    for (const Target of TargetList) {
      for (const Check of Target.Checks) {
        try {
          await Check.PersistLastSuccessAt();
        } catch {
          /* intentional: best-effort, like the loop stop above */
        }
      }
    }
  },

  async GetAll(): Promise<Result<MonitoringTargetView[]>> {
    if (!Manager.Initialized) await Manager.Init();
    return [null, TargetList.map((T) => T.ToJSON())];
  },

  /**
   * GetAll() with every `Sensitive` check setting masked, for unauthenticated
   * readers such as the HTTP API. The editors keep reading GetAll(): they save
   * back the settings they loaded, so a masked value there would overwrite the
   * real credential.
   */
  async GetAllRedacted(): Promise<Result<MonitoringTargetView[]>> {
    const [Err, Views] = await Manager.GetAll();
    if (Err) return Fail(Err);
    return [
      null,
      (Views || []).map((View) => ({
        ...View,
        Checks: (View.Checks || []).map((Check) => ({
          ...Check,
          Settings: MonitoringMethods.RedactSettings(Check.Method, Check.Settings),
        })),
      })),
    ];
  },

  async Get(TargetID: unknown): Promise<[string | null, MonitoringTargetView | null]> {
    const ID = Number(TargetID);
    const Cached = TargetList.find((T) => T.TargetID === ID);
    if (!Cached) return ['Monitor not found', null];
    return [null, Cached.ToJSON()];
  },

  // Resolve a monitoring target by slug (case-insensitive), for OSC/API addressing.
  async GetBySlug(Slug: string): Promise<MonitoringTargetView | null> {
    if (!Slug) return null;
    if (!Manager.Initialized) await Manager.Init();
    const Lower = String(Slug).toLowerCase();
    const Found = TargetList.find((T) => (T.Slug || '').toLowerCase() === Lower);
    return Found ? Found.ToJSON() : null;
  },

  // Assign generated unique slugs to any target row still lacking one. Idempotent.
  async BackfillSlugs(): Promise<number> {
    if (!Manager.Initialized) await Manager.Init();
    let Count = 0;
    for (const Target of TargetList) {
      if (Target.Slug) continue;
      const Slug = await SlugService.GenerateUniqueClientSlug(
        Target.Nickname,
        SlugService.MonitorOwner(Target.TargetID),
        'monitor'
      );
      const [Err] = await TargetsRepo.UpdateSlug(Slug, Target.TargetID);
      if (!Err) {
        Target.Slug = Slug;
        Count++;
      }
    }
    if (Count) Logger.log(`Back-filled slugs for ${Count} monitoring target(s)`);
    return Count;
  },

  // The checks on a target that stream live levels while its view is open. Each
  // check instance is a valid target-like argument for its method (Address and
  // Settings live on it), and is handed out as is.
  GetLiveLevelChecks(TargetID: unknown): Array<{
    CheckID: number;
    Name: string;
    Method: string;
    Check: MonitoringTargetLike;
  }> {
    const Target = TargetList.find((T) => Number(T.TargetID) === Number(TargetID));
    if (!Target) return [];
    return Target.Checks.filter((C) => MonitoringMethods.HasLiveLevels(C.Method, C)).map((C) => ({
      CheckID: Number(C.CheckID),
      Name: C.Name || '',
      Method: C.Method,
      Check: C,
    }));
  },

  // The checks drawn as a 'levels' widget on their monitor's tile: each the only
  // check of its monitor, with tile levels turned on.
  GetTileLevelChecks(): Array<{
    TargetID: number;
    CheckID: number;
    Name: string;
    Method: string;
    Check: MonitoringTargetLike;
  }> {
    const Out = [];
    for (const Target of TargetList) {
      const Widget = Target.TileWidget();
      if (!Widget || Widget.Kind !== 'levels') continue;
      const Only = Target.Checks[0]!;
      Out.push({
        TargetID: Number(Target.TargetID),
        CheckID: Number(Only.CheckID),
        Name: Only.Name || '',
        Method: Only.Method,
        Check: Only,
      });
    }
    return Out;
  },

  // Move a live channel's fader or mute from the monitor view. Final marks the
  // end of a fader drag: only that, and mutes, go in the audit log, so dragging
  // a fader writes one line rather than one per step.
  async SetLiveLevel(
    TargetID: number,
    CheckID: number,
    ChannelID: string,
    Change: MonitorLiveLevelChange,
    Final: boolean
  ): Promise<MonitorLiveLevelResult> {
    const Target = TargetList.find((T) => Number(T.TargetID) === Number(TargetID));
    const Check = Target && Target.Checks.find((C) => Number(C.CheckID) === Number(CheckID));
    if (!Target || !Check) return { Success: false, Error: 'Monitoring check not found' };
    const Result = await MonitoringMethods.SetLiveLevel(Check.Method, Check, ChannelID, Change);
    if (Result.Success && (Final || Change.Muted !== undefined)) {
      await AuditStep(() =>
        RecordAction({
          ...MonitorAuditBase(Target),
          Summary: Line(Result.Detail || 'Live control', ' (', Value(CheckName(Check)), ')'),
        })
      );
    }
    return Result;
  },

  // Return the most recent (RAM-only) debug panel for a single check.
  async GetCheckDebug(CheckID: unknown): Promise<[string | null, MonitoringCheckDebug | null]> {
    const ID = Number(CheckID);
    for (const Target of TargetList) {
      const Check = Target.Checks.find((C) => Number(C.CheckID) === ID);
      if (!Check) continue;
      return [
        null,
        {
          CheckID: Check.CheckID,
          Method: Check.Method,
          Html: Check.DebugHtml() || null,
          Online: Check.Online,
          Degraded: Check.Degraded,
          LastError: Check.LastError,
          LastChecked: Check.LastChecked,
          LastLatencyMs: Check.LastLatencyMs,
          LastDebugAt: Check.LastDebugAt,
          ConsecutiveFailures: Check.ConsecutiveFailures,
          EffectiveFailureThreshold: Check.EffectiveFailureThreshold(
            Target.InheritedFailureThreshold()
          ),
          SettingOptions: Check.LastSettingOptions,
        },
      ];
    }
    return ['Monitoring check not found', null];
  },

  // Run a single check immediately (outside its normal interval), refresh the
  // parent target's aggregate + broadcast, and return the fresh debug snapshot.
  async RunCheckNow(CheckID: unknown): Promise<[string | null, MonitoringCheckDebug | null]> {
    const ID = Number(CheckID);
    for (const Target of TargetList) {
      const Check = Target.Checks.find((C) => Number(C.CheckID) === ID);
      if (!Check) continue;
      await Target.RunChecks([Check]);
      BroadcastManager.emit('MonitoringTargetUpdated', Target.ToJSON());
      await AuditStep(() =>
        RecordAction({
          ...MonitorAuditBase(Target),
          Summary: Line('Ran ', Value(CheckName(Check)), ' now'),
        })
      );
      return Manager.GetCheckDebug(ID);
    }
    return ['Monitoring check not found', null];
  },

  // Run every check on a target immediately (outside their normal intervals),
  // refresh the target's aggregate + broadcast once, and return the target
  // snapshot. Used by the "Run Checks Now" context-menu action.
  async RunAllChecksNow(TargetID: unknown): Promise<[string | null, MonitoringTargetView | null]> {
    const ID = Number(TargetID);
    const Target = TargetList.find((T) => Number(T.TargetID) === ID);
    if (!Target) return ['Monitor not found', null];
    await Target.RunChecks();
    BroadcastManager.emit('MonitoringTargetUpdated', Target.ToJSON());
    await AuditStep(() =>
      RecordAction({ ...MonitorAuditBase(Target), Summary: Line('Ran all checks now') })
    );
    return [null, Target.ToJSON()];
  },

  /**
   * Fan one check action out across the named targets.
   *
   * A target runs the action once per check that declares it, so a selection
   * mixing a projector with a DNS probe simply does nothing on the probe; the
   * same "offer it where it applies, run it where it applies" rule the script
   * and integrated-event menus already follow. A target with no matching check
   * is reported as a failure rather than skipped silently, so a selection that
   * quietly did less than the operator expected still says so.
   *
   * Failures are per-check and never fatal to the batch: one projector refusing
   * (warming up, wrong password) must not stop the other five from taking it.
   */
  async RunAction(
    TargetIDs: unknown,
    Method: string,
    ActionID: string,
    Params: Record<string, unknown> = {},
    // Narrows the action to these checks. Null runs it on every check of the
    // method on each target, which is what a selected TARGET means.
    CheckIDs: number[] | null = null
  ): Promise<Result<MonitoringActionSummary>> {
    if (!MonitoringMethods.Has(Method)) return Fail(`Unknown monitoring method: ${Method}`);
    const Action = MonitoringMethods.GetAction(Method, ActionID);
    if (!Action) return Fail(`Unknown action "${ActionID}" for method "${Method}"`);

    const IDs = Array.isArray(TargetIDs) ? TargetIDs : [TargetIDs];
    const Results: MonitoringActionOutcome[] = [];
    // Targets are handled in parallel but each target's checks in series: two
    // checks on one target may well address the same device, and a method whose
    // device takes a single session at a time (PJLink) would otherwise race.
    const Touched = new Set<MonitoringTarget>();

    await Promise.all(
      IDs.map(async (RawID) => {
        const ID = Number(RawID);
        const Target = TargetList.find((T) => Number(T.TargetID) === ID);
        if (!Target) {
          Results.push({
            TargetID: ID,
            CheckID: 0,
            Nickname: '',
            Success: false,
            Error: 'Monitor not found',
            Detail: null,
          });
          return;
        }

        const OnlyChecks = Array.isArray(CheckIDs) ? new Set(CheckIDs.map(Number)) : null;
        const Checks = Target.Checks.filter(
          (Check) =>
            Check.Method === Method && (!OnlyChecks || OnlyChecks.has(Number(Check.CheckID)))
        );
        if (!Checks.length) {
          Results.push({
            TargetID: ID,
            CheckID: 0,
            Nickname: Target.Nickname,
            Success: false,
            Error: OnlyChecks
              ? `None of the selected checks on this target is a ${Method} check`
              : `No ${Method} check on this target`,
            Detail: null,
          });
          return;
        }

        for (const Check of Checks) {
          const Outcome = await MonitoringMethods.RunAction(Method, Check, ActionID, Params);
          Results.push({
            TargetID: ID,
            CheckID: Check.CheckID,
            Nickname: Target.Nickname,
            Success: !!Outcome.Success,
            Error: Outcome.Success ? null : Outcome.Error || 'Action failed',
            Detail: Outcome.Detail || null,
          });
          if (Outcome.Success) Touched.add(Target);
        }
      })
    );

    // Re-probe whatever we just changed so the tiles reflect the new state
    // immediately instead of after up to a full interval. RunAction has already
    // dropped the caches that would otherwise replay the pre-action reading.
    await Promise.all(
      [...Touched].map(async (Target) => {
        await Target.RunChecks();
        BroadcastManager.emit('MonitoringTargetUpdated', Target.ToJSON());
      })
    );

    // One line per monitor it was sent to, failed or not.
    await AuditStep(() => {
      for (const ID of new Set(Results.map((Entry) => Entry.TargetID))) {
        const Target = TargetList.find((T) => Number(T.TargetID) === ID);
        if (!Target) continue;
        const Mine = Results.filter((Entry) => Entry.TargetID === ID);
        const Failed = Mine.filter((Entry) => !Entry.Success);
        RecordAction({
          ...MonitorAuditBase(Target),
          Summary: Line('Ran ', Value(Action.Label)),
          Severity: Failed.length === Mine.length ? 'error' : Failed.length ? 'warning' : 'info',
          Details: Failed.map((Entry) => Entry.Error || 'Action failed'),
        });
      }
    });

    const Succeeded = Results.filter((Entry) => Entry.Success).length;
    return Ok({
      Total: Results.length,
      Succeeded,
      Failed: Results.length - Succeeded,
      Results,
    });
  },

  // Creating, editing, moving a check and deleting: see ./monitor-edits.
  Create: CreateTarget,
  Update: UpdateTarget,
  MoveCheck,
  Delete: DeleteTarget,

  // Move a monitoring target to a group with a specific weight (used by drag/drop ordering).
  async SetGroupAndWeight(TargetID: unknown, GroupID: number | null, Weight: unknown) {
    const Target = TargetList.find((T) => T.TargetID === Number(TargetID));
    const FromGroupID = Target ? Target.GroupID : null;
    const Result = await GroupOrdering.SetGroupAndWeight(TargetID, GroupID, Weight);
    if (Target && !Result[0]) {
      await RecordGroupMove(MonitorAuditBase(Target), FromGroupID, Target.GroupID);
    }
    return Result;
  },

  // Move all monitoring targets from a specific group into the default no-group bucket (null).
  MoveGroupToNoGroup(GroupID: unknown) {
    return GroupOrdering.MoveGroupToNoGroup(GroupID);
  },

  // Ensure all monitoring targets reference an existing group; unknown groups are reassigned to null.
  ReconcileOrphanedGroups(ValidGroupIDs: unknown) {
    return GroupOrdering.ReconcileOrphanedGroups(ValidGroupIDs);
  },

  GetAllSync() {
    return TargetList.map((T) => T.ToJSON());
  },
};

// Group ordering (SetGroupAndWeight / MoveGroupToNoGroup / ReconcileOrphanedGroups)
// is shared with other list-backed managers via the group-ordering helper.
const GroupOrdering = createGroupOrdering({
  DB,
  BroadcastManager,
  table: 'MonitoringTargets',
  keyColumn: 'TargetID',
  getList: () => TargetList,
  getKey: (Target) => (Target as MonitoringTarget).TargetID,
  normalizeKey: (raw: unknown) => Number(raw),
  queries: {
    SetGroupAndWeight: (GroupID, Weight, Key) =>
      TargetsRepo.SetGroupAndWeight(GroupID, Weight, Number(Key)),
    ClearGroup: (Key) => TargetsRepo.ClearGroup(Number(Key)),
  },
  listChangedEvent: 'MonitoringTargetListChanged',
  ensureInitialized: async () => {
    if (!Manager.Initialized) await Manager.Init();
  },
  labels: {
    notFound: 'Monitor not found',
    update: 'Failed to update monitor',
    move: 'Failed to move monitors to no group',
    reconcile: 'Failed to reconcile orphaned monitors',
  },
});

export { Manager };
