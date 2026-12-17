// The action editor of the Alert Rules manager: the rule's actions list, the
// full-screen editor for one action (its type and the settings fields that type
// declares), and committing what was entered back into the draft.
import {
  AlertActionEditorIsCreating,
  AlertActionTypesCache,
  AlertEditingActionIndex,
  AlertRuleDraftActions,
  AudioAssetsCache,
  setAlertActionEditorIsCreating,
  setAlertEditingActionIndex,
} from './state';
import type { AlertRuleActionView } from '@showtrak/protocol';
import { Safe } from './utils';
import { actionTypeByID } from './alert-rules-summary';

// The action editor is a full-screen view: it replaces the entire rule-editor
// body (title, scope, trigger, actions list) rather than sitting beneath it, so
// only the action being edited is visible.
export function ShowAlertRuleMainContent() {
  $('#ALERT_RULE_EDITOR_BODY').removeClass('d-none');
  $('#ALERT_ACTION_EDITOR_PANEL').addClass('d-none');
}

export function ShowAlertActionEditorPanel() {
  $('#ALERT_RULE_EDITOR_BODY').addClass('d-none');
  $('#ALERT_ACTION_EDITOR_PANEL').removeClass('d-none');
}

// True when a play-custom-audio action points at an audio asset that no longer
// exists (deleted file or unknown ID). Drives the yellow warning indicators.
export function isAudioAssetActionMissing(Action: AlertRuleActionView) {
  if (!Action || Action.Type !== 'play-custom-audio') return false;
  const AssetID = Action.Settings && Action.Settings.AssetID ? Action.Settings.AssetID : '';
  if (!AssetID) return true;
  const Asset = (AudioAssetsCache || []).find((A) => A.ID === AssetID);
  return !Asset || !!Asset.Missing;
}

export function RenderAlertActionSettingsFields(
  ActionTypeID: string,
  ExistingSettings: Record<string, unknown> = {}
) {
  const ActionType = actionTypeByID(ActionTypeID);
  if (!ActionType) {
    return '<small class="text-muted">Unknown action type.</small>';
  }

  let Html = '';
  for (const Field of ActionType.Settings || []) {
    const Key = Field.Key;
    const Type = Field.Type || 'string';
    const Value = Object.prototype.hasOwnProperty.call(ExistingSettings, Key)
      ? ExistingSettings[Key]
      : Field.Default;

    if (Field.Hidden) {
      const HiddenType = Type === 'number' ? 'number' : Type === 'boolean' ? 'boolean' : 'string';
      Html += `<input type="hidden" data-key="${Safe(Key)}" data-type="${Safe(HiddenType)}" value="${Safe(String(Value == null ? '' : Value))}" />`;
      continue;
    }

    if (Type === 'boolean') {
      Html += `
        <div class="form-check form-switch ps-0 d-flex align-items-center justify-content-between field-box p-2">
          <label class="form-check-label mb-0 ms-2" for="alert-action-${Safe(Key)}-${Math.random().toString(36).slice(2)}">${Safe(Field.Label || Key)}</label>
          <input class="form-check-input ms-2 me-2" type="checkbox" data-key="${Safe(Key)}" data-type="boolean" ${Value ? 'checked' : ''} />
        </div>
      `;
    } else if (Type === 'number') {
      Html += `
        <div class="form-floating">
          <input
            type="number"
            class="form-control"
            data-key="${Safe(Key)}"
            data-type="number"
            value="${Safe(String(Value == null ? '' : Value))}"
            ${typeof Field.Min === 'number' ? `min="${Field.Min}"` : ''}
            ${typeof Field.Max === 'number' ? `max="${Field.Max}"` : ''}
            placeholder="${Safe(Field.Label || Key)}"
          />
          <label>${Safe(Field.Label || Key)}</label>
        </div>
      `;
    } else if (Type === 'select') {
      let Options: unknown[];
      if (Field.Source === 'audio-assets') {
        let AudioOptions = (AudioAssetsCache || []).map<{ Value: unknown; Label: unknown }>(
          (Asset) => ({
            Value: Asset.ID,
            Label: Asset.Missing ? `${Asset.Label} (missing)` : Asset.Label,
          })
        );
        // Ensure a previously-selected asset still shows even if it was deleted.
        if (Value && !AudioOptions.some((Option) => String(Option.Value) === String(Value))) {
          const ExistingLabel =
            ExistingSettings && ExistingSettings.AssetLabel ? ExistingSettings.AssetLabel : Value;
          AudioOptions.unshift({ Value, Label: `${ExistingLabel} (missing)` });
        }
        if (!AudioOptions.length) {
          AudioOptions = [{ Value: '', Label: 'No audio assets (import some first)' }];
        }
        Options = AudioOptions;
      } else {
        Options = Array.isArray(Field.Options) ? Field.Options : [];
      }
      const OptionsHtml = Options.map((Option) => {
        const OptionRecord =
          Option && typeof Option === 'object'
            ? (Option as { Value?: unknown; Label?: unknown })
            : null;
        const OptionValue = OptionRecord ? OptionRecord.Value : Option;
        const OptionLabel = OptionRecord ? OptionRecord.Label || OptionRecord.Value : Option;
        const Selected = String(OptionValue) === String(Value) ? 'selected' : '';
        return `<option value="${Safe(String(OptionValue))}" ${Selected}>${Safe(String(OptionLabel))}</option>`;
      }).join('');
      let PreviewButton = '';
      if (Field.Preview === 'sound') {
        PreviewButton = `<button type="button" class="btn bg-ghost text-white" data-sound-preview title="Preview sound">
              <i class="bi bi-play"></i> Preview
            </button>`;
      } else if (Field.Preview === 'audio-asset') {
        PreviewButton = `<button type="button" class="btn bg-ghost text-white" data-audio-asset-preview title="Preview audio asset">
              <i class="bi bi-play"></i> Preview
            </button>`;
      }
      Html += `
        <div class="d-flex gap-2 align-items-stretch">
          <div class="form-floating flex-grow-1">
            <select class="form-select" data-key="${Safe(Key)}" data-type="select">${OptionsHtml}</select>
            <label>${Safe(Field.Label || Key)}</label>
          </div>
          ${PreviewButton}
        </div>
      `;
    } else {
      Html += `
        <div class="form-floating">
          <input
            type="text"
            class="form-control"
            data-key="${Safe(Key)}"
            data-type="string"
            value="${Safe(String(Value == null ? '' : Value))}"
            placeholder="${Safe(Field.Label || Key)}"
          />
          <label>${Safe(Field.Label || Key)}</label>
        </div>
      `;
    }
  }
  return Html || '<small class="text-muted">This action has no configurable settings.</small>';
}

export function RenderAlertActionTypeOptions(SelectedType: string | null = null) {
  return (AlertActionTypesCache || [])
    .map(
      (ActionType) =>
        `<option value="${Safe(ActionType.ID)}" ${ActionType.ID === SelectedType ? 'selected' : ''}>${Safe(ActionType.Name)}</option>`
    )
    .join('');
}

export function RenderAlertActionsList() {
  const $host = $('#ALERT_RULE_ACTIONS_LIST');
  if (!$host.length) return;
  if (!Array.isArray(AlertRuleDraftActions) || !AlertRuleDraftActions.length) {
    $host.html(
      '<div class="rounded bg-ghost p-2 text-muted text-center">No actions configured.</div>'
    );
    return;
  }

  let Html = '';
  AlertRuleDraftActions.forEach((Action, Index) => {
    const ActionType = actionTypeByID(Action.Type);
    const MissingAudio = isAudioAssetActionMissing(Action);
    const WarningIcon = MissingAudio
      ? '<i class="bi bi-exclamation-triangle text-warning ms-2" title="The audio file for this action is missing" aria-label="Audio file missing"></i>'
      : '';
    Html += `
      <div class="rounded bg-ghost p-2 d-grid gap-1 text-start border-0 alert-action-open" data-action-index="${Index}" role="button" tabindex="0">
        <div class="d-flex align-items-center">
          <strong>${Safe(ActionType ? ActionType.Name : Action.Type || 'Action')}</strong>${WarningIcon}
        </div>
        <i class="bi bi-chevron-right alert-action-chevron" aria-hidden="true"></i>
      </div>
    `;
  });

  $host.html(Html);

  $host
    .find('.alert-action-open')
    .off('click keydown')
    .on('click', function () {
      const Index = parseInt($(this).attr('data-action-index') || '', 10);
      if (!Number.isFinite(Index)) return;
      OpenAlertActionEditor(Index);
    })
    .on('keydown', function (Event) {
      if (Event.key !== 'Enter' && Event.key !== ' ') return;
      Event.preventDefault();
      const Index = parseInt($(this).attr('data-action-index') || '', 10);
      if (!Number.isFinite(Index)) return;
      OpenAlertActionEditor(Index);
    });
}

export function CollectActionSettingsFromEditorHost() {
  const Settings: Record<string, unknown> = {};
  $('#ALERT_ACTION_EDITOR_SETTINGS')
    .find('[data-key]')
    .each(function () {
      const Key = ($(this).attr('data-key') || '').toString();
      const Type = ($(this).attr('data-type') || 'string').toString();
      if (!Key) return;
      if (Type === 'boolean') {
        Settings[Key] = $(this).is(':checked');
      } else if (Type === 'number') {
        const Parsed = Number($(this).val());
        Settings[Key] = Number.isFinite(Parsed) ? Parsed : 0;
      } else {
        Settings[Key] = ($(this).val() || '').toString();
      }
    });
  return Settings;
}

// Commit the action editor's current type + settings into the draft at the
// index being edited. Returns false when there is nothing to commit (no action
// type selected), leaving the draft untouched.
export function CommitAlertActionFromEditor() {
  if (!Number.isFinite(AlertEditingActionIndex)) return false;
  const Type = ($('#ALERT_ACTION_EDITOR_TYPE').val() || '').toString();
  if (!Type) return false;
  AlertRuleDraftActions[AlertEditingActionIndex!] = {
    Type,
    Settings: CollectActionSettingsFromEditorHost(),
  };
  return true;
}

export function CloseAlertActionEditor() {
  // "Back to Actions" commits the in-progress settings just like Save, so filling
  // in an action and clicking back no longer silently discards it. A freshly-added
  // action with no type selected has nothing to keep, so it is removed.
  const Committed = CommitAlertActionFromEditor();
  if (!Committed && AlertActionEditorIsCreating && Number.isFinite(AlertEditingActionIndex)) {
    AlertRuleDraftActions.splice(AlertEditingActionIndex!, 1);
  }
  setAlertActionEditorIsCreating(false);
  setAlertEditingActionIndex(null);
  RenderAlertActionsList();
  ShowAlertRuleMainContent();
}

export function OpenAlertActionEditor(Index: number, IsCreating = false) {
  if (!Array.isArray(AlertRuleDraftActions) || !AlertRuleDraftActions[Index]) return;
  setAlertEditingActionIndex(Index);
  setAlertActionEditorIsCreating(!!IsCreating);
  const Action = AlertRuleDraftActions[Index];
  const TypeID = Action.Type || (AlertActionTypesCache[0] && AlertActionTypesCache[0].ID) || '';

  ShowAlertActionEditorPanel();
  $('#ALERT_ACTION_EDITOR_TITLE').text(
    AlertActionEditorIsCreating ? `Create Action #${Index + 1}` : `Edit Action #${Index + 1}`
  );
  // There is no separate save button: the back button commits the action on the
  // way out (see CloseAlertActionEditor), and the red "Delete Action" button is the
  // explicit way to remove one. The back button's label/markup is static.
  $('#ALERT_ACTION_EDITOR_TYPE').html(RenderAlertActionTypeOptions(TypeID));
  $('#ALERT_ACTION_EDITOR_SETTINGS').html(
    RenderAlertActionSettingsFields(TypeID, Action.Settings || {})
  );
}

export function AddAlertActionAndEdit() {
  const DefaultType = (AlertActionTypesCache[0] && AlertActionTypesCache[0].ID) || '';
  AlertRuleDraftActions.push({
    Type: DefaultType,
    Settings: {},
  });
  RenderAlertActionsList();
  OpenAlertActionEditor(AlertRuleDraftActions.length - 1, true);
}
