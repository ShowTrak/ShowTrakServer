// A monitor's Settings and Checks tabs: its view modal doubling as its editor,
// the same way a ShowTrak Client's Info tab does (client-info-edit.ts).
//
// Show mode renders the slug, name, check interval, failures before offline and
// tags (Settings) and the checks (Checks) read-only. Edit mode makes them
// editable in place, flipping live when the mode changes, and adds Delete
// Monitor to Settings, and to Checks dragging checks into a new order, opening a
// check's edit view and Add Check.
//
// There is no Save button: each field saves as it is changed, a text box on Enter
// or when it is left (lib/autosave-form.ts); tags apply as they are clicked. A check
// itself is still edited in the monitor editor's check view, whose Back returns
// here.
import type { MonitoringCheckView, MonitoringTargetView } from '@showtrak/protocol';
import { AppMode, Capabilities, MonitoringMethodsCache, MonitoringTargets } from './state';
import { ErrorMessage, Safe } from './utils';
import { ConfirmationDialog, Notify } from './selection-init';
import { ClearTagPicker, RenderReadOnlyTagChips, RenderTagPicker } from './tag-picker';
import type { TagPickerMount } from './tag-picker';
import { CloseAllModals } from './modals';
import { BindAutosaveFields, ClearFieldErrors, ShowFieldError } from './autosave-fields';
import { CreateAutosaveForm } from './lib/autosave-form';
import type { AutosaveForm, FormValues } from './lib/autosave-form';
import { FormatInterval } from './lib/monitor-format';
import { IsClientInfoEditable } from './lib/client-info-edit';
import {
  BuildMonitorUpdatePayload,
  ChangedMonitorSettings,
  CheckOrderChanged,
  MonitorFormValues,
  ParseMonitorInterval,
  ReorderChecks,
} from './lib/monitor-settings';

type MonitoringEditorModule = typeof import('./monitoring-editor');

const MODAL_ID = 'SHOWTRAK_CLIENT_INFO';
// Shared with client-info-edit.ts: whichever entity is mounted owns it.
const EDITING_CLASS = 'is-editing';
const SETTINGS_PANE = '#MONITOR_INFO_SETTINGS_SECTION';

const MONITOR_INFO_TAG_PICKER: TagPickerMount = {
  WrapperSelector: '#MONITOR_INFO_TAG_PICKER_WRAPPER',
  ListSelector: '#MONITOR_INFO_TAG_PICKER',
  Namespace: 'monitorInfoTags',
  // Scoped as `monitor:<TargetID>`. Settings autosave, so nothing is left unsaved.
  ReturnTo: async (ScopedID) => {
    const { OpenMonitoringTargetHistory } = await import('./monitoring-history-modal');
    await OpenMonitoringTargetHistory(Number(ScopedID.replace(/^monitor:/, '')), {
      Tab: 'settings',
    });
  },
};

interface MountedMonitor {
  TargetID: number;
  Target: MonitoringTargetView;
  /** The server-wide failure threshold a monitor with no override inherits. */
  GlobalThreshold: number;
}

let Mounted: MountedMonitor | null = null;
let Editing = false;
let Bound = false;
let MountToken = 0;
let Autosave: AutosaveForm | null = null;
// The check row being dragged; live pushes leave the list alone meanwhile.
let DraggedRow: HTMLElement | null = null;
// The editor module is loaded on first use: importing it statically would pull
// the whole check editor into everything that imports the view modal.
let Editor: MonitoringEditorModule | null = null;

async function LoadEditor(): Promise<MonitoringEditorModule> {
  if (!Editor) Editor = await import('./monitoring-editor');
  return Editor;
}

function CanEdit(): boolean {
  return (
    !!Mounted &&
    IsClientInfoEditable({
      AppMode,
      CanManage: Capabilities.canManageMonitoring,
      Kind: 'target',
    })
  );
}

function LiveTarget(TargetID: number): MonitoringTargetView | null {
  return MonitoringTargets.find((Target) => Number(Target.TargetID) === Number(TargetID)) || null;
}

// --- Mounting ----------------------------------------------------------------

/** Take over the view modal's Settings and Checks tabs for this monitor. */
export async function MountMonitorInfoEditor(TargetID: number): Promise<void> {
  EnsureBound();
  const Token = ++MountToken;
  const Target = LiveTarget(TargetID);
  if (!Target) return;
  const Module = await LoadEditor();
  const GlobalThreshold = await Module.LoadGlobalFailureThreshold();
  if (Token !== MountToken) return;

  Mounted = { TargetID: Number(TargetID), Target, GlobalThreshold };
  Autosave = CreateMonitorAutosave(Mounted.TargetID);
  Editing = CanEdit();
  $(`#${MODAL_ID}`).toggleClass(EDITING_CLASS, Editing);
  PopulateFields();
  RenderReadOnlyFields();
  RenderTags();
  RenderCheckList();
}

/** Forget the mounted monitor, saving a box still being typed in. */
export function UnmountMonitorInfoEditor(): void {
  if (!Mounted) return;
  void Autosave?.Leave();
  Autosave = null;
  MountToken++;
  ClearTagPicker();
  Mounted = null;
  Editing = false;
  DraggedRow = null;
  $(`#${MODAL_ID}`).removeClass(EDITING_CLASS);
}

/** Re-evaluate Show/Edit on a mode change; the tab flips in place. */
export function ApplyMonitorInfoEditMode(): void {
  if (!Mounted) return;
  const Next = CanEdit();
  if (Next === Editing) return;
  if (!Next) void Autosave?.Leave();
  Editing = Next;
  $(`#${MODAL_ID}`).toggleClass(EDITING_CLASS, Editing);
  PopulateFields();
  RenderReadOnlyFields();
  RenderTags();
  RenderCheckList();
}

/** A fresh copy of a monitor (live push). Never touches a field being edited. */
export function RefreshMonitorInfoEditor(Target: MonitoringTargetView): void {
  if (!Mounted || Number(Target.TargetID) !== Mounted.TargetID) return;
  Mounted.Target = Target;
  if (!Editing) PopulateFields();
  RenderReadOnlyFields();
  if (!Editing) RenderTags();
  if (!DraggedRow) RenderCheckList();
}

/** After a tag push: the read-only chips (the picker redraws itself). */
export function RefreshMonitorInfoTags(): void {
  if (Mounted && !Editing) RenderTags();
}

function EnsureBound(): void {
  if (Bound) return;
  Bound = true;
  const $Modal = $(`#${MODAL_ID}`);

  // `hide`, not `hidden`, for the reason given in client-info-edit.ts.
  $Modal.on('hide.bs.modal.monitorInfoEdit', (Event) => {
    if (Event.target === $Modal[0]) UnmountMonitorInfoEditor();
  });

  $('#MONITOR_INFO_INTERVAL').on('input', function () {
    $('#MONITOR_INFO_INTERVAL_LABEL').text(FormatInterval(ParseMonitorInterval($(this).val())));
  });
  BindAutosaveFields(SETTINGS_PANE, '.mi-draft', 'monitorInfoEdit', () => Autosave);

  const $List = $('#MONITOR_INFO_CHECK_LIST');
  $List.on('click', '.monitor-settings-check', function (this: HTMLElement) {
    if (!Editing || DraggedRow) return;
    const CheckID = Number(this.getAttribute('data-checkid'));
    if (Number.isFinite(CheckID)) void OpenCheck({ CheckID });
  });
  $List.on('keydown', '.monitor-settings-check', function (this: HTMLElement, Event) {
    if (!Editing || (Event.key !== 'Enter' && Event.key !== ' ')) return;
    Event.preventDefault();
    const CheckID = Number(this.getAttribute('data-checkid'));
    if (Number.isFinite(CheckID)) void OpenCheck({ CheckID });
  });
  BindCheckDragging($List);

  $('#MONITOR_INFO_ADD_CHECK').on('click', () => {
    if (Editing) void OpenCheck('new');
  });
  $('#MONITOR_INFO_DELETE').on('click', () => void DeleteMonitor());
}

// --- Fields ------------------------------------------------------------------

function PopulateFields(): void {
  if (!Mounted || !Editor) return;
  const { Target, GlobalThreshold } = Mounted;
  $('#MONITOR_INFO_SLUG, #MONITOR_INFO_NICKNAME')
    .prop('disabled', !Editing)
    .toggleClass('disabled', !Editing);
  Editor.RenderFailureThresholdSelect(
    '#MONITOR_INFO_FAILURE_THRESHOLD',
    'Default',
    GlobalThreshold,
    Target.FailureThreshold ?? null
  );
  WriteFields(MonitorFormValues(Target));
  Autosave?.Reset();
}

function RenderReadOnlyFields(): void {
  if (!Mounted || !Editor) return;
  const { Target, GlobalThreshold } = Mounted;
  $('#MONITOR_INFO_INTERVAL_VIEW').val(FormatInterval(ParseMonitorInterval(Target.Interval)));
  $('#MONITOR_INFO_FAILURE_THRESHOLD_VIEW').val(
    Target.FailureThreshold == null
      ? `Default (${Editor.FailureThresholdLabel(GlobalThreshold)})`
      : Editor.FailureThresholdLabel(Target.FailureThreshold)
  );
}

const FIELD_CONTROLS = {
  Nickname: '#MONITOR_INFO_NICKNAME',
  Slug: '#MONITOR_INFO_SLUG',
  Interval: '#MONITOR_INFO_INTERVAL',
  FailureThreshold: '#MONITOR_INFO_FAILURE_THRESHOLD',
} as const;

function ReadFields(): FormValues {
  return Object.fromEntries(
    Object.entries(FIELD_CONTROLS).map(([Name, Selector]) => [
      Name,
      String($(Selector).val() ?? ''),
    ])
  );
}

function WriteFields(Values: FormValues): void {
  for (const [Name, Value] of Object.entries(Values)) {
    $(FIELD_CONTROLS[Name as keyof typeof FIELD_CONTROLS]).val(Value);
  }
  if ('Interval' in Values) {
    $('#MONITOR_INFO_INTERVAL_LABEL').text(FormatInterval(ParseMonitorInterval(Values.Interval)));
  }
}

// --- Saving ------------------------------------------------------------------

function CreateMonitorAutosave(TargetID: number): AutosaveForm {
  const IsMounted = () => !!Mounted && Mounted.TargetID === TargetID;
  const EditsOf = (Values: FormValues) => ({
    Nickname: Values.Nickname || '',
    Slug: Values.Slug || '',
    Interval: ParseMonitorInterval(Values.Interval),
    FailureThreshold: Editor!.ParseFailureThreshold(Values.FailureThreshold),
  });
  return CreateAutosaveForm(
    {
      IsMounted,
      IsEditing: () => Editing,
      Read: ReadFields,
      Write: WriteFields,
      Changes(Before, After) {
        const Edits = EditsOf(After);
        const Whole = BuildMonitorUpdatePayload({ GroupID: null, Slug: null }, Edits);
        if (!Whole) return { Payload: null, Error: 'A monitor needs a name.' };
        // Only what changed: a setting changed elsewhere meanwhile is left alone.
        return { Payload: { ...ChangedMonitorSettings(Whole, EditsOf(Before), Edits, false) } };
      },
      async Send(Payload) {
        const [Err] = await window.API.UpdateMonitoringTarget(TargetID, Payload);
        return Err ? String(Err) : null;
      },
      async Reload() {
        const Fresh = await window.API.GetMonitoringTarget(String(TargetID));
        if (!Fresh || !IsMounted()) return null;
        // The live copy has what the stored one lacks: the state of each check.
        Mounted!.Target = {
          ...Mounted!.Target,
          Slug: Fresh.Slug,
          Nickname: Fresh.Nickname,
          Interval: Fresh.Interval,
          FailureThreshold: Fresh.FailureThreshold,
        };
        RenderReadOnlyFields();
        return MonitorFormValues(Fresh);
      },
      Refill: PopulateFields,
      ShowError: (Name, Message) =>
        ShowFieldError(FIELD_CONTROLS[Name as keyof typeof FIELD_CONTROLS], Message),
      ClearErrors: () => ClearFieldErrors(SETTINGS_PANE),
      ReportError: (Message) => void Notify(Message, 'error'),
    },
    (Err) => ErrorMessage(Err, 'Failed to save')
  );
}

// After the fields saved ahead of it, never before: both rewrite the monitor.
function SaveCheckOrder(Order: number[]): void {
  if (!Mounted || !Autosave) return;
  const { TargetID } = Mounted;
  void Autosave.Queue(async () => {
    // The full monitor, not the cached list entry: a new order sends every check,
    // with all of its settings, or the save would delete or blank it.
    const Full = await window.API.GetMonitoringTarget(String(TargetID));
    if (!Full) return null;
    const Whole = BuildMonitorUpdatePayload(Full, { ...Full, Slug: '' }, Order);
    if (!Whole) return null;
    const [Err] = await window.API.UpdateMonitoringTarget(TargetID, { Checks: Whole.Checks });
    if (!Err) return null;
    // The rows were moved ahead of the save: back to the order that stands.
    const Live = LiveTarget(TargetID);
    if (Live && Mounted?.TargetID === TargetID) {
      Mounted.Target = Live;
      RenderCheckList();
    }
    return String(Err);
  });
}

// --- Tags ----------------------------------------------------------------------

function RenderTags(): void {
  if (!Mounted) return;
  const Entity = {
    ScopedID: `monitor:${Mounted.TargetID}`,
    GroupID: Mounted.Target.GroupID ?? null,
  };
  if (Editing) {
    RenderTagPicker(MONITOR_INFO_TAG_PICKER, Entity);
    return;
  }
  ClearTagPicker();
  const Chips = RenderReadOnlyTagChips(Entity);
  $('#MONITOR_INFO_TAGS_SECTION').toggleClass('d-none', Chips.Count === 0);
  $('#MONITOR_INFO_TAGS').html(Chips.Html);
}

// --- Checks --------------------------------------------------------------------

function CheckBadge(Check: MonitoringCheckView): { Class: string; Title: string } {
  if (Check.LastChecked == null)
    return { Class: 'bg-ghost-light text-light', Title: 'Not checked yet' };
  if (!Check.Online) return { Class: 'bg-danger text-light', Title: 'Offline' };
  if (Check.Degraded) return { Class: 'bg-warning text-dark', Title: 'Degraded' };
  return { Class: 'bg-success text-light', Title: 'Online' };
}

function RenderCheckList(): void {
  if (!Mounted) return;
  const Checks = Array.isArray(Mounted.Target.Checks) ? Mounted.Target.Checks : [];
  const $List = $('#MONITOR_INFO_CHECK_LIST');
  if (!Checks.length) {
    $List.html('<div class="mac-address-empty">This monitor has no checks yet.</div>');
    return;
  }
  $List.html(
    Checks.map((Check) => {
      const Method = String(Check.Method || '').toUpperCase();
      const Meta = MonitoringMethodsCache.find((Entry) => Entry.ID === Check.Method);
      const Name = Check.Name || (Meta && Meta.Name) || Method || 'Unnamed check';
      const Badge = CheckBadge(Check);
      const Interactive = Editing
        ? `draggable="true" role="button" tabindex="0" aria-label="Edit ${Safe(Name)}"`
        : '';
      return `
        <div class="monitor-settings-check ${Editing ? 'is-editable' : ''}" data-checkid="${Safe(Check.CheckID)}" ${Interactive}>
          ${Editing ? '<i class="bi bi-grip-vertical monitor-settings-check-grip" aria-hidden="true"></i>' : ''}
          <div class="monitor-settings-check-body">
            <div class="text-light">${Safe(Name)}</div>
            ${Check.Address ? `<small class="text-muted">${Safe(Check.Address)}</small>` : ''}
          </div>
          <span class="badge ${Badge.Class}" title="${Safe(Badge.Title)}">${Safe(Method)}</span>
          ${Editing ? '<i class="bi bi-chevron-right text-light" aria-hidden="true"></i>' : ''}
        </div>`;
    }).join('')
  );
}

function RenderedCheckOrder(): number[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>('#MONITOR_INFO_CHECK_LIST .monitor-settings-check')
  )
    .map((Row) => Number(Row.getAttribute('data-checkid')))
    .filter((ID) => Number.isFinite(ID));
}

// Drag a row up or down the list: the rows move live under the pointer, and the
// new order saves on drop. Edit mode only; rows are not draggable otherwise.
function BindCheckDragging($List: JQuery<HTMLElement>): void {
  $List.on('dragstart', '.monitor-settings-check', function (this: HTMLElement, Event) {
    if (!Editing) return;
    DraggedRow = this;
    const Transfer = (Event.originalEvent as DragEvent).dataTransfer;
    if (Transfer) {
      Transfer.effectAllowed = 'move';
      Transfer.setData('text/plain', String(this.getAttribute('data-checkid') || ''));
    }
    // Deferred so the browser captures the drag image before the row dims.
    const Row = this;
    requestAnimationFrame(() => Row.classList.add('is-dragging'));
  });

  $List.on('dragover', (Event) => {
    if (!DraggedRow) return;
    Event.preventDefault();
    const Pointer = Event.originalEvent as DragEvent;
    const Rows = Array.from(
      $List[0]!.querySelectorAll<HTMLElement>('.monitor-settings-check')
    ).filter((Row) => Row !== DraggedRow);
    // Before the first row whose midpoint is below the pointer, else last.
    const Below = Rows.find((Row) => {
      const Rect = Row.getBoundingClientRect();
      return Pointer.clientY < Rect.top + Rect.height / 2;
    });
    if (Below) {
      if (DraggedRow.nextElementSibling !== Below) $List[0]!.insertBefore(DraggedRow, Below);
    } else if ($List[0]!.lastElementChild !== DraggedRow) {
      $List[0]!.appendChild(DraggedRow);
    }
  });

  $List.on('drop', (Event) => {
    if (DraggedRow) Event.preventDefault();
  });

  $List.on('dragend', '.monitor-settings-check', function (this: HTMLElement) {
    this.classList.remove('is-dragging');
    if (!DraggedRow || !Mounted) {
      DraggedRow = null;
      return;
    }
    const Before = (Mounted.Target.Checks || []).map((Check) => Number(Check.CheckID));
    const After = RenderedCheckOrder();
    // Cleared after a tick, so the click the browser may fire on release is not
    // taken as "open this check".
    setTimeout(() => {
      DraggedRow = null;
    }, 0);
    if (!CheckOrderChanged(Before, After)) return;
    // Show the new order straight away; the push that follows the save confirms it.
    Mounted.Target = {
      ...Mounted.Target,
      Checks: ReorderChecks(Mounted.Target.Checks || [], After),
    };
    SaveCheckOrder(After);
  });
}

// Into the monitor editor's check view (or a new check); its Back returns here.
async function OpenCheck(Check: { CheckID: number } | 'new'): Promise<void> {
  if (!Mounted || !Editing) return;
  const TargetID = Mounted.TargetID;
  // The editor loads the monitor fresh, so it must see what was just typed.
  await Autosave?.Commit();
  const Module = await LoadEditor();
  await Module.OpenMonitoringTargetEditor(TargetID, null, { Check });
}

async function DeleteMonitor(): Promise<void> {
  if (!Mounted || !Editing) return;
  const TargetID = Mounted.TargetID;
  const Confirmed = await ConfirmationDialog('Delete this monitor? This cannot be undone.', {
    ConfirmLabel: 'Delete Monitor',
  });
  if (!Confirmed) return;
  await Autosave?.Settled();
  const [Err] = await window.API.DeleteMonitoringTarget(TargetID);
  if (Err) return Notify(Err, 'error');
  await CloseAllModals();
  await Notify('Monitor deleted.', 'success');
}
