// One setting shared by many things, and what the operator has done to it.
//
// A field knows the value each of its targets has now. While they all agree it
// shows that value; where they differ it starts out empty and says what the
// values are. Nothing is written until the operator touches a field: the draft
// holds only touched fields, so saving never evens out something nobody changed.
import type { MonitoringSettingField, MonitoringSettingVisibleWhen } from '@showtrak/protocol';
import { ArrayOrEmpty, IsArray } from '@showtrak/protocol/common';
import { SameValue } from './changed-fields';

export interface BulkFieldTarget {
  /** The thing's key: how the plan finds it again. */
  Key: string;
  Name: string;
  Value: unknown;
}

export interface BulkField {
  /** Unique in the window, and safe in an HTML id. */
  ID: string;
  /** How it is drawn and checked. Its Key is the ID, and so are those it depends on. */
  Field: MonitoringSettingField;
  Targets: BulkFieldTarget[];
  /** What one of them is called, where "target" is the wrong word. */
  Noun?: string;
  /** A line under the field, e.g. a variable's default value. */
  Hint?: string;
  /** Offered while the field is not empty everywhere: sets it to empty ("Reset to Default"). */
  ResetLabel?: string;
}

/** Touched fields only: ID -> the value every target is to have. */
export type BulkDraft = Map<string, unknown>;

/** The value all targets have, or null when they differ (or there are none). */
export function SharedValue(Field: BulkField): { Value: unknown } | null {
  const First = Field.Targets[0];
  if (!First) return null;
  return Field.Targets.every((Target) => SameValue(Target.Value, First.Value))
    ? { Value: First.Value }
    : null;
}

/** What the field shows: the draft, else the shared value, else undefined (they differ). */
export function CurrentValue(Field: BulkField, Draft: BulkDraft): unknown {
  if (Draft.has(Field.ID)) return Draft.get(Field.ID);
  return SharedValue(Field)?.Value;
}

/** Take what was typed or picked. Going back to the shared value is no change. */
export function SetDraftValue(Draft: BulkDraft, Field: BulkField, Value: unknown): void {
  const Shared = SharedValue(Field);
  if (Shared && SameValue(Shared.Value, Value)) Draft.delete(Field.ID);
  else Draft.set(Field.ID, Value);
}

/** The targets a draft would really change. */
export function ChangedTargets(Field: BulkField, Draft: BulkDraft): BulkFieldTarget[] {
  if (!Draft.has(Field.ID)) return [];
  const Value = Draft.get(Field.ID);
  return Field.Targets.filter((Target) => !SameValue(Target.Value, Value));
}

/** A value in words, as the field itself would show it. */
export function DescribeValue(Field: MonitoringSettingField, Value: unknown): string {
  if (Field.Type === 'boolean') return Value ? 'On' : 'Off';
  if (Field.Type === 'select') {
    const Option = ArrayOrEmpty(Field.Options).find(
      (Candidate) =>
        String(typeof Candidate === 'object' ? Candidate.value : Candidate) === String(Value)
    );
    if (Option) return typeof Option === 'object' ? String(Option.label ?? Option.value) : Option;
  }
  const Text = IsArray(Value)
    ? Value.filter((Item) => Item !== '' && Item != null).join(', ')
    : String(Value ?? '');
  return Text || 'Not set';
}

const MAX_LISTED_VALUES = 3;
const MAX_VALUE_LENGTH = 40;

/** "Multiple values: No Group (3), Stage Left (17)", the most common first. */
export function DescribeValues(Field: BulkField): string {
  // A credential is not spelled out.
  if (Field.Field.Sensitive) return 'Multiple values';
  const Counts = new Map<string, number>();
  for (const Target of Field.Targets) {
    const Text = DescribeValue(Field.Field, Target.Value);
    Counts.set(Text, (Counts.get(Text) || 0) + 1);
  }
  const Sorted = [...Counts].sort((A, B) => B[1] - A[1]);
  const Listed = Sorted.slice(0, MAX_LISTED_VALUES).map(([Text, Count]) => {
    const Short =
      Text.length > MAX_VALUE_LENGTH ? `${Text.slice(0, MAX_VALUE_LENGTH - 1).trimEnd()}…` : Text;
    return `${Short} (${Count})`;
  });
  const More = Sorted.length - Listed.length;
  return `Multiple values: ${Listed.join(', ')}${More > 0 ? ` and ${More} more` : ''}`;
}

export type ValueOf = (ID: string) => { Known: boolean; Value: unknown };

function ConditionHolds(Condition: MonitoringSettingVisibleWhen, Lookup: ValueOf): boolean {
  if (!Condition || !Condition.Key) return true;
  const { Known, Value } = Lookup(String(Condition.Key));
  // The targets differ on it: for some of them the field does apply.
  if (!Known) return true;
  const Actual = IsArray(Value) ? Value.join(',') : String(Value);
  if (Array.isArray(Condition.In)) {
    return Condition.In.some((Candidate) => String(Candidate) === Actual);
  }
  return String(Condition.Equals) === Actual;
}

/** Whether a field is in play, given the fields it depends on. */
export function FieldVisible(Field: MonitoringSettingField, Lookup: ValueOf): boolean {
  const When = Field.VisibleWhen;
  const Conditions = Array.isArray(When) ? When : When ? [When] : [];
  return Conditions.every((Condition) => ConditionHolds(Condition, Lookup));
}

/** Look fields up by ID, for FieldVisible. A field that is not there is not known. */
export function FieldLookup(Fields: readonly BulkField[], Draft: BulkDraft): ValueOf {
  const ByID = new Map(Fields.map((Field) => [Field.ID, Field]));
  return (ID) => {
    const Field = ByID.get(ID);
    if (!Field) return { Known: false, Value: undefined };
    if (Draft.has(ID)) return { Known: true, Value: Draft.get(ID) };
    const Shared = SharedValue(Field);
    return Shared ? { Known: true, Value: Shared.Value } : { Known: false, Value: undefined };
  };
}

function RangeText(Field: MonitoringSettingField): string {
  const { Min, Max } = Field;
  if (typeof Min === 'number' && typeof Max === 'number') return ` from ${Min} to ${Max}`;
  if (typeof Min === 'number') return ` of ${Min} or more`;
  if (typeof Max === 'number') return ` of ${Max} or less`;
  return '';
}

/** Why a touched field cannot be saved, or null. Untouched fields are never asked. */
export function FieldError(Field: MonitoringSettingField, Value: unknown): string | null {
  if (Field.Type === 'number') {
    // A setting without a fixed default may be left empty.
    if (Value == null) return Field.Required ? `Enter a number${RangeText(Field)}` : null;
    const Number_ = Number(Value);
    const Low = typeof Field.Min === 'number' && Number_ < Field.Min;
    const High = typeof Field.Max === 'number' && Number_ > Field.Max;
    return !Number.isFinite(Number_) || Low || High ? `Enter a number${RangeText(Field)}` : null;
  }
  if (!Field.Required) return null;
  const Empty = IsArray(Value) ? !Value.length : String(Value ?? '').trim() === '';
  return Empty ? 'This cannot be empty' : null;
}

/** The schema fields of one owner, renamed so that no two owners share an id. */
export function PrefixField(Prefix: string, Field: MonitoringSettingField): MonitoringSettingField {
  const Rename = (Key: string) => `${Prefix}${Key}`;
  const When = Field.VisibleWhen;
  const Renamed = (Condition: MonitoringSettingVisibleWhen) => ({
    ...Condition,
    Key: Rename(String(Condition.Key)),
  });
  return {
    ...Field,
    Key: Rename(Field.Key),
    VisibleWhen: Array.isArray(When) ? When.map(Renamed) : When ? Renamed(When) : undefined,
    Groups: Field.Groups?.map((Group) => ({
      ...Group,
      NamesKey: Group.NamesKey ? Rename(Group.NamesKey) : Group.NamesKey,
    })),
    // What one device reported means nothing for the others.
    FromDevice: undefined,
  };
}
