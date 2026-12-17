// The alarm settings: the comparisons an alarm can arm, and the settings schema
// the editor renders for them, built from the registry (see ./metrics).
import type {
  FreeKioskAlarmField,
  FreeKioskOperator,
  MonitoringSettingVisibleWhen,
} from '@showtrak/protocol';
import type { FreeKioskMetric } from './metric-definition';
import { FREEKIOSK_METRICS } from './metric-catalog';
import {
  DEFAULT_DISPLAY_MODE,
  DISPLAY_MODE_FIELD_KEY,
  FREEKIOSK_DISPLAY_MODES,
  FREEKIOSK_METRIC_GROUPS,
  FREEKIOSK_METRIC_GROUPS_BY_KEY,
  GroupFieldKey,
  SETUP_SECTION_KEY,
} from './metric-gates';
import { FormatMetricValue, RoundTo } from './metric-values';

/**
 * The comparison an alarm arms.
 *
 * STORED AS THE BREACH, SHOWN AS THE EXPECTATION. The value saved in settings
 * is the comparison that fires (`below 20` fires under 20, `is none` fires
 * when the reading is none), and the engine in ./alarms evaluates exactly that.
 * But nobody configures a terminal by describing its failure: they say what it
 * should be doing. So every operator is LABELLED as its complement (see
 * OPERATOR_LABELS) under an "Expected" prefix: `below` reads "Expected at least
 * 20%", `isNot ac` reads "Expected is ac", and the alert fires when that stops
 * being true.
 *
 * Keeping the stored vocabulary unchanged is deliberate: every show file
 * written before the wording flipped keeps alerting on exactly what it alerted
 * on before, and simply reads correctly now. Booleans always worked this way:
 * they arm `isNot`, so "Screen On - expected Yes" alarms when the screen goes
 * off, and this generalises that to every metric.
 *
 * Each metric lists its operators in the order an expectation is most often
 * stated, so the picker opens on the natural one.
 */
export type { FreeKioskOperator };

// Operators that judge this poll against the previous one and therefore take no
// threshold value. The alarm schema hides the value inputs for these.
export const EDGE_OPERATORS: readonly FreeKioskOperator[] = Object.freeze([
  'changes',
  'decreases',
] as const);

// Operators that need a second bound.
export const RANGE_OPERATORS: readonly FreeKioskOperator[] = Object.freeze([
  'outside',
  'inside',
] as const);

// Each operator worded as the EXPECTATION it is the breach of, for an
// "Expected" prefix: `below` is "Expected at least", `is` is "Expected is not".
// Read the note on FreeKioskOperator before "fixing" these to match the keys.
export const OPERATOR_LABELS: Readonly<Record<FreeKioskOperator, string>> = Object.freeze({
  below: 'At least',
  above: 'At most',
  outside: 'Between',
  inside: 'Not between',
  is: 'Is not',
  isNot: 'Is',
  contains: 'Does not contain',
  notContains: 'Contains',
  changes: 'Stays the same',
  decreases: 'Never goes backwards',
});

// ---- Alarm setting keys ---------------------------------------------------

/** The four settings keys that make up one metric's alarm configuration. */
export function AlarmFieldKeys(MetricKey: string): {
  On: string;
  Op: string;
  V: string;
  V2: string;
} {
  return {
    On: `A_${MetricKey}_On`,
    Op: `A_${MetricKey}_Op`,
    V: `A_${MetricKey}_V`,
    V2: `A_${MetricKey}_V2`,
  };
}

function ValueOperators(Metric: FreeKioskMetric): FreeKioskOperator[] {
  return Metric.Operators.filter((Op) => !EDGE_OPERATORS.includes(Op));
}

function RangeOperators(Metric: FreeKioskMetric): FreeKioskOperator[] {
  return Metric.Operators.filter((Op) => RANGE_OPERATORS.includes(Op));
}

function ValueFieldType(Metric: FreeKioskMetric): string {
  if (Metric.Type === 'number') return 'number';
  if (Metric.Type === 'boolean' || Metric.Type === 'enum') return 'select';
  return 'string';
}

function ValueFieldOptions(
  Metric: FreeKioskMetric
): Array<string | { value: string; label?: string }> | undefined {
  if (Metric.Type === 'boolean') {
    return [
      { value: 'true', label: 'Yes' },
      { value: 'false', label: 'No' },
    ];
  }
  if (Metric.Type === 'enum' && Metric.Options) return Metric.Options.slice();
  return undefined;
}

/** The unit a threshold is typed in: its own, else the reading's. */
export function ThresholdUnitOf(Metric: FreeKioskMetric): string | undefined {
  return Metric.ThresholdUnit ?? Metric.Unit;
}

/** A threshold as typed, converted into the reading's own units. */
export function ScaleThreshold(Metric: FreeKioskMetric, Value: number): number {
  return Value * (Metric.ThresholdScale ?? 1);
}

/** A threshold worded in the unit it was typed in: "7 days", "20%". */
export function FormatThresholdValue(Metric: FreeKioskMetric, Value: number): string {
  if (!Metric.ThresholdUnit) return FormatMetricValue(Metric, Value);
  const Unit = Value === 1 ? Metric.ThresholdUnit.replace(/s$/, '') : Metric.ThresholdUnit;
  return `${RoundTo(Value, 2)} ${Unit}`;
}

function ValueFieldLabel(Metric: FreeKioskMetric): string {
  // A metric whose only value-taking comparison is "is not" is asking for the
  // state it SHOULD be in, whatever its type: every boolean, and the Wi-Fi
  // channel. Keyed on the operators rather than the type so the label can never
  // contradict the comparison the engine will actually make.
  const ValueOps = ValueOperators(Metric);
  if (ValueOps.length && ValueOps.every((Op) => Op === 'isNot')) return 'Expected value';
  if (Metric.Type === 'number') {
    const Unit = ThresholdUnitOf(Metric);
    return Unit ? `Threshold (${Unit})` : 'Threshold';
  }
  // Everything else has an "Expected" picker directly before it, which already
  // supplies the expectation; repeating it here would read "Expected is
  // expected value".
  return 'Value';
}

/**
 * Turn the registry into the settings schema the editor renders.
 *
 * Per alarmable metric this emits an enable toggle, an operator picker gated on
 * that toggle, and one or two value inputs gated on both the toggle and the
 * chosen operator, which is the progressive disclosure the feature asks for,
 * expressed entirely as data so the existing field renderer draws it unchanged.
 */
export function BuildFreeKioskAlarmFields(
  Metrics: readonly FreeKioskMetric[] = FREEKIOSK_METRICS
): FreeKioskAlarmField[] {
  const Fields: FreeKioskAlarmField[] = [];

  // The group switches come first, so each lands at the head of its own section
  // once the editor buckets the list by MetricSection. Never Advanced: a switch
  // hidden inside a collapsed panel would leave its whole section unexplained.
  const Sections = new Set(Metrics.map((Metric) => Metric.Section));
  for (const Group of FREEKIOSK_METRIC_GROUPS) {
    if (Group.Fixed || !Sections.has(Group.Key)) continue;
    Fields.push({
      Key: GroupFieldKey(Group.Key),
      Label: `Monitor ${Group.Label}`,
      Type: 'boolean',
      Default: Group.DefaultOn,
      Note: Group.Note,
      MetricSection: Group.Key,
      MetricGroup: Group.Key,
    });
  }

  // A declaration, not a control. ShowTrak cannot read the mode from the device
  // and no longer tries to set it, so this exists purely to tell ShowTrak which
  // readings are meaningful and which controls are worth offering.
  if (Metrics.some((Metric) => Metric.RequiresMode?.length)) {
    Fields.push({
      Key: DISPLAY_MODE_FIELD_KEY,
      Label: 'Display mode',
      Type: 'select',
      Default: DEFAULT_DISPLAY_MODE,
      Options: FREEKIOSK_DISPLAY_MODES.map((Mode) => ({ value: Mode.Value, label: Mode.Label })),
      Note: "What this terminal is set up to show. FreeKiosk cannot report this over its API, so ShowTrak has to be told. Setting it here changes nothing on the device; it decides which readings ShowTrak treats as meaningful and which controls it offers. The mode itself is set on the tablet, in FreeKiosk's own settings.",
      MetricSection: SETUP_SECTION_KEY,
    });
  }

  for (const Metric of Metrics) {
    if (!Metric.Operators.length) continue;
    const Keys = AlarmFieldKeys(Metric.Key);
    const ValueOps = ValueOperators(Metric);
    const RangeOps = RangeOperators(Metric);
    // Every field in a section hides with that section's switch. Fixed groups
    // emit no switch, so gating on one would hide them permanently.
    const GroupGate = FREEKIOSK_METRIC_GROUPS_BY_KEY.get(Metric.Section)?.Fixed
      ? null
      : { Key: GroupFieldKey(Metric.Section), Equals: true };
    // A mode-specific metric hides outright in the wrong mode, rather than
    // offering a check whose reading is a leftover. Sits alongside the group
    // gate and is repeated on every field of the metric for the same reason.
    const ModeGate = Metric.RequiresMode?.length
      ? { Key: DISPLAY_MODE_FIELD_KEY, In: Metric.RequiresMode.slice() }
      : null;
    const Gates = [...(GroupGate ? [GroupGate] : []), ...(ModeGate ? [ModeGate] : [])];
    // Collapses a lone condition back to the single-condition form, which the
    // field renderer emits as the original data-visible-when-key/-value pair.
    // Every field that existed before display modes therefore emits the same
    // bytes it did before.
    const Gate = (...Extra: MonitoringSettingVisibleWhen[]): FreeKioskAlarmField['VisibleWhen'] => {
      const All = [...Gates, ...Extra];
      if (!All.length) return undefined;
      return All.length === 1 ? All[0] : All;
    };

    Fields.push({
      Key: Keys.On,
      Label: Metric.Label,
      Type: 'boolean',
      Default: !!Metric.DefaultOn,
      Advanced: !!Metric.Advanced,
      Note: Metric.Note,
      VisibleWhen: Gate(),
      // Carried so the editor can group fields by section and the tests can
      // tie a field back to its metric without re-parsing the key.
      MetricKey: Metric.Key,
      MetricSection: Metric.Section,
    });

    // A single-operator metric has nothing to choose, so the picker is omitted
    // and the operator is implied by the registry default.
    if (Metric.Operators.length > 1) {
      Fields.push({
        Key: Keys.Op,
        Label: 'Expected',
        Type: 'select',
        Default: Metric.DefaultOperator || Metric.Operators[0],
        Options: Metric.Operators.map((Op) => ({ value: Op, label: OPERATOR_LABELS[Op] })),
        Advanced: !!Metric.Advanced,
        // The group gate is repeated on every field rather than relied on
        // transitively. Conditions are evaluated against the DOM, and a hidden
        // enable toggle still reports itself as checked, so gating only the
        // toggle would leave its operator and threshold on screen underneath a
        // section that is switched off.
        VisibleWhen: Gate({ Key: Keys.On, Equals: true }),
        MetricKey: Metric.Key,
        MetricSection: Metric.Section,
      });
    }

    if (ValueOps.length) {
      const Visible: MonitoringSettingVisibleWhen[] = [{ Key: Keys.On, Equals: true }];
      // Only gate on the operator when there is a picker AND at least one
      // operator that would hide the input; otherwise the extra condition is
      // noise that could only ever be true.
      if (Metric.Operators.length > 1 && ValueOps.length !== Metric.Operators.length) {
        Visible.push({ Key: Keys.Op, In: ValueOps.slice() });
      }
      Fields.push({
        Key: Keys.V,
        Label: ValueFieldLabel(Metric),
        Type: ValueFieldType(Metric),
        Default: Metric.DefaultValue ?? (Metric.Type === 'number' ? 0 : ''),
        Min: Metric.Min,
        Max: Metric.Max,
        Options: ValueFieldOptions(Metric),
        Advanced: !!Metric.Advanced,
        VisibleWhen: Gate(...Visible),
        MetricKey: Metric.Key,
        MetricSection: Metric.Section,
      });
    }

    if (RangeOps.length) {
      Fields.push({
        Key: Keys.V2,
        Label: ThresholdUnitOf(Metric) ? `Upper bound (${ThresholdUnitOf(Metric)})` : 'Upper bound',
        Type: 'number',
        Default: Metric.DefaultValue2 ?? 0,
        Min: Metric.Min,
        Max: Metric.Max,
        Advanced: !!Metric.Advanced,
        VisibleWhen: Gate({ Key: Keys.On, Equals: true }, { Key: Keys.Op, In: RangeOps.slice() }),
        MetricKey: Metric.Key,
        MetricSection: Metric.Section,
      });
    }
  }

  return Fields;
}

/** The alarm configuration a brand new terminal starts with. */
export function BuildDefaultAlarmSettings(
  Metrics: readonly FreeKioskMetric[] = FREEKIOSK_METRICS
): Record<string, unknown> {
  const Settings: Record<string, unknown> = {};
  for (const Field of BuildFreeKioskAlarmFields(Metrics)) {
    Settings[Field.Key] = Field.Default;
  }
  return Settings;
}
