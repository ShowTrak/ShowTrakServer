import {
  AlertActionsEnabled,
  Capabilities,
  SettingDebounceTimers,
  Settings,
  SettingsGroups,
  setSettings,
  setSettingsGroups,
} from './state';
import {
  ApplyStartupViewMode,
  InitMobileView,
  RenderAlertActionsToggle,
  RenderMode,
  SetAlertActionsEnabled,
  WireViewModeToggle,
} from './mode';
import { GetAlertVolume, HandleNonFatalError, Safe } from './utils';
import { FormatSettingValue } from '@showtrak/protocol/ui/settings-tabs';
import { GROUP_COLOUR_SATURATION_KEY, ParseGroupColourScale } from './lib/client-list-layout';
import type { SettingGroupView, SettingView } from '@showtrak/protocol';
import { RenderSettingControl } from './settings-controls';
import { BuildSettingsNav } from './settings-nav';
import { RenderPairedDevicesSection, RenderRemoteAccessSection } from './settings-remote';
// Wires the mode/view/alert-action buttons and fetches initial settings +
// mode state. Formerly a DOMContentLoaded handler; InitSettings() calls it
// directly (fire-and-forget) once the bootstrap orchestrator runs; the DOM is
// already parsed at that point on both surfaces.
async function WireSettingsControls() {
  // Wire new button group
  const btnShow = document.getElementById('MODE_BTN_SHOW');
  const btnEdit = document.getElementById('MODE_BTN_EDIT');
  const btnAlertActions = document.getElementById('ALERT_ACTIONS_TOGGLE_BTN');

  try {
    const initialSettings = await window.API.GetSettings();
    if (Array.isArray(initialSettings)) {
      setSettings(initialSettings);
    }
  } catch (err) {
    HandleNonFatalError('Settings:InitSettings', err);
  }

  // Settings first, so the page opens straight into the Default View.
  ApplyStartupViewMode(Settings.find((s) => s && s.Key === 'UI_DEFAULT_VIEW')?.Value);
  WireViewModeToggle();
  // Lock to the compact mobile layout when the viewport is narrow, and keep it
  // in sync as the viewport / orientation changes.
  InitMobileView();

  if (btnShow && !btnShow.dataset.bound) {
    btnShow.addEventListener('click', async () => {
      if (!Capabilities.showModeToggle) return;
      await window.API.SetMode('SHOW');
    });
    btnShow.dataset.bound = '1';
  }
  if (btnEdit && !btnEdit.dataset.bound) {
    btnEdit.addEventListener('click', async () => {
      if (!Capabilities.showModeToggle) return;
      await window.API.SetMode('EDIT');
    });
    btnEdit.dataset.bound = '1';
  }
  if (btnAlertActions && !btnAlertActions.dataset.bound) {
    btnAlertActions.addEventListener('click', async () => {
      if (!Capabilities.canToggleAlertActions) return;
      await SetAlertActionsEnabled(!AlertActionsEnabled);
    });
    btnAlertActions.dataset.bound = '1';
  }
  // Initialize with backend mode
  try {
    const mode = await window.API.GetMode();
    RenderMode(mode);
  } catch (err) {
    HandleNonFatalError('Settings:InitMode', err);
  }
  try {
    const isEnabled = await window.API.GetAlertActionsEnabled();
    RenderAlertActionsToggle(isEnabled);
  } catch (err) {
    HandleNonFatalError('Settings:InitAlertActionsEnabled', err);
    RenderAlertActionsToggle(true);
  }
}

export async function GetSettingValue(Key: string) {
  // Refetch when empty, and tolerate a shim/RPC that returns null or a
  // malformed payload (which previously threw and, since the context menu opens
  // via `await GetSettingValue(...)`, silently aborted the menu).
  if (!Array.isArray(Settings) || Settings.length == 0) {
    const Fetched = await window.API.GetSettings();
    setSettings(Array.isArray(Fetched) ? Fetched : []);
  }
  if (!Array.isArray(Settings)) return null;
  const Setting = Settings.find((s) => s && s.Key === Key);
  if (!Setting) return null;
  return Setting.Value;
}

// The built-in alert sounds. AAC first (~37 KB each); the WAV (~530 KB) is the
// fallback for a browser that cannot play AAC, as Howler plays the first source
// it can. Howler picks by file extension.
const SOUND_SOURCES: Record<string, string[]> = {
  Notification: ['audio/alert_1.m4a', 'audio/alert_1.wav'],
  Alert: ['audio/alert_2.m4a', 'audio/alert_2.wav'],
  Warning: ['audio/alert_3.m4a', 'audio/alert_3.wav'],
};

export const Sounds: Record<string, Howl> = {};

// Never created at import time, and never preloaded: every page load (every
// phone opening the Web UI) used to download and decode all three before
// anything had alerted. The Web UI creates the Howls when it starts (see
// InitSettings), as that is what arms Howler's unlock-on-first-touch for mobile
// browsers, which otherwise refuse to play a sound that a push (not a tap)
// starts. The desktop creates them for the first sound it plays.
function CreateSounds() {
  if (typeof Howl === 'undefined') return;
  for (const [Name, Src] of Object.entries(SOUND_SOURCES)) {
    if (Sounds[Name]) continue;
    Sounds[Name] = new Howl({ src: Src, volume: 0.5, preload: false });
  }
}

/** Play a built-in sound at the alert volume, loading it the first time. */
function PlayBuiltInSound(SoundName: string) {
  CreateSounds();
  const sound = Sounds[SoundName] || Sounds.Notification;
  if (!sound) return;
  // A sound that has never played is fetched now; play() waits for it.
  if (typeof sound.state === 'function' && sound.state() === 'unloaded') sound.load();
  sound.volume(GetAlertVolume());
  sound.play();
}

/**
 * Create the sounds now if this surface needs them armed up front: only the Web
 * UI does (see CreateSounds). On the desktop, the first Howl creates Howler's
 * AudioContext, which starts Chromium's audio service process (about 45 MB) and
 * opens the output device: a cost to pay when the first alert sounds, not on
 * every launch.
 */
export function ArmSounds() {
  if (Capabilities.isWeb) CreateSounds();
}

// Called by the bootstrap orchestrator in main.ts, never at import time.
export function InitSettings() {
  ArmSounds();
  void WireSettingsControls();
  window.API.PlaySound(async (SoundName) => {
    PlayBuiltInSound(SoundName);
  });
  InitSettingsPush();
  // Keep the Remote Access address list current when the host gains or loses a
  // network interface (VLAN NIC up/down, adapter plugged in, VPN, etc.).
  window.API.OnNetworkInterfacesChanged(() => {
    void RenderRemoteAccessSection();
  });
}

export function PreviewSound(SoundName: string) {
  PlayBuiltInSound(SoundName);
}
// Registers the settings push handler (settings modal + remote-access section
// re-render). Kept as a separate registrar so InitSettings can live above
// PreviewSound; body unchanged from the former import-time subscription.
function InitSettingsPush() {
  // The UI_* settings the client list was last laid out with (see below).
  let RenderedLayoutSignature: string | null = null;
  window.API.UpdateSettings(async (NewSettings, NewSettingsGroups) => {
    const Incoming = Array.isArray(NewSettings) ? NewSettings : [];
    const IncomingGroups = Array.isArray(NewSettingsGroups) ? NewSettingsGroups : [];
    // Every SetSetting round-trips back here as a push. Rebuilding the panel on
    // each one would collapse #SETTINGS_CONTENT to zero height, resetting its
    // scroll to the top and dropping keyboard focus mid-edit, so when only
    // values changed, keep the existing controls and just sync them.
    const Structure = ComputeSettingsStructure(Incoming, IncomingGroups);
    const CanReuse = Structure === RenderedStructure && $('#SETTINGS').children().length > 0;
    const RestoreViewState = CaptureSettingsViewState();

    setSettings(NewSettings);
    setSettingsGroups(NewSettingsGroups);

    if (CanReuse) SyncRenderedSettingValues(Incoming);
    else RenderSettingsSections(Structure);
    // BuildSettingsNav runs below, so the rail picks up any group change.
    ApplySettingDependencies();

    // Group colour saturation is pure CSS (the tint's strength reads this
    // variable), so it applies without redrawing the list.
    document.documentElement.style.setProperty(
      '--group-tint-scale',
      String(ParseGroupColourScale(Incoming))
    );

    // Re-render after settings arrive so layout-dependent controls like the group
    // column count pick up UI_GROUP_COLUMN_COUNT on the browser surface. Only the
    // UI_* settings shape the list, and every other setting round-trips here on
    // each change, so the list is redrawn only when one of those moved.
    const LayoutSignature = JSON.stringify(
      Incoming.filter(
        (S) => S && String(S.Key).startsWith('UI_') && S.Key !== GROUP_COLOUR_SATURATION_KEY
      ).map((S) => [S.Key, S.Value])
    );
    if (LayoutSignature !== RenderedLayoutSignature) {
      RenderedLayoutSignature = LayoutSignature;
      try {
        const { ScheduleFullRender } = await import('./client-list');
        ScheduleFullRender();
      } catch (err) {
        HandleNonFatalError('Settings:RefreshAfterUpdate', err);
      }
    }

    // Keep the gated + menu entry in step with its setting. Imported lazily
    // because that module reads back through GetSettingValue below, and a static
    // import either way would make the two modules circular.
    try {
      const { RefreshUnassignedClientMenuVisibility } = await import('./unassigned-clients');
      await RefreshUnassignedClientMenuVisibility();
    } catch (err) {
      HandleNonFatalError('Settings:RefreshUnassignedClientMenu', err);
    }

    // Remote Access section: enumerate Web UI addresses and render list with QR.
    await RenderRemoteAccessSection();
    // Paired devices last, so BuildSettingsNav inside RenderRemoteAccessSection
    // is followed by one final rebuild that sees both sections.
    await RenderPairedDevicesSection();
    BuildSettingsNav();

    RestoreViewState();
  });
}

// Signature of everything about the settings list that affects the markup:
// i.e. everything except the values. Two pushes with the same signature can
// share one rendered DOM.
function ComputeSettingsStructure(
  SettingsList: SettingView[],
  GroupsList: SettingGroupView[]
): string {
  return JSON.stringify([
    GroupsList.map((g) => [g?.Name, g?.Title, g?.ShowWhen, g?.Parent]),
    SettingsList.map((s) => [
      s?.ShowWhen,
      s?.Group,
      s?.Key,
      s?.Title,
      s?.Description,
      s?.Type,
      s?.Min,
      s?.Max,
      s?.Unit,
      s?.Options,
    ]),
  ]);
}

// Structure signature of the controls currently in #SETTINGS, and the setting
// objects their change handlers closed over (keyed by Key). The handlers compare
// against `Setting.Value` as their last-known baseline, so a value-only sync has
// to update these objects as well as the DOM.
let RenderedStructure: string | null = null;
const RenderedSettings = new Map<string, SettingView>();

// Push new values into the already-rendered controls. Anything the user is
// currently editing is left alone: the focused control, and any control with a
// debounced save still pending (its value is already optimistically applied).
function SyncRenderedSettingValues(SettingsList: SettingView[]) {
  const activeId = document.activeElement ? document.activeElement.id : '';
  for (const Incoming of SettingsList) {
    if (!Incoming || typeof Incoming.Key !== 'string') continue;
    const Rendered = RenderedSettings.get(Incoming.Key);
    if (!Rendered) continue;
    const Previous = Rendered.Value;
    Rendered.Value = Incoming.Value;
    if (Previous === Incoming.Value) continue;
    const elementId = `SETTING_${Incoming.Key}`;
    if (activeId === elementId) continue;
    if (SettingDebounceTimers.has(Incoming.Key)) continue;
    const $el = $(`#${elementId}`);
    if (!$el.length) continue;
    if (Incoming.Type === 'BOOLEAN') {
      $el.prop('checked', !!Incoming.Value);
    } else {
      $el.val(String(Incoming.Value ?? ''));
      if (Incoming.Type === 'SLIDER') {
        $(`#${elementId}_VALUE`).text(FormatSettingValue(Incoming.Value, Incoming.Unit));
      }
    }
  }
}

// Progressive disclosure: true when every BOOLEAN setting a ShowWhen list names
// is on (or there is no list). Reads the shared Settings cache, which the change
// handlers update optimistically, so a toggle reveals its children immediately.
function DependenciesMet(ShowWhen: string[] | null | undefined): boolean {
  if (!ShowWhen || !ShowWhen.length) return true;
  return ShowWhen.every((Key) => !!Settings.find((s) => s && s.Key === Key)?.Value);
}

// Show or hide each rendered setting row and group section by its ShowWhen.
// Hiding never touches the value. Returns whether any group's visibility
// changed, as that also changes which tabs the rail should offer.
function ApplySettingDependencies(): boolean {
  $('#SETTINGS [data-setting-key]').each(function () {
    const Setting = RenderedSettings.get(this.getAttribute('data-setting-key') || '');
    $(this).toggleClass('d-none', !DependenciesMet(Setting?.ShowWhen));
  });
  $('#SETTINGS .settings-subsection').each(function () {
    const Group = SettingsGroups.find((g) => g.Name === this.getAttribute('data-group-key'));
    $(this).toggleClass('d-none', !DependenciesMet(Group?.ShowWhen));
  });
  let GroupsChanged = false;
  for (const Group of SettingsGroups) {
    const $section = $('#SETTINGS .settings-section').filter(
      (_, el) => el.getAttribute('data-nav-key') === Group.Name
    );
    if (!$section.length) continue;
    const Hidden = !DependenciesMet(Group.ShowWhen);
    if ($section.hasClass('d-none') === Hidden) continue;
    $section.toggleClass('d-none', Hidden);
    GroupsChanged = true;
  }
  return GroupsChanged;
}

// Called after a control saves locally, so dependents follow without waiting
// for the settings push.
function RefreshSettingDependencies() {
  if (ApplySettingDependencies()) BuildSettingsNav();
}

// Capture scroll position and keyboard focus/caret inside the settings modal,
// returning a restore function to call once the DOM work is done. Emptying a
// scroll container clamps its scrollTop to 0, so even a full rebuild keeps the
// user where they were.
function CaptureSettingsViewState(): () => void {
  const contentEl = document.getElementById('SETTINGS_CONTENT');
  if (!contentEl) return () => {};
  const scrollTop = contentEl.scrollTop;
  const active = document.activeElement;
  const focusedId =
    active instanceof HTMLElement && active.id && contentEl.contains(active) ? active.id : '';
  let selectionStart: number | null = null;
  let selectionEnd: number | null = null;
  if (active instanceof HTMLInputElement) {
    // Throws on input types that have no text selection (number, range, etc.).
    try {
      selectionStart = active.selectionStart;
      selectionEnd = active.selectionEnd;
    } catch {
      /* not a text-selectable input */
    }
  }

  return () => {
    if (contentEl.scrollTop !== scrollTop) contentEl.scrollTop = scrollTop;
    if (!focusedId) return;
    const el = document.getElementById(focusedId);
    if (!el || document.activeElement === el) return;
    el.focus();
    if (el instanceof HTMLInputElement && selectionStart !== null && selectionEnd !== null) {
      try {
        el.setSelectionRange(selectionStart, selectionEnd);
      } catch {
        /* not a text-selectable input */
      }
    }
  };
}

// Build every settings section from scratch and bind its controls.
function RenderSettingsSections(Structure: string) {
  $('#SETTINGS').html('');
  RenderedSettings.clear();
  RenderedStructure = Structure;

  for (const Group of SettingsGroups) {
    const GroupSettings = Settings.filter((s) => s.Group == Group.Name);
    if (!GroupSettings.length) continue;
    const $target = AppendSettingsGroupSection(Group);
    for (const Setting of GroupSettings) {
      // The control handlers close over this object; SyncRenderedSettingValues
      // keeps it current so their "did the value actually change" guards hold.
      RenderedSettings.set(Setting.Key, Setting);
      // Each control renderer appends exactly one row; it is tagged after the
      // chain so ApplySettingDependencies can find it.
      const RowCountBefore = $target.children().length;
      RenderSettingControl($target, Setting, RefreshSettingDependencies);
      if ($target.children().length > RowCountBefore) {
        $target.children().last().attr('data-setting-key', Setting.Key);
      }
    }
  }
}

// A group's section, headed by its title, appended to the content column (or,
// for a group with a Parent, inside the parent's section). Returns the element
// its rows go in.
function AppendSettingsGroupSection(Group: SettingGroupView): JQuery {
  const Heading = `<div class="bg-ghost-light p-2 rounded">
			<strong class="text-start">
				${Group.Title}
			</strong>
		</div>`;
  // A group with a Parent is a sub-section of that group's tab: its own
  // heading and rows inside the parent's section, hidden on its own ShowWhen.
  const $parent = Group.Parent
    ? $('#SETTINGS .settings-section').filter(
        (_, el) => el.getAttribute('data-nav-key') === Group.Parent
      )
    : $();
  const $target = $parent.length
    ? $(`<div class="settings-subsection d-grid gap-2" data-group-key="${Safe(Group.Name)}"></div>`)
    : $(
        `<div class="settings-section d-grid gap-2" id="SETTINGS_SECTION_${Group.Name}" data-nav-key="${Group.Name}" data-nav-title="${Safe(
          Group.Title
        )}"></div>`
      );
  $target.append(Heading);
  ($parent.length ? $parent : $('#SETTINGS')).append($target);
  return $target;
}
