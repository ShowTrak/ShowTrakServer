// The MonitoringMethods registry's (./index) handling of what reaches a method's
// fields: normalising submitted settings and action parameters against their
// schema, and filtering the setting choices a device reports.
import type { MonitoringSettingField, MonitoringSettingOptions } from './types';

// Most items one FromDevice setting offers the editor (see GetSettingOptions).
const MAX_SETTING_OPTIONS = 500;

// Coerce a loose object against a MonitoringSettingField schema: fill in
// defaults for anything absent, clamp numbers to Min/Max, force booleans, and
// reject select values that are not in Options. Shared by check settings and
// action parameters so an action's form obeys exactly the same rules as the
// editor's; a clamp that holds in one place cannot drift in the other.
export function NormalizeFields(
  Schema: MonitoringSettingField[],
  Input: unknown
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const Source: Record<string, unknown> =
    Input && typeof Input === 'object' ? (Input as Record<string, unknown>) : {};
  for (const Field of Schema) {
    const Key = Field.Key;
    if (!Key) continue;
    let Value: unknown = Source[Key];
    // A 'list' field is an array; only fall back to the default when it is truly
    // absent (not for a legitimately empty array the user cleared).
    if (Field.Type === 'channels') {
      // Only IDs of channels that exist, once each, in group then channel order.
      const Groups = Array.isArray(Field.Groups) ? Field.Groups : [];
      const Raw = Value === undefined && Array.isArray(Field.Default) ? Field.Default : Value;
      // With a single group a bare number is that group's channel, so a setting
      // that used to be a typed list of numbers keeps its values.
      const Only = Groups.length === 1 ? Groups[0] : null;
      const Picked = new Set(
        (Array.isArray(Raw) ? (Raw as unknown[]) : []).map((V) => {
          const Text = String(V == null ? '' : V).trim();
          return Only && /^\d+$/.test(Text) ? `${Only.Prefix}:${Number(Text)}` : Text;
        })
      );
      const List: string[] = [];
      for (const Group of Groups) {
        const Count = Math.max(0, Math.min(256, Number(Group.Count) | 0));
        for (let N = 1; N <= Count; N++) {
          if (Picked.has(`${Group.Prefix}:${N}`)) List.push(`${Group.Prefix}:${N}`);
        }
      }
      out[Key] = List;
      continue;
    }
    if (Field.Type === 'names') {
      // One entry per channel, by position: trimmed, capped, blank = default.
      const Count = Math.max(0, Math.min(256, Number(Field.Count) | 0));
      const Raw = Array.isArray(Value) ? (Value as unknown[]) : [];
      out[Key] = Array.from({ length: Count }, (_, I) =>
        String(Raw[I] == null ? '' : Raw[I])
          .replace(/[\r\n\t]+/g, ' ')
          .trim()
          .slice(0, 64)
      );
      continue;
    }
    if (Field.Type === 'list') {
      const Raw = Array.isArray(Value)
        ? Value
        : Value === undefined || Value === null || Value === ''
          ? Array.isArray(Field.Default)
            ? Field.Default
            : []
          : [Value];
      const Seen = new Set<string>();
      const List: string[] = [];
      for (const Item of Raw as unknown[]) {
        let Entry = String(Item == null ? '' : Item).trim();
        if (Field.ItemType === 'number') {
          const N = Number(Entry);
          if (!Number.isFinite(N)) continue;
          Entry = String(N);
        }
        if (!Entry || Seen.has(Entry)) continue;
        Seen.add(Entry);
        List.push(Entry);
      }
      out[Key] = List;
      continue;
    }
    if (Value === undefined || Value === null || Value === '') {
      Value = Field.Default;
    }
    if (Field.Type === 'number') {
      Value = Number(Value);
      if (!Number.isFinite(Value)) Value = Field.Default;
      if (typeof Field.Min === 'number' && (Value as number) < Field.Min) Value = Field.Min;
      if (typeof Field.Max === 'number' && (Value as number) > Field.Max) Value = Field.Max;
    } else if (Field.Type === 'boolean') {
      Value = !!Value;
    } else if (Field.Type === 'select') {
      // For select fields, validate against options
      const Options = Field.Options || [];
      const ValidValues = Options.map((o) => (typeof o === 'object' ? o.value : o));
      Value = ValidValues.includes(Value as string) ? Value : Field.Default;
      Value = String(Value);
    } else {
      Value = String(Value == null ? '' : Value);
    }
    out[Key] = Value;
  }
  return out;
}

// An action's number that was given but cannot be read is an error. Falling back
// to the default, as a setting does, would act on something nobody asked for. The
// same goes for a required one that was not given.
export function RefuseUnreadableNumbers(Schema: MonitoringSettingField[], Input: unknown): void {
  const Source = (Input && typeof Input === 'object' ? Input : {}) as Record<string, unknown>;
  for (const Field of Schema) {
    const IsList = Field.Type === 'list' && Field.ItemType === 'number';
    if (Field.Type !== 'number' && !IsList) continue;
    const Value = Source[Field.Key];
    const Entries: unknown[] = IsList && Array.isArray(Value) ? Value : [Value];
    const Given = Entries.filter(
      (Entry) => Entry !== undefined && Entry !== null && String(Entry).trim() !== ''
    );
    const Missing = !!Field.Required && Given.length === 0;
    if (Missing || Given.some((Entry) => !Number.isFinite(Number(Entry)))) {
      throw new Error(`${Field.Label || Field.Key} must be ${IsList ? 'numbers' : 'a number'}`);
    }
  }
}

// The choices a method reported (Raw, from its GetSettingOptions) for its
// FromDevice 'list' settings. Only keys naming such a setting, with well-formed
// entries, get through.
export function SanitizeSettingOptions(
  Settings: MonitoringSettingField[],
  Raw: unknown
): MonitoringSettingOptions {
  const Out: MonitoringSettingOptions = {};
  for (const Field of Settings) {
    if (Field.Type !== 'list' || !Field.FromDevice) continue;
    const List = (Raw as Record<string, unknown>)[Field.Key];
    if (!Array.isArray(List)) continue;
    const Seen = new Set<string>();
    const Items: MonitoringSettingOptions[string] = [];
    for (const Item of List.slice(0, MAX_SETTING_OPTIONS)) {
      if (!Item || typeof Item !== 'object') continue;
      const Entry = Item as Record<string, unknown>;
      const Value = typeof Entry.value === 'string' ? Entry.value.trim() : '';
      if (!Value || Seen.has(Value)) continue;
      Seen.add(Value);
      const Label =
        typeof Entry.label === 'string' && Entry.label.trim() ? Entry.label.trim() : Value;
      const Option: MonitoringSettingOptions[string][number] = { value: Value, label: Label };
      if (typeof Entry.detail === 'string' && Entry.detail.trim())
        Option.detail = Entry.detail.trim();
      if (Array.isArray(Entry.aliases)) {
        const Aliases = Entry.aliases
          .filter((A): A is string => typeof A === 'string' && A.trim() !== '')
          .map((A) => A.trim());
        if (Aliases.length) Option.aliases = Aliases;
      }
      Items.push(Option);
    }
    Out[Field.Key] = Items;
  }
  return Out;
}
