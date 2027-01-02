// Right-click / mobile context-menu wiring: when the menu opens, on what, and what
// running a row does to the selection. Its mechanics are in ./context-menu-view, what it
// offers for a selection is built in ./context-menu-options. init.ts calls
// wireContextMenu() from WireGlobalUI.
import { Selected } from './state';
import { GetSettingValue } from './settings';
import { ClearSelection, Select } from './selection';
import { BuildContextMenuOptions, type ContextMenuOption } from './context-menu-options';
import {
  BindContextMenuKeyboard,
  PositionContextMenu,
  RenderContextMenuOptions,
  WireMenuMechanics,
} from './context-menu-view';
import { LongPressTracker } from './lib/long-press';
import type { MenuQuestions } from './menu-questions';

// Run a row's action, then clear the selection when UI_CLEAR_SELECTION_AFTER_ACTION
// is on. The setting is global, but only the surface whose menu ran the action
// clears, and only its own selection: selection never leaves the renderer, and
// OSC/SDK-triggered runs don't come through here. A confirmation the user backed
// out of resolves to false and keeps the selection.
export async function RunContextMenuOption(option: ContextMenuOption, Ask?: MenuQuestions) {
  const Result = await option.Action!(Ask);
  if (!option.ActsOnSelection || Result === false) return;
  if (await GetSettingValue('UI_CLEAR_SELECTION_AFTER_ACTION')) ClearSelection();
}

export function wireContextMenu() {
  const $menu = $('#SHOWTRAK_CONTEXT_MENU');
  const LastPointerType = WireMenuMechanics($menu);
  const longPress = wireTouchLongPress();
  $(document).on('contextmenu', 'html', async function (this: HTMLElement, e) {
    e.preventDefault();
    // A platform-fired contextmenu (originalEvent present; our synthetic
    // triggers have none) that duplicates a touch long-press we already
    // opened the menu for is dropped.
    if (e.originalEvent && longPress.OnNativeContextMenu()) return;

    let $tile = $(e.target).closest('.SHOWTRAK_PC');
    // A monitored-item row (list view) stands for its client or terminal.
    if ($tile.hasClass('CLIENT_ITEM')) {
      $tile = $(
        `.SHOWTRAK_PC[data-uuid="${CSS.escape(String($tile.attr('data-owner-id') || ''))}"]`
      ).first();
    }
    if ($tile.length) {
      const TileUUID = $tile.attr('data-uuid');
      // Client, monitoring and dummy tiles are all selectable targets; groups
      // are not. Right-clicking a not-yet-selected tile narrows the selection
      // to just that tile before the menu is built.
      // A check row held by its selected target counts as selected: the menu
      // opens on the current selection rather than narrowing it to the check.
      const IsSelectableTile = TileUUID && !$tile.hasClass('GROUP');
      const IsHeldByParent = $tile.hasClass('PARENT_SELECTED');
      if (IsSelectableTile && !IsHeldByParent && !Selected.includes(TileUUID)) {
        ClearSelection();
        Select(TileUUID);
      }
    }

    const Options = await BuildContextMenuOptions();

    RenderContextMenuOptions($menu, Options, LastPointerType, (Index) => {
      void RunContextMenuOption(Options[Index]!);
    });
    PositionContextMenu($menu, e);

    BindContextMenuKeyboard($menu);

    $menu.data('target', this);
    return;
  });
  // Mobile "Actions" button (bottom bar): open the context menu centred in the
  // UI. It reuses the exact same handler as a right-click by triggering a
  // synthetic `contextmenu` event with client coords at the viewport centre.
  $(document).on('click', '#MOBILE_ACTIONS_BTN', function (e) {
    e.preventDefault();
    e.stopPropagation();
    const centerX = Math.floor((window.innerWidth || $(window).width() || 0) / 2);
    const centerY = Math.floor((window.innerHeight || $(window).height() || 0) / 2);
    const evt = $.Event('contextmenu');
    evt.pageX = centerX + (window.scrollX || window.pageXOffset || 0);
    evt.pageY = centerY + (window.scrollY || window.pageYOffset || 0);
    evt.clientX = centerX;
    evt.clientY = centerY;
    $('html').trigger(evt);
  });
}

// Elements where a long-press must keep its native meaning: text fields need
// the selection/paste callout, the menu itself is already open, and draggable
// tiles (edit mode) use long-press to start the drag.
const LONG_PRESS_EXCLUDED =
  'input, textarea, select, [contenteditable="true"], #SHOWTRAK_CONTEXT_MENU, [draggable="true"]';

// Touch/pen long-press opens the context menu, for iPadOS where WebKit never
// fires `contextmenu` from a touch (see lib/long-press.ts). The menu is opened
// by triggering the same synthetic `contextmenu` the Actions button and
// keyboard shortcuts use, dispatched on whatever is under the finger NOW;
// tiles re-render on live status updates, so the pointerdown target may have
// been replaced during the hold.
function wireTouchLongPress(): LongPressTracker {
  const tracker = new LongPressTracker(
    (clientX, clientY) => {
      const target = document.elementFromPoint(clientX, clientY) || document.documentElement;
      const evt = $.Event('contextmenu');
      evt.clientX = clientX;
      evt.clientY = clientY;
      evt.pageX = clientX + (window.scrollX || window.pageXOffset || 0);
      evt.pageY = clientY + (window.scrollY || window.pageYOffset || 0);
      $(target).trigger(evt);
    },
    {
      now: () => Date.now(),
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    }
  );

  document.addEventListener(
    'pointerdown',
    (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (target && target.closest(LONG_PRESS_EXCLUDED)) return;
      tracker.PointerDown(ev);
    },
    { passive: true }
  );
  document.addEventListener('pointermove', (ev) => tracker.PointerMove(ev), { passive: true });
  document.addEventListener('pointerup', (ev) => tracker.PointerUp(ev), { passive: true });
  document.addEventListener('pointercancel', () => tracker.Cancel(), { passive: true });
  document.addEventListener('dragstart', () => tracker.Cancel(), true);
  window.addEventListener('blur', () => tracker.Cancel());
  // Capture phase on window so the lift-click is stopped before the tile
  // selection toggle and the document-level "click anywhere closes the menu"
  // handler can see it.
  window.addEventListener(
    'click',
    (ev) => {
      if (!tracker.ShouldSwallowClick()) return;
      ev.preventDefault();
      ev.stopPropagation();
    },
    true
  );
  return tracker;
}
