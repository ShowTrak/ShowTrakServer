// Creating, editing and deleting monitors and moving a check between them:
// each change is persisted, applied to the live target, broadcast and written
// to the audit log.
import { Manager as DB } from '../DB';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as MonitoringMethods } from '../MonitoringMethods';
import { Ok, Fail } from '../Utils';
import { IsArray } from '@showtrak/protocol/common';
import * as SlugService from '../Slug';
import type { MonitoringTargetView, Result } from '@showtrak/protocol';
import { RecordEdit, RecordUpdate } from '../AuditLog/edits';
import { Entity, Line } from '../AuditLog/message';
import { DiffFields } from '../AuditLog/diff';
import { MonitorDisplayName } from '../AuditLog/status';
import { AuditBefore, AuditStep } from '../Shared/audit-names';
import { ClampInterval, ClampFailureThreshold } from './normalize';
import { MonitoringTarget } from './target';
import type { MonitoringCheckInput } from './target';
import { ChecksRepo, TargetList, TargetsRepo } from './target-store';
import { InsertCheckRow, ReconcileChecks } from './check-rows';
import type { MonitoringCheckPayload } from './check-rows';
import {
  CheckAuditFieldsOf,
  CheckListChanges,
  CheckName,
  MONITOR_AUDIT_FIELDS,
  MonitorAuditBase,
  MonitorAuditFieldsOf,
} from './monitor-audit';

const Logger = CreateLogger('MonitoringTargetManager');

// Validated target create/update payloads.
export interface MonitoringTargetCreatePayload {
  Nickname: string | null;
  Checks?: unknown;
  Interval?: unknown;
  GroupID?: number | null;
  Weight?: unknown;
  FailureThreshold?: unknown;
}
export interface MonitoringTargetUpdatePayload {
  Nickname?: string | null;
  Checks?: unknown;
  Interval?: unknown;
  GroupID?: number | null;
  Slug?: unknown;
  FailureThreshold?: unknown;
}

export async function CreateTarget(
  Payload: MonitoringTargetCreatePayload
): Promise<Result<MonitoringTargetView>> {
  const Now = Date.now();
  // Validated by IPCValidation (MonitoringTargetCreatePayload), which builds every check.
  const Checks = (IsArray(Payload.Checks) ? Payload.Checks : []) as MonitoringCheckPayload[];
  for (const C of Checks) {
    if (!MonitoringMethods.Has(C.Method)) return Fail(`Unknown monitoring method: ${C.Method}`);
  }

  const Interval = ClampInterval(Payload.Interval);
  const GroupID = Payload.GroupID == null ? null : Payload.GroupID;
  const Weight = typeof Payload.Weight === 'number' ? Payload.Weight : 100;
  const FailureThreshold = ClampFailureThreshold(Payload.FailureThreshold);

  // The target row and every check row insert together or not at all: a
  // partial failure must never persist a target whose check set is incomplete.
  const [TxErr, Created] = await DB.WithTransaction(async (run) => {
    const [Err, Res] = await TargetsRepo.Insert(
      Payload.Nickname,
      Checks.length ? Checks[0]!.Method : '',
      Interval,
      GroupID,
      Weight,
      FailureThreshold,
      Now,
      run
    );
    if (Err || !Res) throw Err || new Error('Failed to create monitor');
    const TargetID = Res.lastID;

    const CheckRows: MonitoringCheckInput[] = [];
    let CheckWeight = 100;
    for (const C of Checks) {
      const Row = await InsertCheckRow(TargetID, C, CheckWeight, Now, run);
      if (!Row) throw new Error('Failed to create monitoring check');
      CheckRows.push(Row);
      CheckWeight += 10;
    }
    return { TargetID, CheckRows };
  });
  if (TxErr || !Created) return Fail('Failed to create monitor');
  const { TargetID, CheckRows } = Created;

  // Every target must carry a non-null slug for OSC/API addressing. Generate a
  // unique one from its nickname; the operator can rename it later.
  const Slug = await SlugService.GenerateUniqueClientSlug(
    Payload.Nickname,
    SlugService.MonitorOwner(TargetID),
    'monitor'
  );
  const [SlugErr] = await TargetsRepo.UpdateSlug(Slug, TargetID);
  if (SlugErr) Logger.error('Failed to persist monitoring target slug', SlugErr);

  const Target = new MonitoringTarget(
    {
      TargetID,
      Nickname: Payload.Nickname,
      Interval,
      GroupID,
      Weight,
      Slug,
      FailureThreshold,
      Timestamp: Now,
    },
    CheckRows
  );
  TargetList.push(Target);
  Target.StartLoop();
  BroadcastManager.emit('MonitoringTargetListChanged');
  await AuditStep(() =>
    RecordEdit({
      ...MonitorAuditBase(Target),
      Summary: Line('Created ', Entity(MonitorDisplayName(Target))),
      Details: Target.Checks.map((Check) => `Check: ${CheckName(Check)}`),
    })
  );
  return Ok(Target.ToJSON());
}

export async function UpdateTarget(
  TargetID: unknown,
  Payload: MonitoringTargetUpdatePayload
): Promise<Result<MonitoringTargetView>> {
  const ID = Number(TargetID);
  const Target = TargetList.find((T) => T.TargetID === ID);
  if (!Target) return Fail('Monitor not found');
  const Before = await AuditBefore(async () => ({
    Fields: await MonitorAuditFieldsOf(Target),
    Checks: Target.Checks.map(CheckAuditFieldsOf),
  }));

  const NextInterval = ClampInterval(
    Object.prototype.hasOwnProperty.call(Payload, 'Interval') ? Payload.Interval : Target.Interval
  );
  // The hasOwnProperty guard guarantees a defined value at runtime; the
  // optional payload field only widens the type with `undefined`.
  const NextNickname = (
    Object.prototype.hasOwnProperty.call(Payload, 'Nickname') ? Payload.Nickname : Target.Nickname
  ) as string;
  const NextGroupID = (
    Object.prototype.hasOwnProperty.call(Payload, 'GroupID') ? Payload.GroupID : Target.GroupID
  ) as number | null;
  const NextFailureThreshold = Object.prototype.hasOwnProperty.call(Payload, 'FailureThreshold')
    ? ClampFailureThreshold(Payload.FailureThreshold)
    : Target.FailureThreshold;

  let NextChecks: MonitoringCheckPayload[] | null = null;
  if (Object.prototype.hasOwnProperty.call(Payload, 'Checks')) {
    // Validated by IPCValidation (MonitoringTargetUpdatePayload), as on create.
    const Incoming = (IsArray(Payload.Checks) ? Payload.Checks : []) as MonitoringCheckPayload[];
    for (const C of Incoming) {
      if (!MonitoringMethods.Has(C.Method)) return Fail(`Unknown monitoring method: ${C.Method}`);
    }
    NextChecks = Incoming;
  }

  // Resolve/validate a slug edit before persisting anything else so a bad slug
  // rejects the whole update rather than half-applying it.
  let NextSlug: string | null = null;
  if (Object.prototype.hasOwnProperty.call(Payload, 'Slug')) {
    const [SlugErr, Resolved] = await SlugService.ResolveClientSlugEdit(
      Payload.Slug,
      SlugService.MonitorOwner(ID)
    );
    if (SlugErr) return Fail(SlugErr);
    NextSlug = Resolved;
  }

  const [Err] = await TargetsRepo.UpdateDetails(
    NextNickname,
    NextInterval,
    NextGroupID,
    NextFailureThreshold,
    ID
  );
  if (Err) return Fail('Failed to update monitor');

  if (NextSlug !== null) {
    const [SlugErr] = await TargetsRepo.UpdateSlug(NextSlug, ID);
    if (SlugErr) return Fail('Failed to update monitor slug');
    Target.Slug = NextSlug;
  }

  Target.Nickname = NextNickname;
  Target.Interval = NextInterval;
  Target.GroupID = NextGroupID;
  Target.FailureThreshold = NextFailureThreshold;

  if (NextChecks) await ReconcileChecks(Target, NextChecks);
  if (!Target.Checks.length) await TargetsRepo.ClearLegacyMethod(ID);

  Target.StartLoop();
  BroadcastManager.emit('MonitoringTargetUpdated', Target.ToJSON());
  BroadcastManager.emit('MonitoringTargetListChanged');
  if (Before) {
    await AuditStep(async () =>
      RecordUpdate({
        ...MonitorAuditBase(Target),
        Summary: Line('Edited ', Entity(MonitorDisplayName(Target))),
        Changes: [
          ...DiffFields(Before.Fields, await MonitorAuditFieldsOf(Target), MONITOR_AUDIT_FIELDS),
          ...CheckListChanges(Before.Checks, Target.Checks.map(CheckAuditFieldsOf)),
        ],
      })
    );
  }
  return Ok(Target.ToJSON());
}

// Move one check to another monitor. The row is re-parented rather than
// copied, so the check keeps its CheckID, status history and live state.
export async function MoveCheck(
  CheckID: unknown,
  ToTargetID: unknown
): Promise<Result<MonitoringTargetView>> {
  const ID = Number(CheckID);
  const From = TargetList.find((T) => T.Checks.some((C) => Number(C.CheckID) === ID));
  if (!From) return Fail('Check not found');
  const To = TargetList.find((T) => T.TargetID === Number(ToTargetID));
  if (!To) return Fail('Monitor not found');
  if (To === From) return Fail('The check is already on this monitor');
  const Check = From.Checks.find((C) => Number(C.CheckID) === ID)!;

  // Lands at the bottom of the destination's check list.
  const Weight = To.Checks.reduce((Max, C) => Math.max(Max, C.Weight), 90) + 10;
  const [Err] = await ChecksRepo.SetTarget(To.TargetID, Weight, ID);
  if (Err) return Fail('Failed to move check');

  From.Checks = From.Checks.filter((C) => C !== Check);
  if (!From.Checks.length) await TargetsRepo.ClearLegacyMethod(From.TargetID);
  Check.TargetID = To.TargetID;
  Check.Weight = Weight;
  To.Checks.push(Check);
  From.RecomputeAggregate();
  To.RecomputeAggregate();

  BroadcastManager.emit('MonitoringTargetUpdated', From.ToJSON());
  BroadcastManager.emit('MonitoringTargetUpdated', To.ToJSON());
  BroadcastManager.emit('MonitoringTargetListChanged');
  await AuditStep(() => {
    RecordUpdate({
      ...MonitorAuditBase(From),
      Summary: Line('Edited ', Entity(MonitorDisplayName(From))),
      Changes: [{ Field: 'Moved check out', From: CheckName(Check), To: MonitorDisplayName(To) }],
    });
    RecordUpdate({
      ...MonitorAuditBase(To),
      Summary: Line('Edited ', Entity(MonitorDisplayName(To))),
      Changes: [{ Field: 'Moved check in', From: MonitorDisplayName(From), To: CheckName(Check) }],
    });
  });
  return Ok(To.ToJSON());
}

export async function DeleteTarget(TargetID: unknown): Promise<Result<boolean>> {
  const ID = Number(TargetID);
  const Idx = TargetList.findIndex((T) => T.TargetID === ID);
  if (Idx === -1) return Fail('Monitor not found');
  // Idx !== -1 (checked above) → in-bounds.
  const Target = TargetList[Idx]!;
  Target.StopLoop();
  const [Err] = await TargetsRepo.DeleteTargetCascade(ID);
  if (Err) {
    // The transaction rolled back, so the row (and its checks) survived;
    // the target must keep polling.
    Target.StartLoop();
    return Fail('Failed to delete monitor');
  }
  TargetList.splice(Idx, 1);
  BroadcastManager.emit(
    'MonitoringTargetDeleted',
    ID,
    Target.Checks.map((Check) => Check.CheckID)
  );
  BroadcastManager.emit('MonitoringTargetListChanged');
  await AuditStep(() =>
    RecordEdit({
      ...MonitorAuditBase(Target),
      Summary: Line('Deleted ', Entity(MonitorDisplayName(Target))),
      Severity: 'warning',
    })
  );
  return Ok(true);
}
