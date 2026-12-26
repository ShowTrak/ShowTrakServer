// The Preferences tab rail: one tab per section in the content column, with
// only the active section shown. Rebuilt whenever the set of sections can have
// changed (./settings, ./settings-remote).
import { ResolveSettingsTab } from '@showtrak/protocol/ui/settings-tabs';
import { Safe } from './utils';

// The category whose section is showing. Kept across rebuilds (every settings
// push can rebuild the rail) and reset to the first category on each open.
let ActiveSettingsTab: string | null = null;

// (Re)build the left-hand tab rail from the sections currently in the content
// column. Each section carries `data-nav-key` / `data-nav-title`; only the active
// one is shown, as in the Client Info modal.
export function BuildSettingsNav() {
  const $content = $('#SETTINGS_CONTENT');
  const $nav = $('#SETTINGS_NAV');
  if (!$nav.length || !$content.length) return;

  // Groups hidden by ApplySettingDependencies get no tab.
  const sections = $content.find('.settings-section[data-nav-title]:not(.d-none)').toArray();
  $nav.empty();

  // A single (or no) category needs no tabs; reclaim the space and show it all.
  const Tabbed = sections.length > 1;
  $('#SHOWTRAK_MODAL_SETTINGS .modal-body').toggleClass('is-tabbed', Tabbed);
  if (!Tabbed) {
    $nav.hide();
    $content.find('.settings-section').removeClass('is-inactive-tab');
    return;
  }
  $nav.show();

  for (const section of sections) {
    const key = section.getAttribute('data-nav-key') || '';
    const title = section.getAttribute('data-nav-title') || '';
    $nav.append(
      `<button type="button" class="settings-nav-item" role="tab" aria-selected="false" data-nav-target="${Safe(key)}">${Safe(title)}</button>`
    );
  }

  ActiveSettingsTab = ResolveSettingsTab(
    ActiveSettingsTab,
    sections.map((section) => section.getAttribute('data-nav-key') || '')
  );
  ApplySettingsTab();

  // Namespaced so repeated rebuilds replace rather than stack the handlers.
  $nav
    .off('click.settingstabs')
    .on('click.settingstabs', '.settings-nav-item', function (this: HTMLElement) {
      const Key = this.getAttribute('data-nav-target');
      if (Key === ActiveSettingsTab) return;
      ActiveSettingsTab = Key;
      ApplySettingsTab();
      // A new pane starts at its top, not wherever the last one was scrolled to.
      $content.scrollTop(0);
    });
  $('#SHOWTRAK_MODAL_SETTINGS')
    .off('show.bs.modal.settingstabs')
    .on('show.bs.modal.settingstabs', ResetSettingsTab);
}

function ApplySettingsTab() {
  $('#SETTINGS_NAV .settings-nav-item').each(function () {
    const IsActive = this.getAttribute('data-nav-target') === ActiveSettingsTab;
    $(this)
      .toggleClass('active', IsActive)
      .attr('aria-selected', IsActive ? 'true' : 'false');
  });
  $('#SETTINGS_CONTENT .settings-section[data-nav-title]').each(function () {
    $(this).toggleClass('is-inactive-tab', this.getAttribute('data-nav-key') !== ActiveSettingsTab);
  });
}

/** The category that is showing, by its `data-nav-key`. */
export function GetActiveSettingsTab(): string | null {
  return ActiveSettingsTab;
}

// Each open of Preferences starts on the first category.
function ResetSettingsTab() {
  ActiveSettingsTab = $('#SETTINGS_NAV .settings-nav-item').first().attr('data-nav-target') ?? null;
  ApplySettingsTab();
  $('#SETTINGS_CONTENT').scrollTop(0);
}
