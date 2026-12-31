// The settings of a bulk edit on screen: one row per field, drawn with the
// monitoring editor's field renderer, plus a line that says where the field
// stands (the values it has now, or how many targets a change reaches).
//
// The rows are drawn once and then kept in step (SyncBulkFields), so a field
// being typed in is never replaced under the cursor.
import { CollectMonitoringCheckDynamicSettings } from './monitoring-editor/method-fields';
import {
  BuildMonitoringCheckFieldHtml,
  BuildMonitoringListChipHtml,
} from './monitoring-editor/field-markup';
import {
  ChangedTargets,
  CurrentValue,
  DescribeValues,
  FieldError,
  FieldLookup,
  FieldVisible,
  SetDraftValue,
  SharedValue,
  type BulkDraft,
  type BulkField,
} from './lib/bulk-edit-fields';
import type { BulkSection } from './lib/bulk-edit-settings';
import { Safe } from './utils';

/** The entry a select shows while its targets differ. */
const DIFFERS = '__differs';

const Wrapper = (ID: string) => `.bulk-field[data-bulk-field="${ID}"]`;

/** What an untouched field whose targets differ is drawn with. */
function EmptyValue(Field: BulkField): unknown {
  return ['list', 'names', 'channels'].includes(Field.Field.Type) ? [] : '';
}

function FieldHtml(Field: BulkField, Draft: BulkDraft): string {
  const Value = CurrentValue(Field, Draft);
  // A stored null is an empty box, as it is in the monitoring editor's own form.
  const Html = BuildMonitoringCheckFieldHtml(Field.Field, Value ?? EmptyValue(Field));
  return `
    <div class="bulk-field" data-bulk-field="${Safe(Field.ID)}">
      ${Html}
      <div class="bulk-field-note">
        <span class="bulk-field-note-text"></span>
        ${
          Field.ResetLabel
            ? `<button type="button" class="bulk-field-link bulk-field-reset">${Safe(Field.ResetLabel)}</button>`
            : ''
        }
        <button type="button" class="bulk-field-link bulk-field-undo d-none">Undo</button>
      </div>
    </div>`;
}

let CollapseIDs = 0;

/** One section: its heading, its fields, and the advanced ones behind a toggle. */
export function BulkSectionHtml(Section: BulkSection, Draft: BulkDraft): string {
  const Html = (Fields: readonly BulkField[]) =>
    Fields.map((Field) => FieldHtml(Field, Draft)).join('');
  const Advanced = Section.Fields.filter((Field) => Field.Field.Advanced);
  const ID = `BULK_EDIT_ADVANCED_${++CollapseIDs}`;
  return `
    <div class="bulk-section d-grid gap-2">
      <div class="rounded-3 p-2 bg-ghost-light"><h6 class="mb-0">${Safe(Section.Title)}</h6></div>
      ${Html(Section.Fields.filter((Field) => !Field.Field.Advanced))}
      ${
        Advanced.length
          ? `<div class="bulk-advanced">
              <button type="button"
                class="btn btn-ghost monitoring-collapse-toggle d-flex align-items-center justify-content-between w-100 text-light"
                data-bs-toggle="collapse" data-bs-target="#${ID}" aria-expanded="false" aria-controls="${ID}">
                <span>Advanced</span>
                <i class="bi bi-chevron-down"></i>
              </button>
              <div class="collapse" id="${ID}"><div class="d-grid gap-2 pt-2">${Html(Advanced)}</div></div>
            </div>`
          : ''
      }
    </div>`;
}

/** Put a field back to what it is without a change. */
function ShowValue($Field: JQuery, Field: BulkField, Draft: BulkDraft): void {
  const Value = CurrentValue(Field, Draft);
  const Differs = Value === undefined;
  const $Control = $Field.find('[data-key]').first();
  switch (Field.Field.Type) {
    case 'boolean':
      $Control.prop('checked', !!Value).prop('indeterminate', Differs);
      break;
    case 'select': {
      $Control.find(`option[value="${DIFFERS}"]`).remove();
      if (Differs) $Control.prepend(new Option('Multiple values', DIFFERS));
      $Control.val(Differs ? DIFFERS : String(Value ?? ''));
      break;
    }
    case 'list':
      $Control
        .find('.monitoring-list-chips')
        .html(
          ((Value as unknown[]) || []).map((V) => BuildMonitoringListChipHtml(String(V))).join('')
        );
      break;
    case 'names':
      $Control.find('.monitoring-names-input').each(function (Index) {
        $(this).val(String(((Value as unknown[]) || [])[Index] ?? ''));
      });
      break;
    case 'channels': {
      const Picked = new Set(((Value as unknown[]) || []).map(String));
      $Control.find('.monitoring-channels-box').each(function () {
        $(this).prop('checked', Picked.has(String($(this).val())));
      });
      break;
    }
    default:
      $Control.val(String(Value ?? ''));
  }
}

function SyncNote($Field: JQuery, Field: BulkField, Draft: BulkDraft): void {
  const Touched = Draft.has(Field.ID);
  const Error = Touched ? FieldError(Field.Field, Draft.get(Field.ID)) : null;
  const Count = ChangedTargets(Field, Draft).length;
  const Shared = SharedValue(Field);
  const Text = Error
    ? `${Error}.`
    : Touched
      ? `Changed for ${Count} ${Field.Noun ?? 'target'}${Count === 1 ? '' : 's'}`
      : Shared
        ? ''
        : DescribeValues(Field);
  $Field
    .toggleClass('is-changed', Touched && !Error)
    .toggleClass('is-invalid', !!Error)
    .find('.bulk-field-note-text')
    .text([Text, Field.Hint].filter(Boolean).join(' · '));
  $Field.find('.bulk-field-undo').toggleClass('d-none', !Touched);
  // Empty everywhere already, or about to be: nothing to reset.
  const Empty = Touched ? Draft.get(Field.ID) === '' : Shared?.Value === '';
  $Field.find('.bulk-field-reset').toggleClass('d-none', Empty);
  $Field.find('[data-key]').first().toggleClass('is-invalid', !!Error);
}

/** Bring every field's line, and which fields are shown, up to date. */
export function SyncBulkFields($Root: JQuery, Fields: readonly BulkField[], Draft: BulkDraft) {
  const Lookup = FieldLookup(Fields, Draft);
  for (const Field of Fields) {
    const $Field = $Root.find(Wrapper(Field.ID));
    if (!$Field.length) continue;
    $Field.toggleClass('d-none', !FieldVisible(Field.Field, Lookup));
    SyncNote($Field, Field, Draft);
  }
  // A section, or its advanced part, with nothing to show goes with its fields.
  $Root.find('.bulk-advanced, .bulk-section').each(function () {
    const Shown = $(this).find('.bulk-field').not('.d-none').length > 0;
    $(this).toggleClass('d-none', !Shown);
  });
}

/** Fill every field in, after the panes are drawn. */
export function FillBulkFields($Root: JQuery, Fields: readonly BulkField[], Draft: BulkDraft) {
  for (const Field of Fields) {
    const $Field = $Root.find(Wrapper(Field.ID));
    if ($Field.length) ShowValue($Field, Field, Draft);
  }
}

function AddListChip($List: JQuery): void {
  const $Input = $List.find('.monitoring-list-input');
  let Value = String($Input.val() ?? '').trim();
  if (!Value) return;
  if ($List.attr('data-item-type') === 'number') {
    if (!Number.isFinite(Number(Value))) return;
    Value = String(Number(Value));
  }
  const Present = $List
    .find('[data-chip-value]')
    .toArray()
    .some((Chip) => Chip.getAttribute('data-chip-value') === Value);
  if (!Present) $List.find('.monitoring-list-chips').append(BuildMonitoringListChipHtml(Value));
  $Input.val('');
}

export interface BulkFormHost {
  Find: (ID: string) => BulkField | null;
  Draft: () => BulkDraft;
  /** A field changed: bring the window up to date. */
  Changed: () => void;
}

/** Wire the fields inside a pane container. Once: everything is delegated. */
export function BindBulkFields($Root: JQuery, Host: BulkFormHost): void {
  const FieldOf = (Element: HTMLElement) => {
    const $Field = $(Element).closest('.bulk-field');
    const Field = Host.Find(String($Field.attr('data-bulk-field') || ''));
    return Field ? { $Field, Field } : null;
  };
  const Take = (Element: HTMLElement) => {
    const Found = FieldOf(Element);
    if (!Found) return;
    const { $Field, Field } = Found;
    const Value = CollectMonitoringCheckDynamicSettings(Wrapper(Field.ID))[Field.ID];
    const Draft = Host.Draft();
    const Emptied = Field.Field.Required && (Value == null || Value === '');
    if (Value === DIFFERS || (Emptied && !SharedValue(Field))) Draft.delete(Field.ID);
    else SetDraftValue(Draft, Field, Value);
    // Once it has a value, "Multiple values" is no longer one of the choices
    // that says anything; Undo brings it back.
    if (Draft.has(Field.ID)) $Field.find(`option[value="${DIFFERS}"]`).remove();
    Host.Changed();
  };
  $Root
    .on('input.bulkEdit change.bulkEdit', '.bulk-field :input', function (this: HTMLElement) {
      // Typing in a list's own box adds nothing until Add is pressed.
      if (!$(this).is('.monitoring-list-input')) Take(this);
    })
    .on('click.bulkEdit', '.bulk-field .monitoring-list-add-btn', function (this: HTMLElement) {
      AddListChip($(this).closest('.monitoring-list'));
      Take(this);
    })
    .on('keydown.bulkEdit', '.bulk-field .monitoring-list-input', function (Event) {
      if (Event.key !== 'Enter') return;
      Event.preventDefault();
      AddListChip($(this).closest('.monitoring-list'));
      Take(this as HTMLElement);
    })
    .on('click.bulkEdit', '.bulk-field .monitoring-list-chip-remove', function (this: HTMLElement) {
      const $List = $(this).closest('.monitoring-list');
      $(this).closest('[data-chip-value]').remove();
      Take($List[0]!);
    })
    .on('click.bulkEdit', '.bulk-field-undo, .bulk-field-reset', function (this: HTMLElement) {
      const Found = FieldOf(this);
      if (!Found) return;
      const Draft = Host.Draft();
      if ($(this).is('.bulk-field-reset')) SetDraftValue(Draft, Found.Field, '');
      else Draft.delete(Found.Field.ID);
      ShowValue(Found.$Field, Found.Field, Draft);
      Host.Changed();
    });
}
