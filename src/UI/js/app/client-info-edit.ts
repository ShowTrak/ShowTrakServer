// A client's view modal doubles as its editor: a ShowTrak Client install's
// and an SDK (integrated) client's alike.
//
// Every editable thing renders read-only in Show mode and editable in Edit mode,
// and flips live when the mode changes (from the bottom bar, Ctrl/Cmd+1/2, or
// another surface) without reopening the modal:
//
//   Info       slug, nickname, group, run on launch, launch delay, disconnect
//              grace, FOG host link and tags (no launch fields for an SDK
//              client, which runs no local agent).
//   Variables  this client's show-variable values (ShowTrak clients only).
//   Wake on LAN  its MAC addresses, plus filling them from the client's own
//              interfaces or from FOG.
//   Actions    everything the right-click menu offers for it, and Check for
//              Updates (not for an SDK client), Schedule FOG Task, Replace
//              Client and Delete Client.
//
// There is no Save button: each field saves as it is changed, a text box on Enter
// or when it is left (lib/autosave-form.ts). MACs, tags and the FOG link, which
// have calls of their own, apply as they change too.
//
// The whole modal carries `.is-editing` while editable, which the CSS
// uses to swap each `.ci-view-only` element for its `.ci-edit-only` twin.
import type { ClientView } from '@showtrak/protocol';
import { AppMode, Capabilities, ScriptList } from './state';
import { IsIntegratedClientEntity } from './state/client-labels';
import { ErrorMessage, Safe } from './utils';
import { Notify } from './selection-init';
import { ClearTagPicker, RenderReadOnlyTagChips, RenderTagPicker } from './tag-picker';
import type { TagPickerMount } from './tag-picker';
import {
  Editing,
  LinkedFogHost,
  LoadFogState,
  LoadGroups,
  LoadInheritedGrace,
  LoadVariables,
  MountToken,
  Mounted,
  NextMountToken,
  ReloadClient,
  setBusy,
  setEditing,
  setMounted,
} from './client-info-edit-state';
import { GetActiveClientInfoTab, OnClientInfoTabShown } from './client-info-nav';
import {
  BuildClientUpdatePayload,
  ChangedClientFields,
  ClientDraftOf,
  FlattenClientDraft,
  IsClientInfoEditable,
  MAX_OFFLINE_GRACE_SECONDS,
  MIN_LAUNCH_DELAY_SECONDS,
  OfflineGraceLabel,
  OfflineGraceSummary,
  UnflattenClientDraft,
} from './lib/client-info-edit';
import type { ClientSettingsDraft } from './lib/client-info-edit';
import { ScreenChoices } from './lib/remote-desktop-model';
import { BindAutosaveFields, ClearFieldErrors, ShowFieldError } from './autosave-fields';
import { CreateAutosaveForm } from './lib/autosave-form';
import type { AutosaveForm, FormValues } from './lib/autosave-form';
import {
  AddMacsFromClient,
  AddMacsFromFog,
  AddTypedMac,
  RemoveMac,
  RenderFogMacButton,
  RenderMacList,
} from './client-info-edit-wol';
import {
  RenderVariables,
  ResetVariable,
  SyncResetButton,
  SyncVariableRows,
} from './client-info-edit-variables';
import { RefreshClientInfoOutdated } from './client-info-outdated';
import {
  RenderActions,
  ResetActionRows,
  ResetActionsSignature,
  RunActionRef,
} from './client-info-edit-actions';

const MODAL_ID = 'SHOWTRAK_CLIENT_INFO';
// Shared with the monitor's Settings tab (monitor-info-edit.ts): whichever
// entity is mounted owns it.
const EDITING_CLASS = 'is-editing';

const CLIENT_INFO_TAG_PICKER: TagPickerMount = {
  WrapperSelector: '#CLIENT_INFO_TAG_PICKER_WRAPPER',
  ListSelector: '#CLIENT_INFO_TAG_PICKER',
  Namespace: 'clientInfoTags',
  ReturnTo: async (UUID) => {
    const { OpenClientInfo } = await import('./client-info-modal');
    await OpenClientInfo(UUID, { Tab: 'info' });
  },
};

let Bound = false;
let Autosave: AutosaveForm | null = null;

function CanEdit(): boolean {
  return (
    !!Mounted &&
    IsClientInfoEditable({
      AppMode,
      CanManage: Capabilities.canManageClients,
      Kind: Mounted.Integrated ? 'integrated' : 'client',
    })
  );
}

// --- Mounting ----------------------------------------------------------------

/**
 * Take over the open view modal for this client: load what the editable fields
 * need, draw every pane in the current mode. Called by OpenClientInfo before the
 * modal shows.
 */
export async function MountClientInfoEditor(Client: ClientView): Promise<void> {
  EnsureBound();
  const Token = NextMountToken();
  const UUID = String(Client.UUID);
  const Integrated = IsIntegratedClientEntity(Client);

  const [Groups, InheritedGrace, Variables, Fog] = await Promise.all([
    LoadGroups(),
    LoadInheritedGrace(),
    Integrated ? Promise.resolve([]) : LoadVariables(UUID),
    LoadFogState(UUID),
  ]);
  if (Token !== MountToken) return;

  setMounted({ UUID, Client, Integrated, Groups, InheritedGrace, Variables, Fog });
  Autosave = CreateClientAutosave(UUID);
  setEditing(CanEdit());
  setBusy(false);
  ResetActionsSignature();
  $('#CLIENT_INFO_MAC_INPUT').val('');
  $(`#${MODAL_ID}`).toggleClass(EDITING_CLASS, Editing);
  PopulateForm();
  RenderReadOnlyFields();
  RenderMacList();
  RenderFogMacButton();
  RenderTags();
  await RenderActions();
}

/** Forget the mounted client, saving a box that was still being typed in; the
 *  modal reverts to plain read-only. */
export function UnmountClientInfoEditor(): void {
  void Autosave?.Leave();
  Autosave = null;
  NextMountToken();
  if (Mounted) ClearTagPicker();
  setMounted(null);
  setEditing(false);
  setBusy(false);
  ResetActionRows();
  $(`#${MODAL_ID}`).removeClass(EDITING_CLASS);
}

/**
 * Re-evaluate Show/Edit for the open modal. Called on every mode change, so the
 * panes flip in place. A box still being typed in is saved first; the read-only
 * view is filled again once that has settled.
 */
export function ApplyClientInfoEditMode(): void {
  RefreshClientInfoOutdated();
  // Nothing mounted: the modal is showing something else, which owns the class.
  if (!Mounted) return;
  const Next = CanEdit();
  if (Next === Editing) return;
  if (!Next) void Autosave?.Leave();
  setEditing(Next);
  $(`#${MODAL_ID}`).toggleClass(EDITING_CLASS, Editing);
  PopulateForm();
  RenderReadOnlyFields();
  RenderMacList();
  RenderFogMacButton();
  RenderTags();
  void RenderActions();
  // Entering Edit mode is when the FOG link becomes changeable, so it is worth
  // seeing the current host list rather than the one from when the modal opened.
  if (Editing) void ReloadFog();
}

/**
 * A fresh copy of the open client (live push or the periodic refresh). Updates
 * everything read-only; never touches a field being edited.
 */
export function RefreshClientInfoEditor(Client: ClientView): void {
  if (!Mounted || String(Client.UUID) !== Mounted.UUID) return;
  Mounted.Client = Client;
  if (!Editing) PopulateForm();
  RenderReadOnlyFields();
  RenderMacList();
  RenderFogMacButton();
  if (!Editing) RenderTags();
  if (GetActiveClientInfoTab() === 'actions') void RenderActions();
}

/** After a tag push: the read-only chips (the picker redraws itself). */
export function RefreshClientInfoTags(): void {
  if (Mounted && !Editing) RenderTags();
}

/**
 * After a variable push (a value saved here or elsewhere, a variable added,
 * renamed or deleted): bring the rows up to date around whatever is being typed.
 */
export async function RefreshClientInfoVariables(): Promise<void> {
  if (!Mounted || Mounted.Integrated) return;
  const UUID = Mounted.UUID;
  let Variables;
  do {
    // A save here reads everything back itself; go after it, not through it.
    await Autosave?.Settled();
    Variables = await LoadVariables(UUID);
    if (!Mounted || Mounted.UUID !== UUID) return;
  } while (Autosave?.IsBusy());
  Mounted.Variables = Variables;
  if (!Editing) {
    RenderVariables();
    Autosave?.Reset();
    return;
  }
  SyncVariableRows();
  Autosave?.Sync(SavedValues());
}

function EnsureBound(): void {
  if (Bound) return;
  Bound = true;
  const $Modal = $(`#${MODAL_ID}`);

  // `hide`, not `hidden`: it fires as the close starts, so switching straight to
  // another entity (which closes this modal first) can never unmount the NEXT
  // client because the fade happened to finish after it mounted.
  $Modal.on('hide.bs.modal.clientInfoEdit', (Event) => {
    if (Event.target === $Modal[0]) UnmountClientInfoEditor();
  });

  BindAutosaveFields(`#${MODAL_ID}`, '.ci-draft', 'clientInfoEdit', () => Autosave);
  // Variables are managed only on the desktop; the Web UI can only fill them in.
  $('#CLIENT_INFO_OPEN_VARIABLE_MANAGER')
    .toggleClass('d-none', !!Capabilities.isWeb)
    .on('click', () => void OpenVariableManagerFromClient());
  $('#CLIENT_INFO_VARIABLES_LIST')
    .on('click', '.field-reset-btn', function (this: HTMLElement) {
      ResetVariable(this);
    })
    .on('input', '.ci-variable', function () {
      SyncResetButton(this as HTMLInputElement);
    });

  // Moving the client to another group changes which tags it inherits, so the
  // picker re-derives from the selection rather than waiting for the save.
  $('#CLIENT_INFO_GROUP_SELECT').on('change', () => RenderTags());
  $('#CLIENT_INFO_RUNONLAUNCH_SCRIPT').on('change', () => SyncLaunchDelayInput());

  $('#CLIENT_INFO_FOG_HOST').on('change', function () {
    void ChangeFogLink(String($(this).val() || '').trim());
  });

  $('#CLIENT_INFO_MAC_LIST').on('click', '.mac-address-remove', function () {
    void RemoveMac(String($(this).attr('data-mac') || ''));
  });
  $('#CLIENT_INFO_MAC_ADD').on('click', () => void AddTypedMac());
  $('#CLIENT_INFO_MAC_INPUT').on('input', () => {
    ShowFieldError('#CLIENT_INFO_MAC_INPUT', null);
  });
  $('#CLIENT_INFO_MAC_INPUT').on('keydown', (Event) => {
    if (Event.key !== 'Enter') return;
    Event.preventDefault();
    void AddTypedMac();
  });
  $('#CLIENT_INFO_MAC_FROM_CLIENT').on('click', () => void AddMacsFromClient());
  $('#CLIENT_INFO_MAC_FROM_FOG').on('click', () => void AddMacsFromFog());

  $('#CLIENT_INFO_ACTIONS').on('click', '[data-client-action]', function () {
    RunActionRef(String($(this).attr('data-client-action') || ''));
  });

  OnClientInfoTabShown((Key) => {
    if (Key === 'actions') void RenderActions();
  });
}

async function ReloadFog(): Promise<void> {
  if (!Mounted) return;
  const UUID = Mounted.UUID;
  const Fog = await LoadFogState(UUID);
  if (!Mounted || Mounted.UUID !== UUID) return;
  Mounted.Fog = Fog;
  RenderFogField();
  RenderFogMacButton();
  void RenderActions();
}

// --- Info + Variables form ----------------------------------------------------

// Fill every editable control from the saved client and take that as what is
// saved. In Show mode the same controls (or their read-only twins) display it.
function PopulateForm(): void {
  if (!Mounted) return;
  const { Client, Groups, InheritedGrace } = Mounted;

  $('#CLIENT_INFO_SLUG').val(Client.Slug || '');
  $('#CLIENT_INFO_NICKNAME').val(Client.Nickname || Client.Hostname || '');
  $('#CLIENT_INFO_SLUG, #CLIENT_INFO_NICKNAME')
    .prop('disabled', !Editing)
    .toggleClass('disabled', !Editing);

  let GroupOptions = '';
  for (const Group of Groups) {
    const Selected = Client.GroupID === Group.GroupID ? 'selected' : '';
    GroupOptions += `<option value="${Safe(Group.GroupID)}" ${Selected}>${Safe(Group.Title)}</option>`;
  }
  GroupOptions += `<option value="null" ${Client.GroupID == null ? 'selected' : ''}>No Group</option>`;
  $('#CLIENT_INFO_GROUP_SELECT').html(GroupOptions);

  $('#CLIENT_INFO_LAUNCH_WRAPPER').toggleClass('d-none', Mounted.Integrated);
  const Scripts = [...ScriptList].sort(
    (a, b) => (a.Weight || 0) - (b.Weight || 0) || String(a.Name).localeCompare(String(b.Name))
  );
  let ScriptOptions = '<option value="">None</option>';
  for (const Script of Scripts) {
    const Selected = Client.RunOnLaunchScriptID === Script.ID ? 'selected' : '';
    ScriptOptions += `<option value="${Safe(Script.ID)}" ${Selected}>${Safe(Script.Name)}</option>`;
  }
  $('#CLIENT_INFO_RUNONLAUNCH_SCRIPT').html(ScriptOptions);
  $('#CLIENT_INFO_RUNONLAUNCH_DELAY').val(
    String(Client.RunOnLaunchDelaySeconds ?? MIN_LAUNCH_DELAY_SECONDS)
  );
  SyncLaunchDelayInput();

  const $Grace = $('#CLIENT_INFO_OFFLINE_GRACE').empty();
  $Grace.append(
    $('<option></option>').attr('value', '').text(OfflineGraceSummary(null, InheritedGrace))
  );
  for (let n = 0; n <= MAX_OFFLINE_GRACE_SECONDS; n++) {
    $Grace.append($('<option></option>').attr('value', String(n)).text(OfflineGraceLabel(n)));
  }
  $Grace.val(
    typeof Client.OfflineGraceSeconds === 'number' ? String(Client.OfflineGraceSeconds) : ''
  );

  for (const Field of SCREEN_FIELDS) {
    const Saved = Client[Field];
    $(DRAFT_CONTROLS[Field])
      .empty()
      .append(
        ScreenChoices(Client.DisplayList, Saved).map(({ Value, Label }) => new Option(Label, Value))
      )
      .val(String(Saved ?? ''));
  }

  RenderFogField();
  RenderVariables();
  Autosave?.Reset();
}

// A delay only means something with a script to delay.
function SyncLaunchDelayInput(): void {
  const HasScript = !!String($('#CLIENT_INFO_RUNONLAUNCH_SCRIPT').val() || '');
  $('#CLIENT_INFO_RUNONLAUNCH_DELAY').prop('disabled', !HasScript);
}

// The read-only twins of the editable selects, and the fields that are only
// ever read.
function RenderReadOnlyFields(): void {
  if (!Mounted) return;
  const { Client, Groups, InheritedGrace } = Mounted;

  const Group = Groups.find((Entry) => Entry && Entry.GroupID === Client.GroupID);
  $('#CLIENT_INFO_GROUP').val(Group && Group.Title ? Group.Title : 'No Group');

  const Script = Client.RunOnLaunchScriptID
    ? ScriptList.find((Entry) => Entry.ID === Client.RunOnLaunchScriptID)
    : null;
  $('#CLIENT_INFO_RUNONLAUNCH_VIEW').val(
    Client.RunOnLaunchScriptID ? (Script ? Script.Name : 'Unknown script') : 'None'
  );
  const Delay = Client.RunOnLaunchDelaySeconds ?? MIN_LAUNCH_DELAY_SECONDS;
  $('#CLIENT_INFO_RUNONLAUNCH_DELAY_VIEW').val(Delay === 1 ? '1 second' : `${Delay} seconds`);
  $('#CLIENT_INFO_LAUNCH_DELAY_VIEW_WRAPPER').toggleClass('d-none', !Client.RunOnLaunchScriptID);

  $('#CLIENT_INFO_OFFLINE_GRACE_VIEW').val(
    OfflineGraceSummary(Client.OfflineGraceSeconds, InheritedGrace)
  );

  for (const Field of SCREEN_FIELDS) {
    const Value = String(Client[Field] ?? '');
    const Shown = ScreenChoices(Client.DisplayList, Client[Field]).find(
      (Choice) => Choice.Value === Value
    );
    $(`${DRAFT_CONTROLS[Field]}_VIEW`).val(Shown?.Label ?? '');
  }
}

const DRAFT_CONTROLS = {
  Slug: '#CLIENT_INFO_SLUG',
  Nickname: '#CLIENT_INFO_NICKNAME',
  GroupID: '#CLIENT_INFO_GROUP_SELECT',
  OfflineGraceSeconds: '#CLIENT_INFO_OFFLINE_GRACE',
  RunOnLaunchScriptID: '#CLIENT_INFO_RUNONLAUNCH_SCRIPT',
  RunOnLaunchDelaySeconds: '#CLIENT_INFO_RUNONLAUNCH_DELAY',
  MultiviewScreen: '#CLIENT_INFO_MULTIVIEW_SCREEN',
  RemoteDesktopScreen: '#CLIENT_INFO_REMOTE_DESKTOP_SCREEN',
} as const;
const SCREEN_FIELDS = ['MultiviewScreen', 'RemoteDesktopScreen'] as const;

function CollectDraft(): ClientSettingsDraft {
  let Variables: Record<string, string> | null = null;
  const Inputs = document.querySelectorAll<HTMLInputElement>(
    '#CLIENT_INFO_VARIABLES_LIST .ci-variable'
  );
  if (Editing && Inputs.length) {
    Variables = {};
    Inputs.forEach((Input) => {
      const VariableID = String(Input.getAttribute('data-variableid') || '').trim();
      if (VariableID) Variables![VariableID] = Input.value;
    });
  }
  return {
    Slug: String($('#CLIENT_INFO_SLUG').val() || ''),
    Nickname: String($('#CLIENT_INFO_NICKNAME').val() || ''),
    GroupID: String($('#CLIENT_INFO_GROUP_SELECT').val() ?? ''),
    OfflineGraceSeconds: String($('#CLIENT_INFO_OFFLINE_GRACE').val() ?? ''),
    RunOnLaunchScriptID: String($('#CLIENT_INFO_RUNONLAUNCH_SCRIPT').val() || ''),
    RunOnLaunchDelaySeconds: String($('#CLIENT_INFO_RUNONLAUNCH_DELAY').val() ?? ''),
    MultiviewScreen: String($('#CLIENT_INFO_MULTIVIEW_SCREEN').val() ?? ''),
    RemoteDesktopScreen: String($('#CLIENT_INFO_REMOTE_DESKTOP_SCREEN').val() ?? ''),
    Variables,
  };
}

// --- Saving ------------------------------------------------------------------

// What the form holds for the client as it was last loaded.
function SavedValues(): FormValues {
  if (!Mounted) return {};
  return FlattenClientDraft(
    ClientDraftOf(Mounted.Client, Mounted.Integrated ? null : Mounted.Variables)
  );
}

// The control behind one of the form's values.
function DraftSelector(Name: string): string {
  return Name.startsWith('Variable:')
    ? `#CLIENT_INFO_VARIABLE_${Name.slice('Variable:'.length)}`
    : DRAFT_CONTROLS[Name as keyof typeof DRAFT_CONTROLS];
}

function WriteDraft(Values: FormValues): void {
  for (const [Name, Value] of Object.entries(Values)) {
    const $Control = $(DraftSelector(Name));
    $Control.val(Value);
    const Element = $Control[0];
    // A script or group that is no longer offered shows as "None" / "No Group".
    if (Element instanceof HTMLSelectElement && Element.selectedIndex < 0) {
      $Control.val(Name === 'GroupID' ? 'null' : '');
    }
    if (Element instanceof HTMLInputElement && Name.startsWith('Variable:')) {
      SyncResetButton(Element);
    }
  }
  if ('RunOnLaunchScriptID' in Values) SyncLaunchDelayInput();
  // The tags it inherits follow the group shown.
  if ('GroupID' in Values) RenderTags();
}

function CreateClientAutosave(UUID: string): AutosaveForm {
  const IsMounted = () => !!Mounted && Mounted.UUID === UUID;
  return CreateAutosaveForm(
    {
      IsMounted,
      IsEditing: () => Editing,
      Read: () => FlattenClientDraft(CollectDraft()),
      Write: WriteDraft,
      Changes(Before, After) {
        const Original = {
          Slug: null,
          Hostname: Mounted!.Client.Hostname,
          Integrated: Mounted!.Integrated,
        };
        const Next = BuildClientUpdatePayload(UnflattenClientDraft(After), Original);
        // Only a client that never connected has no hostname to fall back on.
        if (!Next.Nickname) return { Payload: null, Error: 'Enter a nickname.' };
        const Previous = BuildClientUpdatePayload(UnflattenClientDraft(Before), Original);
        return { Payload: ChangedClientFields(Previous, Next) };
      },
      async Send(Payload) {
        const [Err] = await window.API.UpdateClient(UUID, Payload);
        return Err ? String(Err) : null;
      },
      async Reload() {
        const Integrated = !!Mounted?.Integrated;
        const [Fresh, Variables] = await Promise.all([
          ReloadClient(),
          Integrated ? Promise.resolve([]) : LoadVariables(UUID),
        ]);
        if (!Fresh || !Mounted || Mounted.UUID !== UUID) return null;
        Mounted.Variables = Variables;
        RenderReadOnlyFields();
        if (Editing) SyncVariableRows();
        return SavedValues();
      },
      Refill() {
        PopulateForm();
        RenderTags();
      },
      ShowError: (Name, Message) => ShowFieldError(DraftSelector(Name), Message),
      ClearErrors: () => ClearFieldErrors('#CLIENT_INFO_DETAILS_SECTION'),
      ReportError: (Message) => void Notify(`Failed to update client: ${Message}`, 'error'),
    },
    (Err) => ErrorMessage(Err, 'Not saved: something went wrong')
  );
}

// Into the Variable Manager; closing it returns to this client's Variables tab.
async function OpenVariableManagerFromClient(): Promise<void> {
  if (!Mounted) return;
  const { UUID } = Mounted;
  // It comes back to this client as saved, so a value still on its way goes first.
  await Autosave?.Commit();
  // Lazy, like the Tag Manager: nothing here needs it until this is pressed.
  const { OpenVariableManager } = await import('./variable-manager');
  await OpenVariableManager({
    ReturnTo: async () => {
      const { OpenClientInfo } = await import('./client-info-modal');
      await OpenClientInfo(UUID, { Tab: 'variables' });
    },
  });
}

// --- FOG host link -------------------------------------------------------------

function RenderFogField(): void {
  if (!Mounted) return;
  const { Fog } = Mounted;
  $('#CLIENT_INFO_FOG_WRAPPER').toggleClass('d-none', !Fog.Available);
  if (!Fog.Available) return;

  let Options = '<option value="">Not linked to FOG</option>';
  let Matched = false;
  for (const Host of Fog.Hosts) {
    const Selected = Fog.LinkedID === Host.FogHostID ? 'selected' : '';
    if (Selected) Matched = true;
    Options += `<option value="${Safe(Host.FogHostID)}" ${Selected}>${Safe(Host.Name)}</option>`;
  }
  // The linked host is missing from the list (FOG unreachable, or the host was
  // deleted there). Keep it, from the cached name, so a stale link stays visible
  // and clearable rather than silently vanishing.
  const StaleName = `${Fog.LinkedName || `FOG host ${Fog.LinkedID}`} (unavailable)`;
  if (Fog.LinkedID && !Matched) {
    Options += `<option value="${Safe(Fog.LinkedID)}" selected>${Safe(StaleName)}</option>`;
  }
  $('#CLIENT_INFO_FOG_HOST').html(Options);

  const Host = LinkedFogHost();
  $('#CLIENT_INFO_FOG_HOST_VIEW').val(
    !Fog.LinkedID ? 'Not linked to FOG' : Host ? Host.Name : StaleName
  );
  $('#CLIENT_INFO_FOG_HINT').text(
    Fog.LinkedID
      ? Host && Host.ImageName
        ? `Assigned image: ${Host.ImageName}`
        : 'No image assigned in FOG; Deploy tasks will fail.'
      : Editing
        ? 'Link this client to a FOG host to schedule imaging tasks.'
        : ''
  );
}

// A call of its own: FOG data lives in its own table and
// has no business travelling through the client update payload.
async function ChangeFogLink(Raw: string): Promise<void> {
  if (!Mounted || !Editing) return;
  const NextID = Raw ? parseInt(Raw, 10) : null;
  const [Err] = await window.API.SetFogHostLink(Mounted.UUID, NextID);
  if (Err) await Notify(String(Err), 'error');
  else await Notify(NextID ? 'Linked to FOG host.' : 'Unlinked from FOG.', 'success');
  await ReloadFog();
}

// --- Tags ----------------------------------------------------------------------

function SelectedGroupID(): number | null {
  const Raw = String($('#CLIENT_INFO_GROUP_SELECT').val() ?? '');
  const Parsed = Raw === '' || Raw === 'null' ? NaN : parseInt(Raw, 10);
  return Number.isFinite(Parsed) ? Parsed : null;
}

function RenderTags(): void {
  if (!Mounted) return;
  const ScopedID = Mounted.UUID;

  if (Editing) {
    // A ShowTrak client's scope ID is its bare UUID. Redrawn by the SetTagList
    // push, so chips stay right if a tag is edited elsewhere meanwhile.
    RenderTagPicker(CLIENT_INFO_TAG_PICKER, { ScopedID, GroupID: SelectedGroupID() });
    return;
  }
  ClearTagPicker();

  // Read-only: hidden entirely when there are none.
  const Chips = RenderReadOnlyTagChips({ ScopedID, GroupID: Mounted.Client.GroupID ?? null });
  $('#CLIENT_INFO_TAGS_SECTION').toggleClass('d-none', Chips.Count === 0);
  $('#CLIENT_INFO_TAGS').html(Chips.Html);
}
