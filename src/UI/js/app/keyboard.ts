import { AlertActionsEnabled, Capabilities, ConfirmDialogActive, ViewMode } from './state';
import { SetAlertActionsEnabled, SetViewMode } from './mode';
import { NextViewMode } from './lib/list-view';
import { SetListTargetsExpanded } from './list-view';
import { ClearListSearch, OpenListSearch } from './list-filter';
import { HandleNonFatalError } from './utils';
import { ShowShortcutsModal } from './dnd';
import { AlertsVisible, DismissAllAlerts, ToggleAlertsTray } from './alerts-tray';
import {
  ClearSelection,
  GetIdentifyingUUIDs,
  SelectAll,
  StopIdentifyingForUUIDs,
} from './selection-init';

// Open the context menu centred in the window, as a right-click there would.
// `ErrorLabel` names the shortcut in the non-fatal error report.
function OpenContextMenuAtCentre(ErrorLabel: string): void {
  try {
    const pageWidth = $(window).width() || 0;
    const pageHeight = $(window).height() || 0;
    const centerX = Math.floor(pageWidth / 2);
    const centerY = Math.floor(pageHeight / 2);
    const evt = $.Event('contextmenu');
    evt.pageX = centerX;
    evt.pageY = centerY;
    // The menu is position:fixed and positions from clientX/clientY, so set
    // those too (the width/height here are already viewport-relative).
    evt.clientX = centerX;
    evt.clientY = centerY;
    $('html').trigger(evt);
  } catch (err) {
    HandleNonFatalError(ErrorLabel, err);
  }
}

// Core cogs menu shortcuts that click a menu button, in the order they are
// matched: whether Shift is held, the key, and the button.
const MENU_BUTTON_SHORTCUTS: ReadonlyArray<{ Shift: boolean; Key: string; ButtonID: string }> = [
  // Show Mode
  { Shift: false, Key: '1', ButtonID: 'MODE_BTN_SHOW' },
  // Edit Mode
  { Shift: false, Key: '2', ButtonID: 'MODE_BTN_EDIT' },
  // Save
  { Shift: false, Key: 's', ButtonID: 'SHOWTRAK_MODEL_CORE_SAVE' },
  // Save As
  { Shift: true, Key: 's', ButtonID: 'SHOWTRAK_MODEL_CORE_SAVEAS' },
  // Open
  { Shift: false, Key: 'o', ButtonID: 'SHOWTRAK_MODEL_CORE_OPEN' },
  // New Show
  { Shift: false, Key: 'n', ButtonID: 'SHOWTRAK_MODEL_CORE_NEW' },
  // Preferences
  { Shift: false, Key: ',', ButtonID: 'SHOWTRAK_MODEL_CORE_OPEN_SETTINGS' },
  // LAN Discovery Wizard
  { Shift: false, Key: 'l', ButtonID: 'ADD_TARGET_BROWSE_ACTION' },
];

function IsEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
      Boolean(target.closest('[contenteditable=""], [contenteditable="true"]')))
  );
}

// Core cogs menu shortcuts (Cmd on macOS, Ctrl on Windows/Linux), for a key
// pressed with Ctrl/Cmd but not Alt, and not repeating. True when the key is
// one of them, so nothing else handles it.
function HandleCoreMenuShortcut(e: KeyboardEvent): boolean {
  const key = e.key.toLowerCase();

  for (const Shortcut of MENU_BUTTON_SHORTCUTS) {
    if (e.shiftKey === Shortcut.Shift && key === Shortcut.Key) {
      e.preventDefault();
      document.getElementById(Shortcut.ButtonID)?.click();
      return true;
    }
  }

  // List view: expand (Right) or collapse (Left) monitoring targets into
  // their checks: the selected targets, or all of them with none selected.
  if (!e.shiftKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    if (SetListTargetsExpanded(e.key === 'ArrowRight')) e.preventDefault();
    return true;
  }

  // Filter the rows by name, tag, address or group.
  if (!e.shiftKey && key === 'f') {
    if (OpenListSearch()) e.preventDefault();
    return true;
  }

  // Cycle the view mode: Grid -> Compact -> List
  if (!e.shiftKey && key === 'e') {
    e.preventDefault();
    SetViewMode(NextViewMode(ViewMode));
    return true;
  }
  return false;
}

// Best-effort global clear for identify mode. This intentionally does not
// block other shortcut behavior.
function ClearIdentifyingViaShortcut() {
  try {
    const IDs = GetIdentifyingUUIDs();
    if (Array.isArray(IDs) && IDs.length > 0) {
      StopIdentifyingForUUIDs(IDs);
    }
  } catch (err) {
    HandleNonFatalError('Keyboard:ClearIdentifying', err);
  }
}

// Alerts tray shortcuts
function HandleAlertsTrayShortcut(e: KeyboardEvent): void {
  try {
    // Keyboard Shortcuts menu: Ctrl+K
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      ShowShortcutsModal();
      return;
    }
    // Toggle alert actions enabled/disabled: Ctrl+T
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 't') {
      if (!Capabilities.canToggleAlertActions) return;
      e.preventDefault();
      SetAlertActionsEnabled(!AlertActionsEnabled);
      return;
    }
    // Toggle alerts panel: Ctrl+Y
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      ToggleAlertsTray();
      return;
    }
    // Dismiss all alerts: Ctrl+U (global)
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'u') {
      e.preventDefault();
      DismissAllAlerts();
      return;
    }
    // Close alerts tray: Esc, only if open
    if (AlertsVisible && e.key === 'Escape') {
      e.preventDefault();
      ToggleAlertsTray(false);
      return;
    }
  } catch (err) {
    HandleNonFatalError('Keyboard:AlertsShortcuts', err);
  }
}

// Called by the bootstrap orchestrator in main.ts, never at import time.
export function InitKeyboard() {
  document.addEventListener('keydown', function (e) {
    // Suppress global shortcuts while a confirmation prompt is active
    if (ConfirmDialogActive) {
      return;
    }

    // Keep native text-editing shortcuts (e.g. Cmd/Ctrl+A) inside editable fields.
    if (IsEditableTarget(e.target)) {
      return;
    }

    // Core cogs menu shortcuts (Cmd on macOS, Ctrl on Windows/Linux)
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.repeat && HandleCoreMenuShortcut(e)) {
      return;
    }

    // Ctrl/Cmd + Shift + M opens context menu centered
    if (
      (e.ctrlKey || e.metaKey) &&
      e.shiftKey &&
      !e.altKey &&
      !e.repeat &&
      e.key.toLowerCase() === 'm'
    ) {
      e.preventDefault();
      OpenContextMenuAtCentre('Keyboard:OpenContextMenuCenter');
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      ClearListSearch();
      ClearIdentifyingViaShortcut();
      return ClearSelection();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      return SelectAll();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      ClearIdentifyingViaShortcut();
      return ClearSelection();
    }
    // Open context menu via keyboard: standard Windows bindings
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      OpenContextMenuAtCentre('Keyboard:OpenContextMenuHotkey');
      return;
    }

    HandleAlertsTrayShortcut(e);
  });
}
