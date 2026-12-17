// --- Audit log ---------------------------------------------------------------
// An edit is reported against the editor's own labels: the monitor's fields,
// then each check by its label, with its method's settings named as the method
// names them. A credential the method marks Sensitive never reaches the log.

import type { AuditChange } from '@showtrak/protocol';
import type { MonitoringSettingField } from '../MonitoringMethods/types';
import { Manager as MonitoringMethods } from '../MonitoringMethods';
import { DiffFields, FormatValue, type FieldSpec } from '../AuditLog/diff';
import { MonitorDisplayName } from '../AuditLog/status';
import { DiffSettings, GroupTitle, Seconds } from '../Shared/audit-names';
import type { MonitoringTarget, MonitoringCheck } from './target';

export interface MonitorAuditFields {
  Nickname: string;
  Slug: string | null;
  Group: string;
  Interval: string | null;
  FailureThreshold: string;
}

export interface CheckAuditFields {
  CheckID: number;
  Name: string;
  Address: string;
  Method: string;
  Settings: Record<string, unknown>;
  DegradedThresholdMs: number;
  FailureThreshold: number | null;
}

export const MONITOR_AUDIT_FIELDS: readonly FieldSpec<MonitorAuditFields>[] = [
  { Key: 'Nickname', Label: 'Name' },
  { Key: 'Slug', Label: 'Slug' },
  { Key: 'Group', Label: 'Group' },
  { Key: 'Interval', Label: 'Check Interval' },
  { Key: 'FailureThreshold', Label: 'Failures Before Offline' },
];

const CHECK_AUDIT_FIELDS: readonly FieldSpec<CheckAuditFields>[] = [
  { Key: 'Name', Label: 'Label' },
  { Key: 'Method', Label: 'Monitoring Method', Format: (Value) => MethodName(Value) },
  { Key: 'Address', Label: 'IP / Hostname / Domain' },
  {
    Key: 'DegradedThresholdMs',
    Label: 'Degraded Threshold',
    Format: (Value) => (Number(Value) > 0 ? `${Value} ms` : 'Off'),
  },
  {
    Key: 'FailureThreshold',
    Label: 'Failures Before Offline',
    Format: (Value) => (Value === null || Value === undefined ? 'Default' : String(Value)),
  },
];

function MethodName(ID: unknown): string | null {
  if (typeof ID !== 'string' || !ID) return null;
  const Method = MonitoringMethods.Get(ID);
  return Method ? Method.Name : ID;
}

export function CheckName(Check: { Name: string; Method: string }): string {
  return Check.Name || MethodName(Check.Method) || 'Check';
}

export async function MonitorAuditFieldsOf(Target: MonitoringTarget): Promise<MonitorAuditFields> {
  return {
    Nickname: Target.Nickname,
    Slug: Target.Slug,
    Group: await GroupTitle(Target.GroupID),
    Interval: Seconds(Target.Interval / 1000),
    FailureThreshold:
      Target.FailureThreshold === null ? 'Default' : String(Target.FailureThreshold),
  };
}

export function CheckAuditFieldsOf(Check: MonitoringCheck): CheckAuditFields {
  return {
    CheckID: Number(Check.CheckID),
    Name: Check.Name,
    Address: Check.Address,
    Method: Check.Method,
    Settings: { ...(Check.Settings || {}) },
    DegradedThresholdMs: Check.DegradedThresholdMs,
    FailureThreshold: Check.FailureThreshold ?? null,
  };
}

function CheckSettingChanges(Before: CheckAuditFields, After: CheckAuditFields): AuditChange[] {
  // A new method brings a whole new settings schema; the method change says it.
  if (Before.Method !== After.Method) return [];
  const Method = MonitoringMethods.Get(After.Method);
  const Fields = new Map<string, MonitoringSettingField>(
    (Method && Array.isArray(Method.Settings) ? Method.Settings : []).map((Field) => [
      Field.Key,
      Field,
    ])
  );
  return DiffSettings(Before.Settings, After.Settings, {
    Label: (Key) => (Fields.get(Key) ? Fields.get(Key)!.Label : Key),
    Format: (Key, Value) => {
      const Option = (Fields.get(Key)?.Options || []).find(
        (Entry) => typeof Entry === 'object' && Entry.value === Value
      );
      return Option && typeof Option === 'object' && Option.label
        ? Option.label
        : FormatValue(Value);
    },
    // A key the schema no longer declares cannot be vouched for either.
    Secret: (Key) => !Fields.has(Key) || !!Fields.get(Key)!.Sensitive,
  });
}

export function CheckListChanges(
  Before: readonly CheckAuditFields[],
  After: readonly CheckAuditFields[]
): AuditChange[] {
  const Changes: AuditChange[] = [];
  const Previous = new Map(Before.map((Check) => [Check.CheckID, Check]));
  const Kept = new Set<number>();
  for (const Check of After) {
    const Old = Previous.get(Check.CheckID);
    if (!Old) {
      Changes.push({ Field: 'Added check', From: null, To: CheckName(Check) });
      continue;
    }
    Kept.add(Check.CheckID);
    const Prefix = `${CheckName(Check)}: `;
    for (const Change of [
      ...DiffFields(Old, Check, CHECK_AUDIT_FIELDS),
      ...CheckSettingChanges(Old, Check),
    ]) {
      Changes.push({ ...Change, Field: Prefix + Change.Field });
    }
  }
  for (const Check of Before) {
    if (!Kept.has(Check.CheckID)) {
      Changes.push({ Field: 'Removed check', From: CheckName(Check), To: null });
    }
  }
  return Changes;
}

export function MonitorAuditBase(Target: { TargetID: number; Nickname: string }) {
  return {
    EntityType: 'monitor' as const,
    EntityID: String(Target.TargetID),
    EntityName: MonitorDisplayName(Target),
  };
}
