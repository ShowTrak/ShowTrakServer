// A dummy client's Settings tab: its view modal doubling as its editor, as a
// ShowTrak Client's Info tab (client-info-edit.ts) and a monitor's Settings tab
// (monitor-info-edit.ts) do.
//
// Show mode renders the ID (its slug), title, group, heartbeat interval and
// tags read-only. Edit mode makes them editable in place, flipping live when
// the mode changes, and adds Delete Dummy Client.
//
// There is no Save button: each field saves as it is changed, a text box on Enter
// or when it is left (lib/autosave-form.ts); tags apply as they are clicked.
import type { DummyClientView, GroupView } from '@showtrak/protocol';
import { AppMode, Capabilities, DummyClients } from './state';
import { ErrorMessage, HandleNonFatalError, Safe } from './utils';
import { ConfirmationDialog, Notify } from './selection-init';
import { ClearTagPicker, RenderReadOnlyTagChips, RenderTagPicker } from './tag-picker';
import type { TagPickerMount } from './tag-picker';
import { CloseAllModals } from './modals';
import { FormatInterval } from './lib/monitor-format';
import { IsClientInfoEditable } from './lib/client-info-edit';
import { BuildDummyPayload, DummyDraftOf } from './lib/dummy-settings';
import type { DummySettingsDraft } from './lib/dummy-settings';
import { ChangedFields } from './lib/changed-fields';
import { BindAutosaveFields, ClearFieldErrors, ShowFieldError } from './autosave-fields';
import { CreateAutosaveForm } from './lib/autosave-form';
import type { AutosaveForm } from './lib/autosave-form';

const MODAL_ID = 'SHOWTRAK_CLIENT_INFO';
// Shared with the other view-modal editors: whichever entity is mounted owns it.
const EDITING_CLASS = 'is-editing';
const PANE = '#DUMMY_INFO_SETTINGS_SECTION';
const DEFAULT_INTERVAL_MS = 30000;

const DUMMY_INFO_TAG_PICKER: TagPickerMount = {
  WrapperSelector: '#DUMMY_INFO_TAG_PICKER_WRAPPER',
  ListSelector: '#DUMMY_INFO_TAG_PICKER',
  Namespace: 'dummyInfoTags',
  ReturnTo: async (UUID) => {
    const { OpenDummyClientHistory } = await import('./monitoring-history-modal');
    await OpenDummyClientHistory(UUID, { Tab: 'settings' });
  },
};

interface MountedDummy {
  UUID: string;
  Dummy: DummyClientView;
  Groups: GroupView[];
}

let Mounted: MountedDummy | null = null;
let Editing = false;
let Bound = false;
let Autosave: AutosaveForm | null = null;
let MountToken = 0;

function CanEdit(): boolean {
  return (
    !!Mounted &&
    IsClientInfoEditable({
      AppMode,
      CanManage: Capabilities.canManageMonitoring,
      Kind: 'dummy',
    })
  );
}

function IntervalOf(Dummy: DummyClientView): number {
  return Number(Dummy.Interval) || DEFAULT_INTERVAL_MS;
}

// --- Mounting ----------------------------------------------------------------

/** Take over the view modal's Settings tab for this dummy client. */
export async function MountDummyInfoEditor(UUID: string): Promise<void> {
  EnsureBound();
  const Token = ++MountToken;
  const Dummy = DummyClients.find((Entry) => String(Entry.UUID) === String(UUID));
  if (!Dummy) return;
  let Groups: GroupView[] = [];
  try {
    const Loaded = await window.API.GetAllGroups();
    Groups = Array.isArray(Loaded) ? Loaded : [];
  } catch (err) {
    HandleNonFatalError('DummyInfoEdit:LoadGroups', err);
  }
  if (Token !== MountToken) return;

  Mounted = { UUID: String(UUID), Dummy, Groups };
  Autosave = CreateDummyAutosave(Mounted.UUID);
  Editing = CanEdit();
  $(`#${MODAL_ID}`).toggleClass(EDITING_CLASS, Editing);
  PopulateForm();
  RenderReadOnlyFields();
  RenderTags();
}

/** Forget the mounted dummy, saving a box still being typed in; the modal reverts to plain read-only. */
export function UnmountDummyInfoEditor(): void {
  if (!Mounted) return;
  void Autosave?.Leave();
  Autosave = null;
  MountToken++;
  ClearTagPicker();
  Mounted = null;
  Editing = false;
  $(`#${MODAL_ID}`).removeClass(EDITING_CLASS);
}

/** Re-evaluate Show/Edit on a mode change; the tab flips in place. */
export function ApplyDummyInfoEditMode(): void {
  if (!Mounted) return;
  const Next = CanEdit();
  if (Next === Editing) return;
  if (!Next) void Autosave?.Leave();
  Editing = Next;
  $(`#${MODAL_ID}`).toggleClass(EDITING_CLASS, Editing);
  PopulateForm();
  RenderReadOnlyFields();
  RenderTags();
}

/** A fresh copy of a dummy (live push). Never touches a field being edited. */
export function RefreshDummyInfoEditor(Dummy: DummyClientView): void {
  if (!Mounted || String(Dummy.UUID) !== Mounted.UUID) return;
  Mounted.Dummy = Dummy;
  if (!Editing) PopulateForm();
  RenderReadOnlyFields();
  if (!Editing) RenderTags();
}

/** After a tag push: the read-only chips (the picker redraws itself). */
export function RefreshDummyInfoTags(): void {
  if (Mounted && !Editing) RenderTags();
}

function EnsureBound(): void {
  if (Bound) return;
  Bound = true;
  const $Modal = $(`#${MODAL_ID}`);

  // `hide`, not `hidden`, for the reason given in client-info-edit.ts.
  $Modal.on('hide.bs.modal.dummyInfoEdit', (Event) => {
    if (Event.target === $Modal[0]) UnmountDummyInfoEditor();
  });

  $('#DUMMY_INFO_INTERVAL').on('input', function () {
    $('#DUMMY_INFO_INTERVAL_LABEL').text(FormatInterval($(this).val()));
  });
  BindAutosaveFields(PANE, '.di-draft', 'dummyInfoEdit', () => Autosave);
  // Moving the dummy to another group changes which tags it inherits, so the
  // picker re-derives from the selection rather than waiting for the save.
  $('#DUMMY_INFO_GROUP_SELECT').on('change', () => RenderTags());

  $('#DUMMY_INFO_DELETE').on('click', () => void DeleteDummy());
}

// --- Form ----------------------------------------------------------------------

function PopulateForm(): void {
  if (!Mounted) return;
  const { Dummy, Groups } = Mounted;
  $('#DUMMY_INFO_ID, #DUMMY_INFO_TITLE')
    .prop('disabled', !Editing)
    .toggleClass('disabled', !Editing);

  let Options = '';
  for (const Group of Groups) {
    Options += `<option value="${Safe(Group.GroupID)}">${Safe(Group.Title)}</option>`;
  }
  Options += '<option value="null">No Group</option>';
  $('#DUMMY_INFO_GROUP_SELECT').html(Options);

  WriteDraft({ ...DummyDraftOf(Dummy, IntervalOf(Dummy)) });
  Autosave?.Reset();
}

function RenderReadOnlyFields(): void {
  if (!Mounted) return;
  const { Dummy, Groups } = Mounted;
  const Group = Groups.find((Entry) => Entry && Entry.GroupID === Dummy.GroupID);
  $('#DUMMY_INFO_GROUP').val(Group && Group.Title ? Group.Title : 'No Group');
  $('#DUMMY_INFO_INTERVAL_VIEW').val(FormatInterval(IntervalOf(Dummy)));
}

const DRAFT_CONTROLS: Record<keyof DummySettingsDraft, string> = {
  DummyID: '#DUMMY_INFO_ID',
  Nickname: '#DUMMY_INFO_TITLE',
  GroupID: '#DUMMY_INFO_GROUP_SELECT',
  Interval: '#DUMMY_INFO_INTERVAL',
};

function CollectDraft(): DummySettingsDraft {
  return {
    DummyID: String($('#DUMMY_INFO_ID').val() || ''),
    Nickname: String($('#DUMMY_INFO_TITLE').val() || ''),
    GroupID: String($('#DUMMY_INFO_GROUP_SELECT').val() ?? ''),
    Interval: String($('#DUMMY_INFO_INTERVAL').val() ?? ''),
  };
}

function WriteDraft(Values: Record<string, string>): void {
  for (const [Name, Value] of Object.entries(Values)) {
    $(DRAFT_CONTROLS[Name as keyof DummySettingsDraft]).val(Value);
  }
  if ('Interval' in Values) $('#DUMMY_INFO_INTERVAL_LABEL').text(FormatInterval(Values.Interval));
  if ('GroupID' in Values) {
    // A group that has since been deleted shows as "No Group".
    const $Group = $('#DUMMY_INFO_GROUP_SELECT');
    if ($Group.val() == null) $Group.val('null');
  }
}

// --- Saving --------------------------------------------------------------------

function CreateDummyAutosave(UUID: string): AutosaveForm {
  const IsMounted = () => !!Mounted && Mounted.UUID === UUID;
  return CreateAutosaveForm(
    {
      IsMounted,
      IsEditing: () => Editing,
      Read: () => ({ ...CollectDraft() }),
      Write(Values) {
        WriteDraft(Values);
        if ('GroupID' in Values) RenderTags();
      },
      Changes(Before, After) {
        const Next = BuildDummyPayload(After as unknown as DummySettingsDraft);
        if (!Next.Payload) return Next;
        const Previous = BuildDummyPayload(Before as unknown as DummySettingsDraft).Payload;
        return {
          Payload: Previous ? ChangedFields({ ...Previous }, { ...Next.Payload }) : Next.Payload,
        } as { Payload: Record<string, unknown> };
      },
      async Send(Payload) {
        const [Err, Updated] = await window.API.UpdateDummyClient(UUID, Payload);
        if (Updated && IsMounted()) Mounted!.Dummy = Updated;
        return Err ? String(Err) : null;
      },
      async Reload() {
        RenderReadOnlyFields();
        const { Dummy } = Mounted!;
        return { ...DummyDraftOf(Dummy, IntervalOf(Dummy)) };
      },
      Refill() {
        PopulateForm();
        RenderTags();
      },
      ShowError: (Name, Message) =>
        ShowFieldError(DRAFT_CONTROLS[Name as keyof DummySettingsDraft], Message),
      ClearErrors: () => ClearFieldErrors(PANE),
      ReportError: (Message) => void Notify(Message, 'error'),
    },
    (Err) => ErrorMessage(Err, 'Failed to update the dummy client')
  );
}

// --- Tags ----------------------------------------------------------------------

function SelectedGroupID(): number | null {
  const Raw = String($('#DUMMY_INFO_GROUP_SELECT').val() ?? '');
  const Parsed = Raw === '' || Raw === 'null' ? NaN : parseInt(Raw, 10);
  return Number.isFinite(Parsed) ? Parsed : null;
}

function RenderTags(): void {
  if (!Mounted) return;
  // Dummies are scoped by their bare UUID, like ShowTrak clients.
  const ScopedID = Mounted.UUID;
  if (Editing) {
    RenderTagPicker(DUMMY_INFO_TAG_PICKER, { ScopedID, GroupID: SelectedGroupID() });
    return;
  }
  ClearTagPicker();
  const Chips = RenderReadOnlyTagChips({ ScopedID, GroupID: Mounted.Dummy.GroupID ?? null });
  $('#DUMMY_INFO_TAGS_SECTION').toggleClass('d-none', Chips.Count === 0);
  $('#DUMMY_INFO_TAGS').html(Chips.Html);
}

// --- Delete --------------------------------------------------------------------

async function DeleteDummy(): Promise<void> {
  if (!Mounted || !Editing) return;
  const UUID = Mounted.UUID;
  const Confirmed = await ConfirmationDialog('Delete this dummy client? This cannot be undone.', {
    ConfirmLabel: 'Delete Dummy Client',
  });
  if (!Confirmed) return;
  const [Err] = await window.API.DeleteDummyClient(UUID);
  if (Err) return Notify(Err, 'error');
  await CloseAllModals();
  await Notify('Dummy client deleted.', 'success');
}
