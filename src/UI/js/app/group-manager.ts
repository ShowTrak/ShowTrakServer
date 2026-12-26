// Group Manager modal (renderer). Extracted verbatim from modals.ts.
//
// Owns the group-manager overview + per-group editor: membership resolution
// (in ./group-manager-members), drag-reorder persistence, inline rename, and
// delete. Depends only on shared renderer modules (no back-reference into
// modals), so it carries the group-manager editing state that was previously
// module-level in modals.
import { closeAllModals, closeModal, openModal } from './lib/modal';
import { buildModalHeader } from '@showtrak/protocol/ui/modal-header';
import { HELP_PAGES } from './lib/help-links';
import { OpenHelp } from './help';
import { Safe } from './utils';
import { SCRIPT_COLOURS } from './lib/script-colours';
import { EnableDragReorder } from './lib/drag-reorder';
import { ConfirmationDialog, Notify, Wait } from './selection-init';
import { Settings } from './state';
import {
  BuildGroupWidthOptions,
  GetGroupWidthValue,
  ParseGroupColumnCount,
} from './lib/client-list-layout';
import type { GroupView } from '@showtrak/protocol';
import {
  GetGroupManagerMembers,
  RenderGroupManagerEditorClientRows,
  ResolveGroupManagerEntities,
} from './group-manager-members';

// Membership resolution and the editor's member rows live in
// ./group-manager-members; re-exported because the rest of the renderer
// (through modals) reaches them here.
export {
  GetGroupManagerClients,
  GetGroupManagerMembers,
  GroupManagerInGroup,
  RenderGroupManagerEditorClientRows,
  ResolveGroupManagerClients,
  ResolveGroupManagerEntities,
} from './group-manager-members';

// Close every open modal, then wait for the CSS transition to settle. Inlined
// from modals' CloseAllModals so this module has no back-reference into it.
async function CloseAllModals(): Promise<void> {
  closeAllModals();
  await Wait(300);
}

export async function OpenGroupCreationModal() {
  await CloseAllModals();

  let Groups = await window.API.GetAllGroups();
  if (!Groups) Groups = [];

  openModal('SHOWTRAK_MODAL_GROUPCREATION');

  $('#GROUP_CREATION_SUBMIT')
    .off('click')
    .on('click', async () => {
      const GroupName = $('#GROUP_CREATION_TITLE').val() as string;
      if (!GroupName) return Notify('Please enter a group name.', 'error');
      if (GroupName.length < 3)
        return Notify('Group name must be at least 3 characters long.', 'error');
      if (Groups.some((g) => String(g.Title || '').toLowerCase() === GroupName.toLowerCase())) {
        return Notify('A group with this name already exists.', 'error');
      }
      if (GroupName.length > 32)
        return Notify('Group name must be 32 characters or less.', 'error');

      // Clear the input field
      $('#GROUP_CREATION_TITLE').val('');

      await window.API.CreateGroup(GroupName);
      OpenGroupManager();
      closeModal('SHOWTRAK_MODAL_GROUPCREATION');
    });
}

export let GroupManagerEditingGroupID: number | null = null;
export let GroupManagerRenameDebounceTimer: ReturnType<typeof setTimeout> | null = null;
export let GroupManagerRenameLastSavedTitle = '';

export async function SaveGroupManagerName(
  Groups: GroupView[] = [],
  { notifyOnValidationError = false } = {}
) {
  const GroupID = Number(GroupManagerEditingGroupID);
  if (!Number.isFinite(GroupID)) return false;

  const NextTitle = String($('#GROUP_MANAGER_EDITOR_NAME').val() || '').trim();
  if (NextTitle === GroupManagerRenameLastSavedTitle) return true;

  if (NextTitle.length < 3) {
    if (notifyOnValidationError && NextTitle.length > 0) {
      await Notify('Group name must be at least 3 characters long.', 'error');
    }
    return false;
  }
  if (NextTitle.length > 32) {
    if (notifyOnValidationError) {
      await Notify('Group name must be 32 characters or less.', 'error');
    }
    return false;
  }

  const Duplicate = Groups.some(
    (Group) =>
      Number(Group.GroupID) !== GroupID &&
      String(Group.Title || '').toLowerCase() === NextTitle.toLowerCase()
  );
  if (Duplicate) {
    if (notifyOnValidationError) {
      await Notify('A group with this name already exists.', 'error');
    }
    return false;
  }

  const [Err] = await window.API.RenameGroup(GroupID, NextTitle);
  if (Err) {
    await Notify(String(Err), 'error');
    return false;
  }

  GroupManagerRenameLastSavedTitle = NextTitle;
  const LocalGroup = Groups.find((Group) => Number(Group.GroupID) === GroupID);
  if (LocalGroup) LocalGroup.Title = NextTitle;
  return true;
}

export function BindGroupManagerEditorHandlers(Groups: GroupView[] = []) {
  // Back returns to the Group manager (its parent); the close X dismisses the
  // editor. Delete moved to the toolbar row beneath this header.
  $('#GROUP_EDITOR_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: 'Edit Group',
        onBack: async () => {
          closeModal('SHOWTRAK_MODAL_GROUP_EDITOR');
          await OpenGroupManager(true);
        },
        onHelp: () => void OpenHelp(HELP_PAGES.GroupEditor),
        onClose: () => closeModal('SHOWTRAK_MODAL_GROUP_EDITOR'),
      }).$el
    );

  BindGroupEditorName(Groups);
  BindGroupEditorDelete(Groups);
  BindGroupEditorWidth(Groups);
  BindGroupEditorKeyBind(Groups);
  BindGroupEditorSlug(Groups);
  BindGroupEditorMemberRemoval(Groups);
}

function BindGroupEditorName(Groups: GroupView[]) {
  $('#GROUP_MANAGER_EDITOR_NAME')
    .off('input blur keydown')
    .on('input', function () {
      if (GroupManagerRenameDebounceTimer) {
        clearTimeout(GroupManagerRenameDebounceTimer);
      }
      GroupManagerRenameDebounceTimer = setTimeout(async () => {
        GroupManagerRenameDebounceTimer = null;
        await SaveGroupManagerName(Groups, { notifyOnValidationError: false });
      }, 450);
    })
    .on('blur', async function () {
      if (GroupManagerRenameDebounceTimer) {
        clearTimeout(GroupManagerRenameDebounceTimer);
        GroupManagerRenameDebounceTimer = null;
      }
      await SaveGroupManagerName(Groups, { notifyOnValidationError: true });
    })
    .on('keydown', function (Event) {
      if (Event.key !== 'Enter') return;
      Event.preventDefault();
      this.blur();
    });
}

function BindGroupEditorDelete(Groups: GroupView[]) {
  $('#GROUP_MANAGER_EDITOR_DELETE')
    .off('click')
    .on('click', async function () {
      const GroupID = Number(GroupManagerEditingGroupID);
      if (!Number.isFinite(GroupID)) return;
      const Group = Groups.find((Candidate) => Number(Candidate.GroupID) === GroupID);
      const Label = Group && Group.Title ? `"${Group.Title}"` : 'this group';
      // Confirm over the open editor so Cancel leaves the operator where they were.
      const Confirmed = await ConfirmationDialog(
        `Delete ${Label}? Everything in it becomes ungrouped. This cannot be undone.`,
        { ConfirmLabel: 'Delete Group' }
      );
      if (!Confirmed) return;
      await DeleteGroup(GroupID);
    });
}

function BindGroupEditorWidth(Groups: GroupView[]) {
  $('#GROUP_MANAGER_EDITOR_WIDTH')
    .off('change')
    .on('change', async function () {
      const GroupID = Number(GroupManagerEditingGroupID);
      if (!Number.isFinite(GroupID)) return;
      const LocalGroup = Groups.find((Group) => Number(Group.GroupID) === GroupID);
      const Next = String($(this).val() || 'full');
      const [Err] =
        Next === 'full'
          ? await window.API.SetGroupFullWidth(GroupID, true)
          : await window.API.SetGroupColumnSpan(GroupID, Number(Next));
      if (Err) {
        $(this).val(GetGroupWidthValue(LocalGroup));
        await Notify(String(Err), 'error');
        return;
      }
      if (LocalGroup) {
        LocalGroup.isFullWidth = Next === 'full';
        if (Next !== 'full') LocalGroup.ColumnSpan = Number(Next);
      }
      await Notify(
        `Group set to ${Next === 'full' ? 'full width' : `${Next} column${Next === '1' ? '' : 's'}`}.`,
        'success'
      );
    });
}

function BindGroupEditorKeyBind(Groups: GroupView[]) {
  $('#GROUP_MANAGER_EDITOR_KEYBIND')
    .off('change')
    .on('change', async function () {
      const GroupID = Number(GroupManagerEditingGroupID);
      if (!Number.isFinite(GroupID)) return;
      const LocalGroup = Groups.find((Group) => Number(Group.GroupID) === GroupID);
      const PreviousKeyBind = LocalGroup ? LocalGroup.KeyBind || '' : '';
      const NextKeyBind = String($(this).val() || '');
      const [Err] = await window.API.SetGroupKeyBind(GroupID, NextKeyBind || null);
      if (Err) {
        $(this).val(PreviousKeyBind);
        await Notify(String(Err), 'error');
        return;
      }
      if (LocalGroup) LocalGroup.KeyBind = NextKeyBind || null;
      await Notify(
        NextKeyBind ? 'Group selection keybind updated.' : 'Group selection keybind cleared.',
        'success'
      );
    });
}

function BindGroupEditorSlug(Groups: GroupView[]) {
  // Slug: saved on blur / Enter. A slug never auto-changes from a rename, so it
  // is edited independently here. Reverts to the last-saved value on error or an
  // empty box.
  $('#GROUP_MANAGER_EDITOR_SLUG')
    .off('blur keydown')
    .on('blur', async function () {
      const GroupID = Number(GroupManagerEditingGroupID);
      if (!Number.isFinite(GroupID)) return;
      const LocalGroup = Groups.find((Group) => Number(Group.GroupID) === GroupID);
      const PreviousSlug = LocalGroup ? LocalGroup.Slug || '' : '';
      const NextSlug = String($(this).val() || '').trim();
      if (!NextSlug || NextSlug === PreviousSlug) {
        $(this).val(PreviousSlug);
        return;
      }
      const [Err] = await window.API.SetGroupSlug(GroupID, NextSlug);
      if (Err) {
        $(this).val(PreviousSlug);
        await Notify(String(Err), 'error');
        return;
      }
      if (LocalGroup) LocalGroup.Slug = NextSlug;
      await Notify('Group slug updated.', 'success');
    })
    .on('keydown', function (Event) {
      if (Event.key !== 'Enter') return;
      Event.preventDefault();
      this.blur();
    });
}

function BindGroupEditorMemberRemoval(Groups: GroupView[]) {
  $('#GROUP_MANAGER_EDITOR_CLIENT_LIST')
    .off('click', '.GROUP_MANAGER_MEMBER_REMOVE')
    .on('click', '.GROUP_MANAGER_MEMBER_REMOVE', async function () {
      const Kind = String($(this).attr('data-kind') || '')
        .trim()
        .toLowerCase();
      const EntityID = String($(this).attr('data-id') || '').trim();
      const GroupID = parseInt($(this).attr('data-groupid') || '', 10);
      if (!EntityID || !Number.isFinite(GroupID)) return;

      let Err = null;
      if (Kind === 'dummy') {
        [Err] = await window.API.UpdateDummyClient(EntityID, { GroupID: null });
      } else if (Kind === 'monitor') {
        [Err] = await window.API.UpdateMonitoringTarget(parseInt(EntityID, 10), { GroupID: null });
      } else {
        [Err] = await window.API.UpdateClient(EntityID, { GroupID: null });
      }

      if (Err) {
        await Notify(String(Err), 'error');
        return;
      }

      await OpenGroupManagerEditor(GroupID, true, Groups);
      await Notify('Member moved to the default group.', 'success');
    });
}

// Colour swatches for the group editor: "None" first, then the shared palette.
// Each click saves immediately (like the other group editor fields) and only
// moves the selection ring once the server accepts it.
function RenderGroupManagerEditorColourSwatches(Group: GroupView) {
  const Container = document.getElementById('GROUP_MANAGER_EDITOR_COLOUR_SWATCHES');
  if (!Container) return;
  Container.innerHTML = '';
  const Current = typeof Group.Colour === 'number' ? Group.Colour : null;
  const Options: { Index: number | null; Label: string; Hex: string | null }[] = [
    { Index: null, Label: 'None', Hex: null },
    ...SCRIPT_COLOURS.map((c, idx) => ({ Index: idx, Label: c.label, Hex: c.hex })),
  ];
  for (const Option of Options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className =
      'script-manager-swatch' +
      (Option.Hex ? '' : ' group-colour-none') +
      (Option.Index === Current ? ' selected' : '');
    btn.title = Option.Label;
    btn.setAttribute('aria-label', `${Option.Label} tint`);
    if (Option.Hex) btn.style.background = Option.Hex;
    btn.addEventListener('click', async () => {
      if (btn.classList.contains('selected')) return;
      const [Err] = await window.API.SetGroupColour(Number(Group.GroupID), Option.Index);
      if (Err) {
        await Notify(String(Err), 'error');
        return;
      }
      Group.Colour = Option.Index;
      Container.querySelectorAll('.script-manager-swatch').forEach((s) =>
        s.classList.remove('selected')
      );
      btn.classList.add('selected');
    });
    Container.appendChild(btn);
  }
}

export async function OpenGroupManagerEditor(
  GroupID: number,
  Relaunching = false,
  PrefetchedGroups: GroupView[] | null = null
) {
  let Groups = Array.isArray(PrefetchedGroups) ? PrefetchedGroups : await window.API.GetAllGroups();
  if (!Array.isArray(Groups)) Groups = [];

  const Group = Groups.find((G) => Number(G.GroupID) === Number(GroupID));
  if (!Group) {
    await Notify('Group not found.', 'error');
    return;
  }

  GroupManagerEditingGroupID = Number(Group.GroupID);
  GroupManagerRenameLastSavedTitle = String(Group.Title || '').trim();
  if (GroupManagerRenameDebounceTimer) {
    clearTimeout(GroupManagerRenameDebounceTimer);
    GroupManagerRenameDebounceTimer = null;
  }

  $('#GROUP_MANAGER_EDITOR_NAME').val(Group.Title || '');
  $('#GROUP_MANAGER_EDITOR_GROUPID').val(String(Group.GroupID));
  $('#GROUP_MANAGER_EDITOR_SLUG').val(Group.Slug || '');
  $('#GROUP_MANAGER_EDITOR_WIDTH')
    .html(
      BuildGroupWidthOptions(Group, ParseGroupColumnCount(Settings))
        .map((Option) => `<option value="${Safe(Option.Value)}">${Safe(Option.Label)}</option>`)
        .join('')
    )
    .val(GetGroupWidthValue(Group));
  $('#GROUP_MANAGER_EDITOR_KEYBIND').val(Group.KeyBind || '');
  RenderGroupManagerEditorColourSwatches(Group);

  const Clients = await ResolveGroupManagerEntities(Group.GroupID);
  $('#GROUP_MANAGER_EDITOR_CLIENT_LIST').html(
    RenderGroupManagerEditorClientRows(Clients, Number(Group.GroupID))
  );

  BindGroupManagerEditorHandlers(Groups);

  if (!Relaunching) {
    closeModal('SHOWTRAK_MODAL_GROUPMANAGER');
  }
  openModal('SHOWTRAK_MODAL_GROUP_EDITOR');
}

// Resolves true once the group is gone and the editor has given way to the
// group list; on failure the operator is told why and the editor stays open.
export async function DeleteGroup(GroupID: number): Promise<boolean> {
  const [Err] = ((await window.API.DeleteGroup(GroupID)) || []) as [unknown, unknown];
  if (Err) {
    await Notify(`Failed to delete group: ${Err}`, 'error');
    return false;
  }
  closeModal('SHOWTRAK_MODAL_GROUP_EDITOR');
  await OpenGroupManager(true);
  await Notify('Group deleted.', 'success');
  return true;
}

export async function PersistGroupManagerOrder() {
  const Container = document.getElementById('GROUP_MANAGER_SORTABLE_LIST');
  if (!Container) return true;

  const OrderedGroupIDs = [...Container.querySelectorAll('.GROUP_MANAGER_GROUP_ITEM')]
    .map((el) => parseInt(el.getAttribute('data-groupid') || '', 10))
    .filter((id) => Number.isFinite(id));

  if (!OrderedGroupIDs.length) return true;

  const [Err] = await window.API.SetGroupListOrder(OrderedGroupIDs);
  if (Err) {
    await Notify(`Failed to reorder groups: ${Err}`, 'error');
    return false;
  }

  return true;
}

export async function OpenGroupManager(Relaunching = false) {
  if (!Relaunching) await CloseAllModals();

  let Groups = await window.API.GetAllGroups();
  if (!Array.isArray(Groups)) Groups = [];

  function FormatGroupKeyBindLabel(KeyBind: string | null | undefined) {
    const Code = String(KeyBind || '').trim();
    const Match = Code.match(/^(Digit|Numpad)([0-9])$/);
    if (!Match) return '';
    const Source = Match[1] === 'Numpad' ? 'NP' : 'KB';
    return `${Source} ${Match[2]}`;
  }

  $('#GROUP_MANAGER_GROUP_LIST').html(
    '<div id="GROUP_MANAGER_SORTABLE_LIST" class="d-grid gap-2"></div>'
  );

  for (const Group of Groups) {
    const GroupMembers = GetGroupManagerMembers(Group.GroupID);
    const GroupID = parseInt(String(Group.GroupID), 10);
    const KeyBindLabel = FormatGroupKeyBindLabel(Group.KeyBind);
    const KeyBindBadge = KeyBindLabel
      ? `<span class="group-manager-keybind-indicator" title="Selection keybind: ${Safe(
          Group.KeyBind
        )}">${Safe(KeyBindLabel)}</span>`
      : '';

    $('#GROUP_MANAGER_SORTABLE_LIST').append(`
      <div class="GROUP_MANAGER_GROUP_ITEM p-3 rounded bg-ghost d-flex align-items-center gap-2" data-groupid="${GroupID}" draggable="true">
        <span class="group-manager-grip" title="Drag to reorder"><i class="bi bi-grip-vertical"></i></span>
        <button type="button" class="GROUP_MANAGER_GROUP_OPEN d-flex justify-content-between align-items-center w-100 border-0" draggable="false">
          <span class="GROUP_MANAGER_GROUP_TITLE text-bold text-start">${Safe(Group.Title)}</span>
          <div class="d-flex align-items-center gap-2">
            ${KeyBindBadge}
            <span class="badge bg-ghost-light text-light">
              ${GroupMembers.length} ${GroupMembers.length == 1 ? 'Member' : 'Members'}
            </span>
            <i class="bi bi-chevron-right group-manager-chevron"></i>
          </div>
        </button>
      </div>
    `);
  }

  const DefaultGroupMembers = GetGroupManagerMembers(null);
  $('#GROUP_MANAGER_GROUP_LIST').append(`
    <div class="GROUP_MANAGER_GROUP_ITEM GROUP_MANAGER_GROUP_ITEM_DEFAULT d-flex justify-content-between align-items-center p-3 rounded bg-ghost">
      <span class="GROUP_MANAGER_GROUP_TITLE text-start">Default Group</span>
      <div class="d-flex align-items-center gap-2">
        <span class="badge bg-ghost-light text-light">
          ${DefaultGroupMembers.length} ${DefaultGroupMembers.length == 1 ? 'Member' : 'Members'}
        </span>
        <span class="text-muted text-sm">Locked</span>
      </div>
    </div>
  `);

  const SortableContainer = document.getElementById('GROUP_MANAGER_SORTABLE_LIST');
  if (SortableContainer) EnableDragReorder(SortableContainer, '.GROUP_MANAGER_GROUP_ITEM');

  $('#GROUP_MANAGER_GROUP_LIST')
    .off('dragstart.groupmanager dragend.groupmanager', '.GROUP_MANAGER_GROUP_ITEM')
    .on('dragstart.groupmanager', '.GROUP_MANAGER_GROUP_ITEM', function (this: HTMLElement, Event) {
      this.classList.add('dragging');
      this.dataset.dragged = '';
      try {
        const DragEv = Event.originalEvent as DragEvent | undefined;
        DragEv!.dataTransfer!.effectAllowed = 'move';
        DragEv!.dataTransfer!.setData('text/plain', this.getAttribute('data-groupid') || '');
      } catch {
        // Some platforms require setData; ignore failures.
      }
    })
    .on('dragend.groupmanager', '.GROUP_MANAGER_GROUP_ITEM', async function (this: HTMLElement) {
      this.classList.remove('dragging');
      this.dataset.dragged = '1';
      await PersistGroupManagerOrder();
    })
    // Clicking anywhere on a (non-default) group row opens its editor, not just
    // the chevron button. A drag leaves dataset.dragged==='1' so the click that
    // ends a reorder does not also open the editor.
    .off('click', '.GROUP_MANAGER_GROUP_ITEM:not(.GROUP_MANAGER_GROUP_ITEM_DEFAULT)')
    .on(
      'click',
      '.GROUP_MANAGER_GROUP_ITEM:not(.GROUP_MANAGER_GROUP_ITEM_DEFAULT)',
      async function (this: HTMLElement) {
        if (this.dataset.dragged === '1') {
          this.dataset.dragged = '';
          return;
        }

        const GroupID = parseInt(this.getAttribute('data-groupid') || '', 10);
        if (!Number.isFinite(GroupID)) return;
        await OpenGroupManagerEditor(GroupID, false, Groups);
      }
    );

  $('#GROUP_MANAGER_NEW_GROUP')
    .off('click')
    .on('click', function () {
      OpenGroupCreationModal();
    });

  openModal('SHOWTRAK_MODAL_GROUPMANAGER');
}
