// Monitoring method schema -> field markup.
//
// The HTML for one setting field of a monitoring method's server-declared
// schema, per field type, and the small pieces every type shares (label,
// note icon, conditional wrapper, list chip). Pure string building: reading the
// values back, validation and visibility stay in ./method-fields, which
// re-exports BuildMonitoringCheckFieldHtml for its existing importers.
import type { MonitoringSettingField } from '@showtrak/protocol';
import { Safe } from '../utils';

// A small info icon carrying the field's Note. Hovering (or focusing) it reveals
// a Bootstrap popover with the hint text. Escaped before display; the Note is
// plain text, never markup. ExtraClass positions it (overlay / select variant).
function BuildMonitoringNoteIconHtml(Field: MonitoringSettingField, ExtraClass = '') {
  const Note = typeof Field.Note === 'string' ? Field.Note.trim() : '';
  if (!Note) return '';
  return `<span class="monitoring-note ${ExtraClass}" tabindex="0" role="button" aria-label="More information"
    data-bs-toggle="popover" data-bs-trigger="hover focus" data-bs-placement="left"
    data-bs-content="${Safe(Note)}"><i class="bi bi-info-circle"></i></span>`;
}

// The escaped field label, with a trailing red asterisk appended when the field
// is Required. Used inside <label> elements only (never placeholders).
function BuildMonitoringLabelHtml(Field: MonitoringSettingField) {
  const Label = Safe(Field.Label || Field.Key);
  if (!Field.Required) return Label;
  return `${Label}<span class="monitoring-required" title="Required" aria-label="required">*</span>`;
}

// Opening tag for a field wrapper. Carries the field key and, when the field is
// conditional, the sibling key/value it depends on so ApplyMonitoringConditional-
// Visibility() can show or hide it as that sibling changes.
//
// A single Equals condition still emits the original two attributes, unchanged.
// Anything richer (several conditions ANDed, or a set-membership test) is
// serialised as JSON into one attribute instead. Keeping the simple case
// byte-identical means every existing monitoring method renders exactly as
// before; the JSON form only appears where a method actually needs it.
function BuildMonitoringFieldWrapOpen(Field: MonitoringSettingField, ExtraClass: string) {
  const VW = Field.VisibleWhen;
  const Conditions = Array.isArray(VW) ? VW : VW ? [VW] : [];
  const Simple =
    Conditions.length === 1 && Conditions[0]!.Key != null && !Array.isArray(Conditions[0]!.In);

  let VWAttrs = '';
  if (Simple) {
    const One = Conditions[0]!;
    VWAttrs = ` data-visible-when-key="${Safe(String(One.Key))}" data-visible-when-value="${Safe(
      String(One.Equals)
    )}"`;
  } else if (Conditions.length) {
    VWAttrs = ` data-visible-when="${Safe(JSON.stringify(Conditions))}"`;
  }

  return `<div class="monitoring-field-wrap ${ExtraClass}" data-field-key="${Safe(
    Field.Key
  )}"${VWAttrs}>`;
}

// A single removable chip for a 'list' field. The value is retained on a data
// attribute (escaped) so CollectMonitoringCheckDynamicSettings() can read it back.
export function BuildMonitoringListChipHtml(Value: string) {
  const V = String(Value == null ? '' : Value);
  return (
    `<span class="monitoring-list-chip badge bg-ghost-light text-light d-inline-flex align-items-center gap-1" data-chip-value="${Safe(
      V
    )}">` +
    `<span class="text-break">${Safe(V)}</span>` +
    '<i class="bi bi-x monitoring-list-chip-remove" role="button" aria-label="Remove"></i>' +
    '</span>'
  );
}

export function BuildMonitoringCheckFieldHtml(Field: MonitoringSettingField, Val: unknown) {
  if (Field.Type === 'boolean') return BuildBooleanFieldHtml(Field, Val);
  if (Field.Type === 'channels') return BuildChannelsFieldHtml(Field, Val);
  if (Field.Type === 'names') return BuildNamesFieldHtml(Field, Val);
  if (Field.Type === 'list') return BuildListFieldHtml(Field, Val);
  return BuildInputFieldHtml(Field, Val);
}

function BuildBooleanFieldHtml(Field: MonitoringSettingField, Val: unknown) {
  // The switch already sits at the row's right edge, so the note icon goes just
  // left of it rather than overlaying anything.
  const Note = BuildMonitoringNoteIconHtml(Field);
  return (
    BuildMonitoringFieldWrapOpen(
      Field,
      'form-check form-switch ps-0 d-flex align-items-center justify-content-between field-box p-2'
    ) +
    `<label class="form-check-label mb-0 ms-2" for="MON_DYN_${Safe(
      Field.Key
    )}">${BuildMonitoringLabelHtml(Field)}</label>
        <div class="d-flex align-items-center gap-2 me-2">
          ${Note}
          <input class="form-check-input ms-2" type="checkbox" role="switch" id="MON_DYN_${Safe(
            Field.Key
          )}" data-key="${Safe(Field.Key)}" data-type="boolean" ${Val ? 'checked' : ''} />
        </div>
      </div>`
  );
}

function BuildChannelsFieldHtml(Field: MonitoringSettingField, Val: unknown) {
  // A checkbox per channel, grouped. Each box's name is filled in from the
  // group's 'names' field by RefreshMonitoringChannelPickerNames, so it follows
  // what the operator types there.
  const Groups = Array.isArray(Field.Groups) ? Field.Groups : [];
  // A single group reads a bare number as its channel (a setting saved when it
  // was a typed list of numbers).
  const Only = Groups.length === 1 ? Groups[0] : null;
  const Picked = new Set(
    (Array.isArray(Val) ? (Val as unknown[]) : []).map((V) => {
      const Text = String(V == null ? '' : V).trim();
      return Only && /^\d+$/.test(Text) ? `${Only.Prefix}:${Number(Text)}` : Text;
    })
  );
  const GroupsHtml = Groups.map((Group) => {
    const Count = Math.max(0, Math.min(256, Number(Group.Count) | 0));
    const Boxes = Array.from({ length: Count }, (_, I) => {
      const ID = `${Group.Prefix}:${I + 1}`;
      const Default = String(Group.ItemDefault || '{n}').replace(/\{n\}/g, String(I + 1));
      return `<label class="monitoring-channels-item">
            <input type="checkbox" class="form-check-input monitoring-channels-box" value="${Safe(ID)}" ${
              Picked.has(ID) ? 'checked' : ''
            } />
            <span class="monitoring-channels-number">${I + 1}</span>
            <span class="monitoring-channels-name" data-names-key="${Safe(
              Group.NamesKey || ''
            )}" data-index="${I}" data-default="${Safe(Default)}">${Safe(Default)}</span>
          </label>`;
    }).join('');
    // One group needs no heading: the field's own label says what it is.
    return `<div class="monitoring-channels-group">
          ${Only ? '' : `<div class="monitoring-channels-group-label">${Safe(Group.Label)}</div>`}
          <div class="monitoring-channels-grid">${Boxes}</div>
        </div>`;
  }).join('');
  return (
    BuildMonitoringFieldWrapOpen(Field, 'monitoring-channels-field') +
    `<div class="monitoring-channels" data-key="${Safe(Field.Key)}" data-type="channels">
        <div class="d-flex align-items-center justify-content-between mb-1">
          <label class="form-label mb-0 small text-muted">${BuildMonitoringLabelHtml(Field)}</label>
          ${BuildMonitoringNoteIconHtml(Field)}
        </div>
        ${GroupsHtml}
      </div></div>`
  );
}

function BuildNamesFieldHtml(Field: MonitoringSettingField, Val: unknown) {
  // One name box per channel. A blank box means the default, shown as its
  // placeholder, so the stored list only carries what the operator typed.
  const Count = Math.max(0, Math.min(256, Number(Field.Count) | 0));
  const Values = Array.isArray(Val) ? (Val as unknown[]) : [];
  const Template = String(Field.ItemDefault || '{n}');
  const Rows = Array.from({ length: Count }, (_, I) => {
    const Default = Template.replace(/\{n\}/g, String(I + 1));
    const Current = String(Values[I] == null ? '' : Values[I]);
    return `<label class="monitoring-names-row">
          <span class="monitoring-names-number">${I + 1}</span>
          <input type="text" class="form-control form-control-sm monitoring-names-input" maxlength="64"
            value="${Safe(Current)}" placeholder="${Safe(Default)}" aria-label="${Safe(
              `${Field.Label || Field.Key} ${I + 1}`
            )}" />
        </label>`;
  }).join('');
  return (
    BuildMonitoringFieldWrapOpen(Field, 'monitoring-names-field') +
    `<div class="monitoring-names" data-key="${Safe(Field.Key)}" data-type="names">
        <div class="d-flex align-items-center justify-content-between mb-1">
          <label class="form-label mb-0 small text-muted">${BuildMonitoringLabelHtml(Field)}</label>
          ${BuildMonitoringNoteIconHtml(Field)}
        </div>
        <div class="monitoring-names-grid">${Rows}</div>
      </div></div>`
  );
}

function BuildListFieldHtml(Field: MonitoringSettingField, Val: unknown) {
  // A multi-value chip/tag input. The container carries data-key/data-type so
  // CollectMonitoringCheckDynamicSettings() can read the chips as a string[].
  const Items: string[] = Array.isArray(Val)
    ? (Val as unknown[]).map((V) => String(V == null ? '' : V))
    : Val == null || Val === ''
      ? []
      : [String(Val)];
  const ItemType = Field.ItemType === 'number' ? 'number' : 'string';
  const Chips = Items.map((Item) => BuildMonitoringListChipHtml(Item)).join('');
  const NoteIcon = BuildMonitoringNoteIconHtml(Field);
  return (
    BuildMonitoringFieldWrapOpen(Field, 'monitoring-list-field') +
    `<div class="monitoring-list" data-key="${Safe(Field.Key)}" data-type="list" data-item-type="${Safe(
      ItemType
    )}"${Field.FromDevice ? ' data-from-device="1"' : ''}>
        <div class="d-flex align-items-center justify-content-between mb-1">
          <label class="form-label mb-0 small text-muted">${BuildMonitoringLabelHtml(Field)}</label>
          ${NoteIcon}
        </div>
        ${
          Field.FromDevice
            ? '<div class="monitoring-list-picks mb-1"><div class="text-muted small fst-italic">What the device reports appears here once the check has run.</div></div>'
            : ''
        }
        <div class="monitoring-list-chips d-flex flex-wrap gap-1 mb-1">${Chips}</div>
        <div class="input-group input-group-sm monitoring-list-add">
          <input type="${ItemType === 'number' ? 'number' : 'text'}" class="form-control monitoring-list-input"
            placeholder="Add ${Safe(Field.Label || Field.Key)}..." aria-label="Add ${Safe(
              Field.Label || Field.Key
            )}" />
          <button type="button" class="btn btn-ghost text-light monitoring-list-add-btn">Add</button>
        </div>
      </div></div>`
  );
}

function BuildInputFieldHtml(Field: MonitoringSettingField, Val: unknown) {
  const HasNote = typeof Field.Note === 'string' && Field.Note.trim().length > 0;
  // For text/number/select the icon overlays the input's right edge (centered),
  // so it never shortens the field. On selects it sits left of the caret.
  const IsSelect = Field.Type === 'select';
  const Note = BuildMonitoringNoteIconHtml(
    Field,
    `monitoring-note--overlay${IsSelect ? ' monitoring-note--select' : ''}`
  );
  let Control: string;
  if (Field.Type === 'number') {
    Control = `
      <div class="form-floating">
        <input type="number" class="form-control" id="MON_DYN_${Safe(Field.Key)}"
          data-key="${Safe(Field.Key)}" data-type="number"${Field.Required ? ' data-required="true"' : ''}
          ${typeof Field.Min === 'number' ? `min="${Field.Min}"` : ''}
          ${typeof Field.Max === 'number' ? `max="${Field.Max}"` : ''}
          value="${Safe(String(Val))}" placeholder="${Safe(Field.Label || Field.Key)}" />
        <label for="MON_DYN_${Safe(Field.Key)}">${BuildMonitoringLabelHtml(Field)}</label>
      </div>`;
  } else if (IsSelect) {
    const Options = Array.isArray(Field.Options) ? Field.Options : [];
    const OptionsHtml = Options.map((Opt) => {
      const OptLabel = typeof Opt === 'object' ? Opt.label : String(Opt);
      const OptValue = typeof Opt === 'object' ? Opt.value : String(Opt);
      const Selected = String(OptValue) === String(Val) ? 'selected' : '';
      return `<option value="${Safe(String(OptValue))}" ${Selected}>${Safe(OptLabel)}</option>`;
    }).join('');
    Control = `
      <div class="form-floating">
        <select class="form-select" id="MON_DYN_${Safe(Field.Key)}"
          data-key="${Safe(Field.Key)}" data-type="string">
          ${OptionsHtml}
        </select>
        <label for="MON_DYN_${Safe(Field.Key)}">${BuildMonitoringLabelHtml(Field)}</label>
      </div>`;
  } else {
    Control = `
      <div class="form-floating">
        <input type="text" class="form-control" id="MON_DYN_${Safe(Field.Key)}"
          data-key="${Safe(Field.Key)}" data-type="string"${Field.Required ? ' data-required="true"' : ''}
          value="${Safe(String(Val == null ? '' : Val))}" placeholder="${Safe(
            Field.Label || Field.Key
          )}" />
        <label for="MON_DYN_${Safe(Field.Key)}">${BuildMonitoringLabelHtml(Field)}</label>
      </div>`;
  }
  return BuildMonitoringFieldWrapOpen(Field, HasNote ? 'has-note' : '') + Control + Note + '</div>';
}
