// Monitoring target editor (renderer): the multi-check editor itself.
//
// Opens the editor and wires its controls, and owns the flow between its views
// and the monitor's view modal (Back to the Checks tab, moving a check to
// another monitor). The rest of it lives alongside:
//
//   ./method-fields       schema -> form fields, validation, the info panel
//   ./network-discovery   the "scan my network" modal
//   ./failure-threshold   the failure threshold selects and the missed-checks text
//   ./check-list          the list view of the target's checks
//   ./autosave            payload building and the debounced autosave
//   ./check-view          the per-check edit view and its live status/debug panels
//
// All are re-exported below so every existing `from './monitoring-editor'`
// import keeps working unchanged.
import { closeModal, openModal } from '../lib/modal';
import { buildModalHeader } from '@showtrak/protocol/ui/modal-header';
import { HELP_PAGES } from '../lib/help-links';
import { OpenHelp } from '../help';
import type { MonitoringTargetView } from '@showtrak/protocol';
import type { MonitoringEditorStateShape } from '../state';
import {
  MonitoringEditorState,
  MonitoringMethodsCache,
  MonitoringTargets,
  __LastGroups,
  setMonitoringEditorState,
  setMonitoringEditorTargetID,
} from '../state';
import { SnapshotMonitorDraft } from '../lib/monitor-save';
import { ErrorMessage, Safe } from '../utils';
import { FormatInterval, OpenMonitoringTargetHistory } from '../monitoring';
import { CloseAllModals } from '../modals';
import { ConfirmationDialog, Notify, Wait } from '../selection-init';
import { RenderTagPicker } from '../tag-picker';
import type { TagPickerMount } from '../tag-picker';
import {
  AddMonitoringListChip,
  ApplyMonitoringConditionalVisibility,
  ApplyMonitoringMethodCapabilities,
  CollectMonitoringCheckDynamicSettings,
  EnsureMonitoringMethodsLoaded,
  FilterMonitoringListPicks,
  RenderMonitoringCheckDynamicSettings,
  SettingsForNewMethod,
  RenderMonitoringCheckInfo,
  ValidateMonitoringField,
  ValidateMonitoringRequiredFields,
  setFieldEditedHandler,
} from './method-fields';
import type { DiscoveryCheckPrefill } from './network-discovery';
import {
  GetGlobalFailureThreshold,
  LoadGlobalFailureThreshold,
  ParseFailureThreshold,
  RenderFailureThresholdSelect,
} from './failure-threshold';
import { ShowMonitoringListView } from './check-list';
import {
  BuildMonitoringPayload,
  FlushMonitoringCheckSave,
  MonitoringPayloadIsValid,
  ScheduleMonitoringAutoSave,
  SetMonitoringSaveHint,
  SyncAddCheckButtonState,
} from './autosave';
import {
  CancelMonitoringCheckStatusRun,
  CloseMonitoringCheckCollapses,
  CommitMonitoringCheckView,
  OpenMonitoringCheckView,
  RunMonitoringCheckNow,
} from './check-view';

// Re-exported so `from './monitoring-editor'` continues to resolve every symbol
// this module used to define directly.
export * from './method-fields';
export * from './network-discovery';
export {
  LoadGlobalFailureThreshold,
  ParseFailureThreshold,
  RenderFailureThresholdSelect,
  ShowMonitoringListView,
  BuildMonitoringPayload,
  MonitoringPayloadIsValid,
  ScheduleMonitoringAutoSave,
  SetMonitoringSaveHint,
  SyncAddCheckButtonState,
  CloseMonitoringCheckCollapses,
  CommitMonitoringCheckView,
  OpenMonitoringCheckView,
  RunMonitoringCheckNow,
};
export {
  DescribeMissedChecks,
  FailureThresholdLabel,
  FailureThresholdOptions,
  MAX_FAILURE_THRESHOLD,
} from './failure-threshold';
export {
  FindLiveMonitoringCheck,
  GetLiveMonitoringTarget,
  RefreshMonitoringEditorIfOpen,
  RenderMonitoringCheckList,
} from './check-list';
export { PerformMonitoringAutoSave } from './autosave';
export {
  LoadMonitoringCheckDebug,
  RefreshMonitoringCheckDebugIfOpen,
  RefreshMonitoringCheckStatus,
  RenderMonitoringCheckDebug,
  ScheduleMonitoringCheckStatusRun,
} from './check-view';

// --- Multi-check monitoring target editor ---------------------------------

// Set when the check editor was opened from a monitor's Checks tab: Back (and
// deleting the check) then return there instead of to this modal's list view.
let ReturnToMonitorView = false;

// Leave the check editor for the monitor's view modal, on its Checks tab.
//
// The check is saved first. A check that cannot be saved yet (a required
// setting is empty) would otherwise vanish silently, so the operator is asked
// before it is dropped.
async function LeaveCheckViewForMonitorView(Options: { Save: boolean }): Promise<void> {
  const State = MonitoringEditorState;
  if (!State) return;
  if (Options.Save) {
    CommitMonitoringCheckView();
    if (!MonitoringPayloadIsValid(BuildMonitoringPayload())) {
      const Discard = await ConfirmationDialog(
        'This check is missing required settings, so it has not been saved. Discard your changes to it?',
        { ConfirmLabel: 'Discard Changes' }
      );
      if (!Discard) return;
    } else {
      await FlushMonitoringCheckSave();
    }
  } else {
    await FlushMonitoringCheckSave();
  }
  // Nothing further may fire from the editor: no autosave of a discarded check,
  // no status re-probe of a view that is no longer open.
  if (State.saveTimer) clearTimeout(State.saveTimer);
  State.saveTimer = null;
  State.pendingSave = false;
  CancelMonitoringCheckStatusRun();
  State.View = 'list';
  State.EditingIndex = null;
  ReturnToMonitorView = false;
  if (State.TargetID != null) {
    await OpenMonitoringTargetHistory(Number(State.TargetID), { Tab: 'checks' });
  }
}

// --- Move a check to another monitor ----------------------------------------
//
// The picker hides the check editor and Back restores it untouched. Moving
// re-parents the saved check on the server, so it keeps its CheckID and its
// status history; the check is then dropped from this editor's working state
// so no later autosave of this monitor puts it back.

const MOVE_CHECK_MODAL = 'SHOWTRAK_MODAL_MONITORING_CHECK_MOVE';
const MONITORING_TARGET_MODAL = 'SHOWTRAK_MODAL_MONITORING_TARGET';

function MoveCheckCandidates(SourceTargetID: number) {
  const GroupTitles = new Map(__LastGroups.map((Group) => [Group.GroupID, Group.Title || '']));
  return MonitoringTargets.filter((Target) => Number(Target.TargetID) !== SourceTargetID)
    .map((Target) => ({
      TargetID: Number(Target.TargetID),
      Name: Target.Nickname || Target.Address || `Monitor ${Target.TargetID}`,
      Group: Target.GroupID == null ? 'No Group' : GroupTitles.get(Target.GroupID) || '',
      CheckCount: Array.isArray(Target.Checks) ? Target.Checks.length : 0,
    }))
    .sort((A, B) => A.Name.localeCompare(B.Name, undefined, { numeric: true }));
}

async function ReturnFromMoveCheckPicker() {
  closeModal(MOVE_CHECK_MODAL);
  await Wait(300);
  openModal(MONITORING_TARGET_MODAL);
}

async function OpenMoveCheckPicker() {
  const State = MonitoringEditorState;
  if (!State || State.View !== 'check' || State.TargetID == null) return;
  const SourceTargetID = Number(State.TargetID);

  // Only a saved check can move: the server re-parents its row.
  CommitMonitoringCheckView();
  if (!MonitoringPayloadIsValid(BuildMonitoringPayload())) {
    Notify('Fill in the required settings before moving this check.', 'error');
    return;
  }
  await FlushMonitoringCheckSave();
  const Index = State.EditingIndex;
  const Check = Index == null ? null : State.Checks[Index];
  if (!Check || Check.CheckID == null) {
    Notify('This check could not be saved, so it cannot be moved yet.', 'error');
    return;
  }
  const CheckID = Number(Check.CheckID);

  $('#MONITORING_CHECK_MOVE_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: 'Move Check',
        titleId: 'MONITORING_CHECK_MOVE_TITLE',
        onBack: () => void ReturnFromMoveCheckPicker(),
        onClose: () => closeModal(MOVE_CHECK_MODAL),
      }).$el
    );

  const Candidates = MoveCheckCandidates(SourceTargetID);
  const $List = $('#MONITORING_CHECK_MOVE_LIST').empty();
  if (!Candidates.length) {
    $List.append(
      '<div class="bg-ghost rounded p-3 text-muted text-center">There are no other monitors to move this check to.</div>'
    );
  }
  for (const Candidate of Candidates) {
    const Detail = [
      Candidate.Group,
      `${Candidate.CheckCount} ${Candidate.CheckCount === 1 ? 'check' : 'checks'}`,
    ]
      .filter(Boolean)
      .join(' · ');
    $List.append(`
      <div class="d-flex align-items-center gap-2 bg-ghost rounded p-2">
        <div class="flex-grow-1 text-start">
          <div class="text-light">${Safe(Candidate.Name)}</div>
          <small class="text-muted">${Safe(Detail)}</small>
        </div>
        <button type="button" class="btn btn-light btn-sm MONITORING_CHECK_MOVE_TO" data-target-id="${Candidate.TargetID}">
          Move
        </button>
      </div>`);
  }

  $List.off('click.move').on('click.move', '.MONITORING_CHECK_MOVE_TO', async function () {
    const ToTargetID = parseInt($(this).attr('data-target-id') || '', 10);
    if (!Number.isFinite(ToTargetID)) return;
    const Destination = Candidates.find((Candidate) => Candidate.TargetID === ToTargetID);
    $List.find('.MONITORING_CHECK_MOVE_TO').prop('disabled', true);
    let Err: string | null = null;
    try {
      [Err] = await window.API.MoveMonitoringCheck(CheckID, ToTargetID);
    } catch (e) {
      Err = ErrorMessage(e, 'Failed to move check');
    }
    if (Err) {
      $List.find('.MONITORING_CHECK_MOVE_TO').prop('disabled', false);
      Notify(Err, 'error');
      return;
    }

    // The server no longer has this check on the monitor; make sure nothing
    // here re-saves it (an autosave would insert it again as a new check).
    if (State.saveTimer) clearTimeout(State.saveTimer);
    State.saveTimer = null;
    State.pendingSave = false;
    CancelMonitoringCheckStatusRun();
    State.Checks = State.Checks.filter((Entry) => Number(Entry.CheckID) !== CheckID);
    if (State.Baseline) {
      State.Baseline.Checks = State.Baseline.Checks.filter(
        (Entry) => Number(Entry.CheckID) !== CheckID
      );
    }
    State.View = 'list';
    State.EditingIndex = null;

    closeModal(MOVE_CHECK_MODAL);
    Notify(`Check moved to ${Destination ? Destination.Name : 'another monitor'}.`, 'success');
    await Wait(300);
    if (ReturnToMonitorView) {
      ReturnToMonitorView = false;
      await OpenMonitoringTargetHistory(SourceTargetID, { Tab: 'checks' });
      return;
    }
    ShowMonitoringListView();
    openModal(MONITORING_TARGET_MODAL);
  });

  closeModal(MONITORING_TARGET_MODAL);
  await Wait(300);
  openModal(MOVE_CHECK_MODAL);
}

const MONITORING_TARGET_TAG_PICKER: TagPickerMount = {
  WrapperSelector: '#MONITORING_TARGET_TAGS_WRAPPER',
  ListSelector: '#MONITORING_TARGET_TAGS',
  Namespace: 'monitorEditorTags',
};

// What the Add Monitor flow can start from.
interface MonitoringTargetPrefill {
  Nickname?: string;
  Address?: string;
  Hostname?: string | null;
  // Checks the new monitor starts with (LAN discovery's suggestions).
  Checks?: DiscoveryCheckPrefill[];
}

/**
 * The monitor editor. An existing monitor's settings now live on the Settings
 * tab of its view modal, so with a TargetID and no `Check` this opens that tab
 * instead. `Check` opens straight into one check's edit view (by CheckID, or
 * 'new' for a blank one), and Back returns to the Checks tab. With no
 * TargetID it is the Add Monitor flow.
 */
export async function OpenMonitoringTargetEditor(
  TargetID: number | null,
  Prefill: MonitoringTargetPrefill | null = null,
  Options: { Check?: { CheckID: number } | 'new' } = {}
) {
  if (TargetID && Options.Check == null) {
    return OpenMonitoringTargetHistory(Number(TargetID), { Tab: 'settings' });
  }
  ReturnToMonitorView = Options.Check != null;
  await CloseAllModals();
  await EnsureMonitoringMethodsLoaded();
  await LoadGlobalFailureThreshold();

  const DefaultMethod = MonitoringMethodsCache[0] && MonitoringMethodsCache[0].ID;

  let Existing: MonitoringTargetView | null = null;
  if (TargetID) Existing = await window.API.GetMonitoringTarget(String(TargetID));

  setMonitoringEditorState(BuildMonitoringEditorState(Existing, Prefill, DefaultMethod));
  setMonitoringEditorTargetID(MonitoringEditorState!.TargetID);

  MountMonitoringEditorHeaders();
  FillMonitoringTargetFields(Existing);
  WireMonitoringTargetInputs();
  SyncAddCheckButtonState();
  WireMonitoringCheckList(DefaultMethod);
  WireMonitoringCheckFields();
  WireMonitoringEditorButtons();

  ShowMonitoringListView();
  if (Options.Check != null && MonitoringEditorState!.TargetID != null) {
    if (Options.Check === 'new') {
      OpenNewMonitoringCheck(DefaultMethod);
    } else {
      const CheckID = Options.Check.CheckID;
      const Index = MonitoringEditorState!.Checks.findIndex(
        (Check) => Number(Check.CheckID) === Number(CheckID)
      );
      if (Index !== -1) OpenMonitoringCheckView(Index);
    }
  }
  openModal('SHOWTRAK_MODAL_MONITORING_TARGET');

  // Prefilled discovery adds already have a name+address, so try an initial save.
  // Opening on a check saves nothing until that check is edited.
  if (Options.Check == null) ScheduleMonitoringAutoSave();
}

/** The editor's working state: an existing monitor's, or a new one from the prefill. */
function BuildMonitoringEditorState(
  Existing: MonitoringTargetView | null,
  Prefill: MonitoringTargetPrefill | null,
  DefaultMethod: string | undefined
): MonitoringEditorStateShape {
  if (Existing) {
    const State: MonitoringEditorStateShape = {
      TargetID: Existing.TargetID,
      Nickname: Existing.Nickname || '',
      Interval: Number(Existing.Interval) || 30000,
      GroupID: Existing.GroupID == null ? null : Existing.GroupID,
      FailureThreshold: Existing.FailureThreshold ?? null,
      Slug: Existing.Slug || '',
      OriginalSlug: Existing.Slug || '',
      Checks: (Existing.Checks || []).map((c) => ({
        CheckID: c.CheckID,
        Name: c.Name || '',
        Address: c.Address || '',
        Method: c.Method || DefaultMethod || '',
        Settings: c.Settings || {},
        DegradedThresholdMs: Number(c.DegradedThresholdMs) || 0,
        FailureThreshold: c.FailureThreshold ?? null,
      })),
      Baseline: null,
      View: 'list',
      EditingIndex: null,
      saveTimer: null,
      saving: false,
      pendingSave: false,
    };
    State.Baseline = SnapshotMonitorDraft(State);
    return State;
  }
  return {
    TargetID: null,
    Nickname: (Prefill && Prefill.Nickname) || '',
    Interval: 30000,
    GroupID: null,
    FailureThreshold: null,
    Slug: '',
    OriginalSlug: '',
    Checks: ((Prefill && Prefill.Checks) || []).map((Check) => ({
      Name: Check.Name,
      Address: Check.Address,
      Method: Check.Method,
      Settings: { ...Check.Settings },
      DegradedThresholdMs: 0,
      FailureThreshold: null,
    })),
    Baseline: null,
    View: 'list',
    EditingIndex: null,
    saveTimer: null,
    saving: false,
    pendingSave: false,
  };
}

function MountMonitoringEditorHeaders() {
  // The list view is the modal's top level (title + close). The per-check view
  // adds a Back that commits the check and returns to the list. Title elements
  // keep their ids so the text is still updated below and on autosave.
  $('#MONITORING_TARGET_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: 'Add Monitor',
        titleId: 'MONITORING_TARGET_MODAL_TITLE',
        onHelp: () => void OpenHelp(HELP_PAGES.MonitorEditor),
        onClose: () => closeModal('SHOWTRAK_MODAL_MONITORING_TARGET'),
      }).$el
    );
  $('#MONITORING_CHECK_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: 'Edit Check',
        titleId: 'MONITORING_CHECK_VIEW_TITLE',
        onBack: () => {
          if (ReturnToMonitorView) {
            void LeaveCheckViewForMonitorView({ Save: true });
            return;
          }
          CommitMonitoringCheckView();
          ShowMonitoringListView();
        },
        onHelp: () => void OpenHelp(HELP_PAGES.CheckEditor),
        onClose: () => closeModal('SHOWTRAK_MODAL_MONITORING_TARGET'),
      }).$el
    );
}

// The monitor's own settings, filled from the working state.
function FillMonitoringTargetFields(Existing: MonitoringTargetView | null) {
  $('#MONITORING_TARGET_MODAL_TITLE').text(Existing ? 'Edit Monitor' : 'Add Monitor');
  $('#MONITORING_TARGET_DANGER_ZONE').toggleClass('d-none', !Existing);
  // Slug is only shown for an existing target; a new target's slug is generated
  // server-side on create, then editable on the next open.
  $('#MONITORING_TARGET_SLUG_WRAPPER').toggleClass('d-none', !Existing);
  // Same rule as the slug above: a target that does not exist yet has no
  // `monitor:<TargetID>` for a tag scope to reference.
  RenderTagPicker(
    MONITORING_TARGET_TAG_PICKER,
    Existing
      ? { ScopedID: `monitor:${Existing.TargetID}`, GroupID: Existing.GroupID ?? null }
      : null
  );
  $('#MONITORING_TARGET_SLUG').val(MonitoringEditorState!.Slug);
  $('#MONITORING_TARGET_NICKNAME').val(MonitoringEditorState!.Nickname);
  $('#MONITORING_TARGET_INTERVAL').val(MonitoringEditorState!.Interval);
  $('#MONITORING_TARGET_INTERVAL_LABEL').text(FormatInterval(MonitoringEditorState!.Interval));
  RenderFailureThresholdSelect(
    '#MONITORING_TARGET_FAILURE_THRESHOLD',
    'Default',
    GetGlobalFailureThreshold(),
    MonitoringEditorState!.FailureThreshold
  );
  SetMonitoringSaveHint('', null);
}

function WireMonitoringTargetInputs() {
  // Global (target-level) inputs
  $('#MONITORING_TARGET_NICKNAME')
    .off('input.mon')
    .on('input.mon', function () {
      MonitoringEditorState!.Nickname = String($(this).val() || '');
      ScheduleMonitoringAutoSave();
    });
  $('#MONITORING_TARGET_SLUG')
    .off('input.mon')
    .on('input.mon', function () {
      MonitoringEditorState!.Slug = String($(this).val() || '');
      ScheduleMonitoringAutoSave();
    });
  $('#MONITORING_TARGET_INTERVAL')
    .off('input.mon')
    .on('input.mon', function () {
      MonitoringEditorState!.Interval = parseInt(String($(this).val() || ''), 10) || 30000;
      $('#MONITORING_TARGET_INTERVAL_LABEL').text(FormatInterval(MonitoringEditorState!.Interval));
      ScheduleMonitoringAutoSave();
    });
  $('#MONITORING_TARGET_FAILURE_THRESHOLD')
    .off('change.mon')
    .on('change.mon', function () {
      MonitoringEditorState!.FailureThreshold = ParseFailureThreshold($(this).val());
      ScheduleMonitoringAutoSave();
    });
}

function WireMonitoringCheckList(DefaultMethod: string | undefined) {
  // Add a new (blank) check and drop straight into its edit view.
  $('#MONITORING_TARGET_ADD_CHECK')
    .off('click.mon')
    .on('click.mon', function () {
      if (!MonitoringEditorState || MonitoringEditorState.TargetID == null) return;
      OpenNewMonitoringCheck(DefaultMethod);
    });

  // Check rows open the per-check edit view.
  $('#MONITORING_TARGET_CHECK_LIST')
    .off('click.mon')
    .on('click.mon', '.monitoring-check-row, .MONITORING_CHECK_EDIT', function (e) {
      e.preventDefault();
      e.stopPropagation();
      const index = parseInt($(this).attr('data-index') || '', 10);
      if (Number.isFinite(index)) OpenMonitoringCheckView(index);
    });
}

/** Append a blank check to the working state and open it in the check view. */
function OpenNewMonitoringCheck(DefaultMethod: string | undefined) {
  MonitoringEditorState!.Checks.push({
    Name: '',
    Address: '',
    Method: DefaultMethod || '',
    Settings: {},
    DegradedThresholdMs: 0,
    FailureThreshold: null,
  });
  OpenMonitoringCheckView(MonitoringEditorState!.Checks.length - 1);
}

function WireMonitoringCheckFields() {
  // Check edit view field bindings (auto-save on change).
  $('#MONITORING_CHECK_NAME, #MONITORING_CHECK_ADDRESS, #MONITORING_CHECK_DEGRADED_THRESHOLD')
    .off('input.moncheck')
    .on('input.moncheck', function () {
      CommitMonitoringCheckView();
    });
  $('#MONITORING_CHECK_FAILURE_THRESHOLD')
    .off('change.moncheck')
    .on('change.moncheck', function () {
      CommitMonitoringCheckView();
    });
  $('#MONITORING_CHECK_METHOD')
    .off('change.moncheck')
    .on('change.moncheck', function () {
      CloseMonitoringCheckCollapses();
      RenderMonitoringCheckInfo($(this).val());
      ApplyMonitoringMethodCapabilities($(this).val());
      // The working copy still has the type this one replaces.
      const Edited = MonitoringEditorState!.Checks[MonitoringEditorState!.EditingIndex ?? -1];
      RenderMonitoringCheckDynamicSettings(
        $(this).val(),
        SettingsForNewMethod(Edited?.Method, $(this).val(), CollectMonitoringCheckDynamicSettings())
      );
      CommitMonitoringCheckView();
    });
  $('#MONITORING_CHECK_DYNAMIC_SETTINGS, #MONITORING_CHECK_ADVANCED_SETTINGS')
    .off('input.moncheck change.moncheck focusout.moncheck')
    .on('input.moncheck change.moncheck', '[data-key]', function () {
      // Editing a field counts as touching it, so required validation can engage.
      if ($(this).attr('data-required') != null) $(this).addClass('mon-touched');
      // Re-evaluate conditional fields first so a toggle change reveals/hides its
      // dependent inputs before we snapshot the settings.
      ApplyMonitoringConditionalVisibility();
      ValidateMonitoringRequiredFields();
      CommitMonitoringCheckView();
    })
    // Leaving a required field marks it touched so tabbing past an empty required
    // input reveals the red outline, matching common form behaviour.
    .on('focusout.moncheck', '[data-required]', function (this: HTMLElement) {
      $(this).addClass('mon-touched');
      ValidateMonitoringField(this);
    })
    // 'list' field chip interactions: Add button, Enter to add, click × to remove.
    .on('click.moncheck', '.monitoring-list-add-btn', function () {
      AddMonitoringListChip($(this).closest('.monitoring-list'));
    })
    .on('keydown.moncheck', '.monitoring-list-input', function (e) {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      AddMonitoringListChip($(this).closest('.monitoring-list'));
    })
    // Device checklist filter: display only, so it must not reach the [data-key]
    // handler above (it would commit on every keystroke).
    .on(
      'input.moncheck change.moncheck',
      '.monitoring-list-pick-filter',
      function (this: HTMLElement, e) {
        e.stopPropagation();
        FilterMonitoringListPicks($(this));
      }
    )
    .on('click.moncheck', '.monitoring-list-chip-remove', function () {
      $(this).closest('.monitoring-list-chip').remove();
      ApplyMonitoringConditionalVisibility();
      ValidateMonitoringRequiredFields();
      CommitMonitoringCheckView();
    });
}

function WireMonitoringEditorButtons() {
  // Info-panel documentation links open in the default browser.
  $('#MONITORING_CHECK_INFO')
    .off('click.moninfo')
    .on('click.moninfo', '.MONITORING_INFO_LINK', function () {
      const Url = $(this).attr('data-url');
      if (Url) window.API.OpenExternalUrl(Url);
    });

  $('#MONITORING_CHECK_RUN_NOW')
    .off('click.moncheck')
    .on('click.moncheck', function () {
      RunMonitoringCheckNow();
    });

  $('#MONITORING_CHECK_MOVE')
    .off('click.moncheck')
    .on('click.moncheck', function () {
      void OpenMoveCheckPicker();
    });

  $('#MONITORING_CHECK_DELETE')
    .off('click.moncheck')
    .on('click.moncheck', function () {
      const index = MonitoringEditorState!.EditingIndex;
      if (index == null) return;
      MonitoringEditorState!.Checks.splice(index, 1);
      if (ReturnToMonitorView) {
        MonitoringEditorState!.EditingIndex = null;
        void LeaveCheckViewForMonitorView({ Save: false });
        return;
      }
      ShowMonitoringListView();
      ScheduleMonitoringAutoSave();
    });

  $('#MONITORING_TARGET_DELETE')
    .off('click.mon')
    .on('click.mon', async () => {
      if (MonitoringEditorState!.TargetID == null) return;
      const Confirmation = await ConfirmationDialog('Delete this monitor? This cannot be undone.', {
        ConfirmLabel: 'Delete Monitor',
      });
      if (!Confirmation) return;
      const [Err] = await window.API.DeleteMonitoringTarget(MonitoringEditorState!.TargetID);
      if (Err) return Notify(Err, 'error');
      await Notify('Monitor deleted.', 'success');
      await CloseAllModals();
    });
}

// A list-chip edit inside ./method-fields has to land in the working state
// (CommitMonitoringCheckView, in ./check-view). Registering the committer here
// (rather than method-fields importing it) is what keeps that module free of a
// back-import into the editor.
setFieldEditedHandler(CommitMonitoringCheckView);
