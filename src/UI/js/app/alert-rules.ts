import { ChangedFields } from './lib/changed-fields';
import { openModal, closeModal } from './lib/modal';
import { buildModalHeader } from '@showtrak/protocol/ui/modal-header';
import { HELP_PAGES } from './lib/help-links';
import { OpenHelp } from './help';
import {
  AlertActionTypesCache,
  AlertEditingActionIndex,
  AlertRuleDraftActions,
  AlertRuleEditorRuleID,
  AlertRulesCache,
  AlertScopeGroups,
  AlertScopeSelected,
  AlertTriggerSelected,
  AlertTriggerTypesCache,
  AudioAssetsCache,
  Tags,
  setAlertActionEditorIsCreating,
  setAlertActionTypesCache,
  setAlertEditingActionIndex,
  setAlertRuleDraftActions,
  setAlertRuleEditorRuleID,
  setAlertScopeGroups,
  setAlertScopeOptions,
  setAlertScopeSelected,
  setAlertTriggerSelected,
  setAlertTriggerTypesCache,
} from './state';
import type { AlertRuleScope, AlertRuleView } from '@showtrak/protocol';
import { PreviewSound } from './settings';
import { Safe } from './utils';
import { buildScopeModel, parseScopeSelection } from './lib/scope-model';
import { bindScopeButton, renderScopeButton } from './scope-picker';
import type { ScopePickerConfig } from './scope-picker';
import { CloseAllModals } from './modals';
import { ConfirmationDialog, Notify } from './selection-init';
import { LoadAudioAssets, PreviewAudioAsset } from './audio-assets';
import {
  DefaultAlertTriggerTypes,
  NormalizeAlertTriggerTypes,
  alertScopeToSelectedValues,
  buildAlertScopeModel,
  buildRuleSummary,
  triggerNamesByIDs,
} from './alert-rules-summary';
import {
  AddAlertActionAndEdit,
  CloseAlertActionEditor,
  RenderAlertActionSettingsFields,
  RenderAlertActionsList,
  ShowAlertRuleMainContent,
  isAudioAssetActionMissing,
} from './alert-rules-actions';

// The trigger catalogue and rule summaries live in ./alert-rules-summary, and
// the action editor in ./alert-rules-actions; both are exported from here as
// well.
export {
  NormalizeAlertTriggerTypes,
  DefaultAlertTriggerTypes,
  buildAlertScopeModel,
  alertClientValueToScopedID,
  resolveAlertScopeTargetValues,
  alertScopeToSelectedValues,
  summarizeAlertScopeSelection,
  actionTypeByID,
  actionTypeNameByID,
  triggerSummaryText,
  triggersSummaryText,
  summarizeActionType,
  naturalJoin,
  targetNameFromScopedID,
  scopedTargetsInfo,
  buildRuleSummary,
} from './alert-rules-summary';
export {
  ShowAlertRuleMainContent,
  ShowAlertActionEditorPanel,
  isAudioAssetActionMissing,
  RenderAlertActionSettingsFields,
  RenderAlertActionTypeOptions,
  RenderAlertActionsList,
  CollectActionSettingsFromEditorHost,
  CommitAlertActionFromEditor,
  CloseAlertActionEditor,
  OpenAlertActionEditor,
  AddAlertActionAndEdit,
} from './alert-rules-actions';

/** Concrete scope shape produced by the editor (`Groups` numeric, `Clients` string IDs). */
interface ParsedAlertScope {
  Workspace: boolean;
  Groups: number[];
  Clients: string[];
}

export async function EnsureAlertCatalogsLoaded() {
  if (!AlertTriggerTypesCache.length) {
    setAlertTriggerTypesCache(await window.API.GetAlertTriggers());
  }
  if (!AlertActionTypesCache.length) {
    setAlertActionTypesCache(await window.API.GetAlertActionTypes());
  }
}

export function ShowAlertListPanel() {
  $('#ALERT_MANAGER_LIST_PANEL').removeClass('d-none');
  $('#ALERT_MANAGER_EDITOR_PANEL').addClass('d-none');
}

export function ShowAlertEditorPanel() {
  $('#ALERT_MANAGER_LIST_PANEL').addClass('d-none');
  $('#ALERT_MANAGER_EDITOR_PANEL').removeClass('d-none');
}

// The Alert Rules target picker is one instance of the shared scope picker (see
// ./scope-picker). It shows every entity kind (clients, monitors, per-check,
// dummies) plus tags, and stores its flat selection in the AlertScopeSelected
// global. The script-whitelist and tag-membership editors are further instances
// with different options.
const AlertScopeConfig: ScopePickerConfig = {
  ButtonSelector: '#ALERT_SCOPE_TOGGLE',
  Namespace: 'alertScope',
  Title: 'Alert Targets',
  Placeholder: 'Select targets',
  Hint: 'The rule fires for anything covered here. Groups and tags are resolved when the event happens, so machines added to them later are covered too.',
  GetSelected: () => AlertScopeSelected,
  SetSelected: (values) => setAlertScopeSelected(values),
  GetTags: () => Tags,
  BuildModel: () => buildScopeModel({ Groups: AlertScopeGroups, Tags }),
  ToggleRender: 'html',
};

export function ParseAlertScopeSelection(): ParsedAlertScope {
  return parseScopeSelection(AlertScopeSelected);
}

export function CloseAlertTriggerDropdown() {
  $('#ALERT_RULE_TRIGGER_MENU').addClass('d-none');
}

// Render the trigger multiselect toggle text + checkbox menu from the current
// AlertTriggerSelected state, offering every trigger in the catalog.
export function RenderAlertTriggerDropdown() {
  const Selected = new Set(NormalizeAlertTriggerTypes(AlertTriggerSelected));
  const SelectedNames = triggerNamesByIDs(Array.from(Selected));
  let ToggleText: string;
  if (!SelectedNames.length) ToggleText = 'Select triggers';
  else if (SelectedNames.length === 1)
    ToggleText = SelectedNames[0]!; // length === 1
  else ToggleText = `${SelectedNames[0]} +${SelectedNames.length - 1}`;

  $('#ALERT_RULE_TRIGGER_TOGGLE').html(
    `<span>${Safe(ToggleText)}</span><i class="bi bi-chevron-down ms-2" aria-hidden="true"></i>`
  );

  // Grouped by category: the catalog is long enough that a flat list is a
  // scroll hunt. The catalog arrives ordered by category, so first appearance
  // gives the group order and catalog order is kept within each group.
  const Groups = new Map<string, string[]>();
  for (const T of AlertTriggerTypesCache || []) {
    const ID = `${T.ID || ''}`.toUpperCase();
    if (!ID) continue;
    const Title = T.Category || 'Other';
    const Checked = Selected.has(ID) ? 'checked' : '';
    const Html = `
        <label class="alert-multiselect-option">
          <input type="checkbox" value="${Safe(ID)}" ${Checked} />
          <span>${Safe(T.Name)}</span>
        </label>
      `;
    Groups.set(Title, (Groups.get(Title) || []).concat(Html));
  }
  const OptionsHtml = Array.from(Groups.keys())
    .map(
      (Title) =>
        `<div class="alert-multiselect-heading">${Safe(Title)}</div>${Groups.get(Title)!.join('')}`
    )
    .join('');

  $('#ALERT_RULE_TRIGGER_MENU').html(
    OptionsHtml || '<div class="text-muted text-sm p-2">No triggers available.</div>'
  );
}

export function BindAlertTriggerDropdown() {
  $('#ALERT_RULE_TRIGGER_TOGGLE')
    .off('click.alertTrigger')
    .on('click.alertTrigger', function (Event) {
      Event.preventDefault();
      Event.stopPropagation();
      const $menu = $('#ALERT_RULE_TRIGGER_MENU');
      $menu.toggleClass('d-none');
    });

  $('#ALERT_RULE_TRIGGER_MENU')
    .off('change.alertTrigger')
    .on('change.alertTrigger', 'input[type="checkbox"]', function () {
      const Value = `${$(this).val() || ''}`.toUpperCase();
      const Checked = $(this).is(':checked');
      const Next = new Set(NormalizeAlertTriggerTypes(AlertTriggerSelected));
      if (Checked) Next.add(Value);
      else Next.delete(Value);
      setAlertTriggerSelected(NormalizeAlertTriggerTypes(Array.from(Next)));
      RenderAlertTriggerDropdown();
      $('#ALERT_RULE_TRIGGER_MENU').removeClass('d-none');
    });

  $(document)
    .off('mousedown.alertTrigger touchstart.alertTrigger')
    .on('mousedown.alertTrigger touchstart.alertTrigger', function (Event) {
      const Inside = $(Event.target).closest('#ALERT_RULE_TRIGGER_DROPDOWN').length > 0;
      if (!Inside) CloseAlertTriggerDropdown();
    });
}

export function RenderScopeDropdowns() {
  renderScopeButton(AlertScopeConfig);
}

export function BindScopeDropdownHandlers() {
  bindScopeButton(AlertScopeConfig);
}

export function RenderAlertRuleTriggerConfig(
  TriggerType: unknown,
  _Config: Record<string, unknown> = {}
) {
  const $host = $('#ALERT_RULE_TRIGGER_CONFIG');
  if (!$host.length) return;

  $host.empty().addClass('d-none');
}

export function CollectAlertTriggerConfig() {
  return {};
}

export async function PopulateAlertScopeOptions(Rule: AlertRuleView | null = null) {
  let Groups = await window.API.GetAllGroups();
  if (!Array.isArray(Groups)) Groups = [];
  setAlertScopeGroups(Groups);
  setAlertScopeOptions(buildAlertScopeModel());

  const Scope: AlertRuleScope =
    Rule && Rule.Scope ? Rule.Scope : { Workspace: false, Groups: [], Clients: [] };
  setAlertScopeSelected(alertScopeToSelectedValues(Scope));
  RenderScopeDropdowns();
}

export function ResetAlertRuleEditor() {
  setAlertRuleEditorRuleID(null);
  setAlertEditingActionIndex(null);
  setAlertActionEditorIsCreating(false);
  setAlertRuleDraftActions([]);
  $('#ALERT_RULE_EDITOR_TITLE').text('Create Alert Rule');
  $('#ALERT_RULE_TITLE').val('');
  $('#ALERT_RULE_DELETE').addClass('d-none');
  setAlertScopeSelected([]);
  RenderScopeDropdowns();

  const DefaultTriggers = DefaultAlertTriggerTypes();
  setAlertTriggerSelected(DefaultTriggers);
  RenderAlertTriggerDropdown();
  RenderAlertRuleTriggerConfig(DefaultTriggers[0], {});

  RenderAlertActionsList();
  ShowAlertRuleMainContent();
}

// The rule as the editor was filled with it: leaving the editor saves only what
// was changed in it, and nothing when nothing was.
let AlertRuleBaseline: ReturnType<typeof BuildAlertRulePayloadFromEditor> | null = null;

export function OpenAlertRuleEditor(Rule: AlertRuleView | null) {
  if (!Rule) {
    ResetAlertRuleEditor();
    return;
  }

  setAlertRuleEditorRuleID(Rule.RuleID);
  setAlertEditingActionIndex(null);
  setAlertActionEditorIsCreating(false);
  $('#ALERT_RULE_EDITOR_TITLE').text(`Edit Rule #${Rule.RuleID}`);
  $('#ALERT_RULE_TITLE').val(Rule.Title || '');
  $('#ALERT_RULE_DELETE').removeClass('d-none');

  setAlertScopeSelected(
    alertScopeToSelectedValues(Rule.Scope || { Workspace: false, Groups: [], Clients: [] })
  );
  PopulateAlertScopeOptions(Rule);

  const TriggerTypes = NormalizeAlertTriggerTypes(Rule.TriggerTypes);
  setAlertTriggerSelected(TriggerTypes.length ? TriggerTypes : DefaultAlertTriggerTypes());
  RenderAlertTriggerDropdown();
  RenderAlertRuleTriggerConfig(AlertTriggerSelected[0], Rule.TriggerConfig || {});

  const Actions = Array.isArray(Rule.Actions) ? Rule.Actions : [];
  setAlertRuleDraftActions(
    Actions.map((Action) => ({
      Type: Action.Type,
      Settings: Action.Settings || {},
    }))
  );
  RenderAlertActionsList();
  AlertRuleBaseline = JSON.parse(
    JSON.stringify(BuildAlertRulePayloadFromEditor())
  ) as typeof AlertRuleBaseline;
  ShowAlertRuleMainContent();
  ShowAlertEditorPanel();
}

export function RenderAlertRuleManagerList() {
  const $host = $('#ALERT_RULE_MANAGER_LIST');
  if (!$host.length) return;
  if (!AlertRulesCache.length) {
    $host.html(
      '<div class="rounded bg-ghost p-2 text-center text-muted">No alert rules yet.</div>'
    );
    return;
  }

  let Html = '';
  for (const Rule of AlertRulesCache) {
    const Summary = buildRuleSummary(Rule);
    const HasMissingAudio = (Array.isArray(Rule.Actions) ? Rule.Actions : []).some((Action) =>
      isAudioAssetActionMissing(Action)
    );
    const WarningIcon = HasMissingAudio
      ? '<i class="bi bi-exclamation-triangle text-warning ms-2" title="An audio file used by this alert is missing" aria-label="Audio file missing"></i>'
      : '';
    Html += `
      <div class="rounded bg-ghost p-2 d-grid gap-1 text-start border-0 alert-rule-open" data-ruleid="${Rule.RuleID}" role="button" tabindex="0">
        <div class="d-flex justify-content-between align-items-center gap-2">
          <strong>${Safe(Rule.Title || `Rule ${Rule.RuleID}`)}${WarningIcon}</strong>
        </div>
        <small class="text-muted">${Safe(Summary)}</small>
        <i class="bi bi-chevron-right alert-rule-chevron" aria-hidden="true"></i>
      </div>
    `;
  }

  $host.html(Html);

  $host
    .find('.alert-rule-open')
    .off('click')
    .on('click', function () {
      const RuleID = parseInt($(this).attr('data-ruleid') || '', 10);
      if (!Number.isFinite(RuleID)) return;
      const Rule = AlertRulesCache.find((R) => R.RuleID === RuleID);
      if (Rule) OpenAlertRuleEditor(Rule);
    });
}

export function BuildAlertRulePayloadFromEditor() {
  const Title = ($('#ALERT_RULE_TITLE').val() || '').toString().trim();
  const TriggerTypes = NormalizeAlertTriggerTypes(AlertTriggerSelected);
  const Scope = ParseAlertScopeSelection();

  return {
    Title,
    Scope,
    TriggerTypes,
    TriggerConfig: CollectAlertTriggerConfig(),
    Actions: AlertRuleDraftActions,
    Enabled: true,
  };
}

// The rule editor has no explicit save button: leaving it (Back) persists the
// current draft automatically. A brand-new rule the user never filled in is
// discarded, and an incomplete rule is left unsaved with an explanation rather
// than blocking navigation. The rules list refreshes itself via the server's
// SetFullAlertRuleList push, so no manual re-render is needed here.
export async function AutoSaveAlertRuleFromEditor() {
  const Payload = BuildAlertRulePayloadFromEditor();
  const IsExisting = !!AlertRuleEditorRuleID;
  const HasContent =
    !!Payload.Title || (Array.isArray(Payload.Actions) && Payload.Actions.length > 0);

  // Nothing entered for a new rule; don't create an empty record.
  if (!IsExisting && !HasContent) return;

  const Problem = !Payload.Title
    ? 'Rule not saved: a title is required'
    : !Array.isArray(Payload.TriggerTypes) || !Payload.TriggerTypes.length
      ? 'Rule not saved: select at least one trigger'
      : !Array.isArray(Payload.Actions) || !Payload.Actions.length
        ? 'Rule not saved: add at least one action'
        : null;

  if (Problem) {
    Notify(Problem, 'error', 3000);
    return;
  }

  if (IsExisting) {
    // The triggers and their settings are one choice.
    const Changes = AlertRuleBaseline
      ? ChangedFields(AlertRuleBaseline, Payload, [['TriggerTypes', 'TriggerConfig']])
      : Payload;
    if (!Object.keys(Changes).length) return;
    const [Err] = await window.API.UpdateAlertRule(String(AlertRuleEditorRuleID), Changes);
    if (Err) return Notify(Err, 'error');
    Notify('Alert rule saved.', 'success', 1200);
  } else {
    const [Err] = await window.API.CreateAlertRule(Payload);
    if (Err) return Notify(Err, 'error');
    Notify('Alert rule created.', 'success', 1200);
  }
}

// Leaving the rule editor (Back) autosaves the draft and returns to the list;
// see AutoSaveAlertRuleFromEditor for why there is no explicit save button.
export async function BackToAlertRuleList() {
  await AutoSaveAlertRuleFromEditor();
  ShowAlertListPanel();
  setAlertActionEditorIsCreating(false);
  setAlertEditingActionIndex(null);
  ShowAlertRuleMainContent();
}

// The header close (X) dismisses the whole modal. Whatever panel is showing, the
// in-progress work is committed first: an open action editor commits its action,
// then the rule autosaves, matching the Back-button semantics.
export async function CloseAlertRuleManagerFromEditor() {
  if (!$('#ALERT_ACTION_EDITOR_PANEL').hasClass('d-none')) {
    CloseAlertActionEditor();
  }
  await AutoSaveAlertRuleFromEditor();
  closeModal('SHOWTRAK_MODAL_ALERT_MANAGER');
}

// Both editor panels share the standard modal titlebar (back + title + close).
// The title elements keep their historical ids so the rest of this file can
// still update them with $('#...TITLE').text(...).
export function RenderAlertModalHeaders() {
  // Top-level list panel: title + close (the New Alert / Audio Assets buttons
  // sit in the toolbar row beneath this header).
  $('#ALERT_MANAGER_LIST_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: 'Alerts',
        onHelp: () => void OpenHelp(HELP_PAGES.AlertRules),
        onClose: () => closeModal('SHOWTRAK_MODAL_ALERT_MANAGER'),
      }).$el
    );

  $('#ALERT_RULE_EDITOR_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: 'Create Alert Rule',
        titleId: 'ALERT_RULE_EDITOR_TITLE',
        onBack: () => {
          void BackToAlertRuleList();
        },
        onHelp: () => void OpenHelp(HELP_PAGES.AlertRuleEditor),
        onClose: () => {
          void CloseAlertRuleManagerFromEditor();
        },
      }).$el
    );

  $('#ALERT_ACTION_EDITOR_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: 'Edit Action',
        titleId: 'ALERT_ACTION_EDITOR_TITLE',
        backLabel: 'Back',
        onBack: () => CloseAlertActionEditor(),
        onHelp: () => void OpenHelp(HELP_PAGES.AlertActionEditor),
        onClose: () => {
          void CloseAlertRuleManagerFromEditor();
        },
      }).$el
    );
}

// A click beside the modal, or Escape. The list closes as any other modal does; the
// rule editor stays, because only its own buttons save the rule.
export function BindAlertManagerDismissal() {
  $('#SHOWTRAK_MODAL_ALERT_MANAGER')
    .off('hidePrevented.bs.modal.alertRule')
    .on('hidePrevented.bs.modal.alertRule', (Event) => {
      if (!$('#ALERT_MANAGER_EDITOR_PANEL').hasClass('d-none')) return;
      Event.preventDefault();
      closeModal('SHOWTRAK_MODAL_ALERT_MANAGER');
    });
}

export async function OpenAlertRuleManager() {
  await CloseAllModals();
  await EnsureAlertCatalogsLoaded();
  await LoadAudioAssets();
  await PopulateAlertScopeOptions();

  RenderAlertModalHeaders();
  BindAlertManagerDismissal();
  BindScopeDropdownHandlers();
  BindAlertTriggerDropdown();
  ResetAlertRuleEditor();
  RenderAlertRuleManagerList();
  ShowAlertListPanel();

  $('#ALERT_RULE_CREATE_BUTTON')
    .off('click.alertRule')
    .on('click.alertRule', () => {
      ResetAlertRuleEditor();
      ShowAlertEditorPanel();
    });

  $('#ALERT_RULE_ADD_ACTION')
    .off('click.alertRule')
    .on('click.alertRule', () => {
      AddAlertActionAndEdit();
    });

  $('#ALERT_ACTION_EDITOR_TYPE')
    .off('change.alertRule')
    .on('change.alertRule', function () {
      const TypeID = ($(this).val() || '').toString();
      const Existing =
        Number.isFinite(AlertEditingActionIndex) && AlertRuleDraftActions[AlertEditingActionIndex!]
          ? AlertRuleDraftActions[AlertEditingActionIndex!]!.Settings || {} // truthiness checked above
          : {};
      $('#ALERT_ACTION_EDITOR_SETTINGS').html(RenderAlertActionSettingsFields(TypeID, Existing));
    });

  $('#ALERT_ACTION_EDITOR_SETTINGS')
    .off('click.alertSoundPreview')
    .on('click.alertSoundPreview', '[data-sound-preview]', function (Event) {
      Event.preventDefault();
      const SoundName = (
        $('#ALERT_ACTION_EDITOR_SETTINGS [data-key="Sound"]').val() || 'Notification'
      ).toString();
      PreviewSound(SoundName);
    });

  $('#ALERT_ACTION_EDITOR_SETTINGS')
    .off('click.alertAudioPreview')
    .on('click.alertAudioPreview', '[data-audio-asset-preview]', function (Event) {
      Event.preventDefault();
      const AssetID = (
        $('#ALERT_ACTION_EDITOR_SETTINGS [data-key="AssetID"]').val() || ''
      ).toString();
      if (!AssetID) return Notify('Please choose an audio asset.', 'error');
      PreviewAudioAsset(AssetID);
    });

  // Keep the hidden AssetLabel in sync so a friendly name survives even if the
  // asset is later deleted (used for the missing-asset warning text).
  $('#ALERT_ACTION_EDITOR_SETTINGS')
    .off('change.alertAudioAsset')
    .on('change.alertAudioAsset', '[data-key="AssetID"]', function (this: HTMLElement) {
      const AssetID = ($(this).val() || '').toString();
      const Asset = (AudioAssetsCache || []).find((A) => A.ID === AssetID);
      $('#ALERT_ACTION_EDITOR_SETTINGS [data-key="AssetLabel"]').val(Asset ? Asset.Label : '');
    });

  $('#ALERT_ACTION_EDITOR_DELETE')
    .off('click.alertRule')
    .on('click.alertRule', () => {
      if (!Number.isFinite(AlertEditingActionIndex)) return;
      AlertRuleDraftActions.splice(AlertEditingActionIndex!, 1);
      setAlertActionEditorIsCreating(false);
      RenderAlertActionsList();
      setAlertEditingActionIndex(null);
      ShowAlertRuleMainContent();
    });

  $('#ALERT_RULE_DELETE')
    .off('click.alertRule')
    .on('click.alertRule', async () => {
      if (!AlertRuleEditorRuleID) return;
      const Confirmed = await ConfirmationDialog('Delete this alert rule? This cannot be undone.', {
        ConfirmLabel: 'Delete Alert Rule',
      });
      if (!Confirmed) return;
      const [Err] = await window.API.DeleteAlertRule(String(AlertRuleEditorRuleID));
      if (Err) return Notify(Err, 'error');
      Notify('Alert rule deleted.', 'success', 1500);
      ResetAlertRuleEditor();
      ShowAlertListPanel();
    });

  openModal('SHOWTRAK_MODAL_ALERT_MANAGER');
}

export async function OpenCreateAlertRuleEditor() {
  await OpenAlertRuleManager();
  ResetAlertRuleEditor();
  ShowAlertEditorPanel();
}
