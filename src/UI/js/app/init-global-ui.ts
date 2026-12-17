// Global UI wiring (WireGlobalUI): the document-level handlers for the copy
// buttons, selection, group keybinds, tile clicks and double-clicks, the
// context menu and the execution toast. Split out of init.ts, which re-exports
// it; see there for where the bootstrap calls it.
import { CloseExecutionConsole } from './execution-console';
import { __LastGroups } from './state';
import { HandleNonFatalError } from './utils';
import {
  OpenDummyClientHistory,
  OpenFreeKioskTerminalHistory,
  OpenMonitoringTargetHistory,
} from './monitoring';
import {
  GetIdentifyingUUIDs,
  DismissExecutionToast,
  StopIdentifyingForUUIDs,
  UpdateIdentifyStatusBanner,
} from './selection-init';
import { OpenClientInfo } from './client-info-modal';
import { ClearSelection, SelectByGroup, ToggleSelection } from './selection';
import { wireAppUpdates } from './wire-app-updates';
import { wireContextMenu } from './wire-context-menu';

// Global UI wiring: context menu, tile clicks, group keybinds, app-update
// modal and the identify banner. Unchanged from the former jQuery
// document-ready IIFE, in the same order.
export async function WireGlobalUI() {
  WireCopyFieldButtons();
  WireSelectionControls();
  wireAppUpdates();
  WireTileClicks();
  wireContextMenu();

  // Close execution toast on Escape
  $(document).on('keydown.execToast', function (e) {
    if (e.key === 'Escape') {
      // Escape steps back out of an execution's console before closing the panel.
      if (CloseExecutionConsole()) return;
      DismissExecutionToast();
    }
  });

  UpdateIdentifyStatusBanner();
}

function WireCopyFieldButtons() {
  // Copy-to-clipboard for readonly editor fields and inline values
  $(document).on('click', '.copy-field-btn', async function (e) {
    e.preventDefault();
    e.stopPropagation();
    const direct = $(this).attr('data-copy');
    let value = null;
    if (direct && String(direct).length > 0) {
      value = String(direct);
    } else {
      const targetSel = $(this).attr('data-target');
      const $input = targetSel ? $(targetSel) : null;
      if (!$input || $input.length === 0) return false;
      value = String($input.val() || '').trim();
    }
    if (!value) return false;
    try {
      await navigator.clipboard.writeText(value);
      // quick feedback: icon swap
      const $icon = $(this).find('i');
      const prev = $icon.attr('class');
      $icon.attr('class', 'bi bi-clipboard-check');
      setTimeout(() => {
        $icon.attr('class', prev || '');
      }, 900);
    } catch (e) {
      HandleNonFatalError('Clipboard:CopyField', e);
    }
    return false;
  });
}

// Clearing the selection, stopping every identify, and selecting a group by
// its title or its keybind.
function WireSelectionControls() {
  $(document).on('click', '#SELECTION_STATUS, #MOBILE_CLEAR_SELECTION_BTN', function () {
    ClearSelection();
  });

  $(document).on('click', '#IDENTIFY_STOP_ALL_BUTTON', async function (e) {
    e.preventDefault();
    try {
      await StopIdentifyingForUUIDs(GetIdentifyingUUIDs());
    } catch (err) {
      HandleNonFatalError('SelectionInit:StopIdentifyAll', err);
    } finally {
      UpdateIdentifyStatusBanner();
    }
  });

  $(document).on('click', '.GROUP_TITLE_CLICKABLE[data-groupid]', function (e) {
    e.preventDefault();
    const groupId = $(this).attr('data-groupid');
    SelectByGroup(groupId);
  });

  // Global keybinds: toggle a group's selection when its assigned keyboard/numpad
  // number is pressed. Ignored while typing in a field or while a modal is open.
  $(document).on('keydown.groupKeybind', function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey || (e as unknown as KeyboardEvent).repeat) return;

    const Target = e.target as unknown as HTMLElement | null;
    if (Target) {
      const Tag = String(Target.tagName || '').toUpperCase();
      if (Tag === 'INPUT' || Tag === 'TEXTAREA' || Tag === 'SELECT' || Target.isContentEditable) {
        return;
      }
    }

    if (document.querySelector('.modal.show')) return;

    const Groups = Array.isArray(__LastGroups) ? __LastGroups : [];
    const Match = Groups.find((Group) => Group && Group.KeyBind === e.code);
    if (!Match) return;

    e.preventDefault();
    SelectByGroup(Match.GroupID);
  });
}

function WireTileClicks() {
  // Open client editor from cog without affecting selection
  $(document).on('click', '.CLIENT_TILE_COG', function (e) {
    e.preventDefault();
    e.stopPropagation();
    // Monitoring targets open their view modal on the Settings tab
    if ($(this).hasClass('MONITOR_TILE_COG')) {
      const tid = $(this).closest('.SHOWTRAK_PC').attr('data-target-id');
      if (tid) OpenMonitoringTargetHistory(parseInt(tid, 10), { Tab: 'settings' });
      return false;
    }
    // Dummy clients open their view modal on the Settings tab
    if ($(this).hasClass('DUMMY_TILE_COG')) {
      const duid = $(this).closest('.SHOWTRAK_PC').attr('data-dummy-uuid');
      if (duid) OpenDummyClientHistory(duid, { Tab: 'settings' });
      return false;
    }
    // FreeKiosk terminals use their own editor
    if ($(this).hasClass('FREEKIOSK_TILE_COG')) {
      const kuid = $(this).closest('.SHOWTRAK_PC').attr('data-kiosk-uuid');
      if (kuid) OpenFreeKioskTerminalHistory(kuid, { Tab: 'settings' });
      return false;
    }
    // Clients (ShowTrak and SDK alike) open their view modal on the Info tab
    const uuid = $(this).closest('.SHOWTRAK_PC').attr('data-uuid');
    if (uuid) OpenClientInfo(uuid, { Tab: 'info' });
    return false;
  });
  $(document).on('click', '.SHOWTRAK_PC', function (e) {
    e.preventDefault();
    // A monitored-item row (list view) is read-only: nothing to select.
    if ($(this).hasClass('CLIENT_ITEM')) return false;
    // A check row whose target is selected is selected through it, and stays
    // so until the target is deselected.
    if ($(this).hasClass('PARENT_SELECTED')) return false;
    // Monitoring, dummy and FreeKiosk tiles are selectable via their prefixed
    // data-uuid (monitor:/dummy:/kiosk:), so the context menu can offer
    // per-type actions.
    if ($(this).hasClass('MONITOR') || $(this).hasClass('DUMMY') || $(this).hasClass('FREEKIOSK')) {
      const TileUUID = $(this).attr('data-uuid');
      if (TileUUID) ToggleSelection(TileUUID);
      return false;
    }
    // Pending-adoption tiles are selectable (for Identify), but clicking the
    // Adopt button must not toggle selection.
    if ($(this).hasClass('PENDING')) {
      if ($(e.target).closest('.ADOPT_BTN, [data-type="PENDING_ACTION"]').length) return false;
      const PendingUUID = $(this).attr('data-uuid');
      if (PendingUUID) ToggleSelection(PendingUUID);
      return false;
    }
    const UUID = $(this).attr('data-uuid');
    ToggleSelection(UUID);
    return;
  });
  // Double-click opens read-only info/history views (not editors)
  $(document).on('dblclick', '.SHOWTRAK_PC', function (e) {
    e.preventDefault();
    e.stopPropagation();
    // Ignore dblclick on pending-adoption tiles
    if ($(this).hasClass('PENDING')) return false;
    // A monitored-item row (list view) opens its client's or terminal's view.
    if ($(this).hasClass('CLIENT_ITEM')) {
      const owner = String($(this).attr('data-owner-id') || '');
      if (owner.startsWith('kiosk:')) OpenFreeKioskTerminalHistory(owner.slice('kiosk:'.length));
      else if (owner) OpenClientInfo(owner);
      return false;
    }
    // A check row (list view) opens its target's view, where its history is.
    if ($(this).hasClass('MONITOR_CHECK')) {
      const tid = $(this).attr('data-target-id');
      if (tid) OpenMonitoringTargetHistory(parseInt(tid, 10));
      return false;
    }
    // Monitoring tiles always open history on dblclick; edit mode uses the cog.
    if ($(this).hasClass('MONITOR')) {
      const tid = $(this).attr('data-target-id');
      if (tid) {
        OpenMonitoringTargetHistory(parseInt(tid, 10));
      }
      return false;
    }
    // Dummy tiles open uptime history on dblclick
    if ($(this).hasClass('DUMMY')) {
      const duid = $(this).attr('data-dummy-uuid');
      if (duid) OpenDummyClientHistory(duid);
      return false;
    }
    // FreeKiosk tiles open the full metric view on dblclick
    if ($(this).hasClass('FREEKIOSK')) {
      const kuid = $(this).attr('data-kiosk-uuid');
      if (kuid) OpenFreeKioskTerminalHistory(kuid);
      return false;
    }
    const uuid = $(this).attr('data-uuid');
    if (uuid) OpenClientInfo(uuid);
    return false;
  });
}
