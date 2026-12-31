// The FreeKiosk Monitoring tab of a bulk edit, over the terminals' settings.
//
// Every switch, operator and threshold is a field like any other
// (./bulk-edit-fields); this groups them the way a terminal's own cards do: one
// section with a Monitor toggle, one row per reading.
import type { FreeKioskMetricCatalog, FreeKioskMetricView } from '@showtrak/protocol';
import {
  ChangedTargets,
  CurrentValue,
  FieldError,
  FieldVisible,
  SetDraftValue,
  SharedValue,
  type BulkDraft,
  type BulkField,
  type ValueOf,
} from './bulk-edit-fields';
import type { MonitorState } from './bulk-edit-monitoring';
import { KIOSK_SETTING_PREFIX } from './bulk-edit-settings';
import { FreeKioskAlarmKeys, FreeKioskGroupFieldKey } from './freekiosk-monitoring';

// Mirrors EDGE_OPERATORS / RANGE_OPERATORS in src/Modules/FreeKiosk/alarm-fields.
const EDGE_OPERATORS = ['changes', 'decreases'];
const RANGE_OPERATORS = ['outside', 'inside'];

/** The parts of a reading's condition: its tick, its operator and its thresholds. */
export type KioskPart = 'On' | 'Op' | 'V' | 'V2';
const PARTS: readonly KioskPart[] = ['On', 'Op', 'V', 'V2'];

export interface KioskSection {
  Key: string;
  Title: string;
  Note?: string;
  /** Its Monitor toggle, or null for a section that is always monitored. */
  Toggle: BulkField | null;
  Rows: KioskRow[];
}

export interface KioskRow {
  Metric: FreeKioskMetricView;
  Parts: Partial<Record<KioskPart, BulkField>>;
}

export interface KioskRowState {
  /** False in a display mode the reading means nothing in. */
  Shown: boolean;
  Checked: boolean | 'some';
  /** What each part shows, or null where the terminals differ. */
  Values: Partial<Record<KioskPart, string | null>>;
  ShowLimit: boolean;
  ShowUpper: boolean;
  Changed: boolean;
  Error: string | null;
}

/** The sections that can be monitored, with the fields behind each control. */
export function KioskMonitorSections(
  Catalogue: FreeKioskMetricCatalog | null,
  Fields: readonly BulkField[]
): KioskSection[] {
  const ByID = new Map(Fields.map((Field) => [Field.ID, Field]));
  const Find = (Key: string) => ByID.get(`${KIOSK_SETTING_PREFIX}${Key}`);
  return (Catalogue?.Groups || [])
    .map((Group): KioskSection => {
      const Metrics = Catalogue!.Metrics.filter((Metric) => Metric.Section === Group.Key);
      return {
        Key: Group.Key,
        Title: Group.Label,
        Note: Group.Note,
        Toggle: Find(FreeKioskGroupFieldKey(Group.Key)) ?? null,
        Rows: Metrics.map((Metric) => {
          const Keys = FreeKioskAlarmKeys(Metric.Key);
          const Parts: KioskRow['Parts'] = {};
          for (const Part of PARTS) {
            const Field = Find(Keys[Part]);
            if (Field) Parts[Part] = Field;
          }
          return { Metric, Parts };
        }).filter((Row) => Row.Parts.On),
      };
    })
    .filter((Section) => Section.Rows.length > 0);
}

/** Terminals a switch is on for, once the draft is saved. */
function CountOn(Field: BulkField, Draft: BulkDraft): number {
  if (Draft.has(Field.ID)) return Draft.get(Field.ID) ? Field.Targets.length : 0;
  return Field.Targets.filter((Target) => !!Target.Value).length;
}

function StateOf(Count: number, Total: number): MonitorState {
  return !Count ? 'off' : Count === Total ? 'on' : 'some';
}

export interface KioskSectionState {
  State: MonitorState;
  MonitoredOn: number;
  Total: number;
  Changed: boolean;
}

function FieldsOf(Section: KioskSection): BulkField[] {
  const Parts = Section.Rows.flatMap((Row) => Object.values(Row.Parts));
  return Section.Toggle ? [Section.Toggle, ...Parts] : Parts;
}

export function SummariseKioskSection(Section: KioskSection, Draft: BulkDraft): KioskSectionState {
  const Total = Section.Rows[0]!.Parts.On!.Targets.length;
  const MonitoredOn = Section.Toggle ? CountOn(Section.Toggle, Draft) : Total;
  return {
    State: StateOf(MonitoredOn, Total),
    MonitoredOn,
    Total,
    Changed: FieldsOf(Section).some((Field) => ChangedTargets(Field, Draft).length > 0),
  };
}

/** The next state of a section's Monitor toggle: some -> all -> none -> as it was. */
export function CycleKioskSection(Section: KioskSection, Draft: BulkDraft): void {
  const Field = Section.Toggle;
  if (!Field) return;
  const { State } = SummariseKioskSection(Section, Draft);
  if (State === 'off' && !SharedValue(Field)) Draft.delete(Field.ID);
  else SetDraftValue(Draft, Field, State !== 'on');
}

/** Forget every change to a section. */
export function ResetKioskSection(Section: KioskSection, Draft: BulkDraft): void {
  for (const Field of FieldsOf(Section)) Draft.delete(Field.ID);
}

const AsText = (Value: unknown) => (Value === undefined || Value === null ? '' : String(Value));

/**
 * A part as it counts: only for the terminals the condition is ticked on, while
 * there are any. What an unticked one would alert on is nobody's concern.
 */
function PartInUse(Row: KioskRow, Part: KioskPart, Draft: BulkDraft): BulkField | undefined {
  const Field = Row.Parts[Part];
  const On = Row.Parts.On!;
  if (!Field || Part === 'On' || Draft.has(On.ID)) return Field;
  const Ticked = new Set(On.Targets.filter((Target) => !!Target.Value).map(({ Key }) => Key));
  return Ticked.size
    ? { ...Field, Targets: Field.Targets.filter(({ Key }) => Ticked.has(Key)) }
    : Field;
}

/** The operators in use across the terminals, once the draft is saved. */
function OperatorsOf(Row: KioskRow, Draft: BulkDraft): string[] {
  const Field = PartInUse(Row, 'Op', Draft);
  if (!Field) return [String(Row.Metric.DefaultOperator || Row.Metric.Operators[0] || '')];
  if (Draft.has(Field.ID)) return [AsText(Draft.get(Field.ID))];
  return Field.Targets.map((Target) => AsText(Target.Value));
}

export function SummariseKioskRow(Row: KioskRow, Draft: BulkDraft, Lookup: ValueOf): KioskRowState {
  const On = Row.Parts.On!;
  const Checked = StateOf(CountOn(On, Draft), On.Targets.length);
  const Values: KioskRowState['Values'] = {};
  let Error: string | null = null;
  for (const Part of PARTS) {
    const Field = PartInUse(Row, Part, Draft);
    if (!Field) continue;
    const Value = CurrentValue(Field, Draft);
    Values[Part] = Value === undefined ? null : AsText(Value);
    if (Checked !== 'off' && Draft.has(Field.ID)) Error ??= FieldError(Field.Field, Value);
  }
  const Operators = OperatorsOf(Row, Draft);
  return {
    Shown: FieldVisible(On.Field, Lookup),
    Checked: Checked === 'some' ? 'some' : Checked === 'on',
    Values,
    ShowLimit: Operators.some((Operator) => !EDGE_OPERATORS.includes(Operator)),
    ShowUpper: Operators.some((Operator) => RANGE_OPERATORS.includes(Operator)),
    Changed: Object.values(Row.Parts).some((Field) => ChangedTargets(Field, Draft).length > 0),
    Error,
  };
}

/** Take a tick, an operator or a typed threshold. */
export function SetKioskCondition(
  Row: KioskRow,
  Part: KioskPart,
  Draft: BulkDraft,
  Value: boolean | string
): void {
  const Field = Row.Parts[Part];
  if (!Field) return;
  if (Part === 'On') return SetDraftValue(Draft, Field, !!Value);
  const Typed = String(Value).trim();
  // An emptied threshold is a change of mind where they differ, and otherwise
  // the usual one: a condition with nothing to compare would never alert.
  if (!Typed && !SharedValue(Field)) {
    Draft.delete(Field.ID);
    return;
  }
  const Text = Typed || AsText(Field.Field.Default);
  SetDraftValue(Draft, Field, Field.Field.Type === 'number' && Text ? Number(Text) : Text);
  // Setting a condition monitors it, as in the terminal's own window.
  SetDraftValue(Draft, Row.Parts.On!, true);
}
