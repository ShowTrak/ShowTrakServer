// Renderer bootstrap (REFACTOR_PLAN.md Phase 7 item 2).
//
// Everything here used to run as import-time side effects in
// selection-init.ts: a jQuery document-ready IIFE (global context-menu /
// tile / keybind wiring) and Init() (show-file bootstrap, cogs-menu wiring and
// the final window.API.Loaded() handshake). The bootstrap orchestrator in
// main.ts calls WireGlobalUI() then Init(), after every module's Init*()
// subscriptions are registered; Loaded() must stay last so the main process
// pushes initial state only once every subscriber is listening. WireGlobalUI()
// lives in ./init-global-ui and is re-exported here.
import { closeModal, openModal } from './lib/modal';
import {
  Capabilities,
  Config,
  NetworkDiscoveryResults,
  NetworkDiscoveryScanning,
  setConfig,
  setMonitorHistoryTooltipHover,
  setUpdateManagerDownloadInProgress,
} from './state';
import { HELP_PAGES } from './lib/help-links';
import { OpenHelp } from './help';
import { RenderMode } from './mode';
import { HandleNonFatalError } from './utils';
import {
  HideStatusTimelineTooltip,
  RenderMonitoringHistoryModal,
  RestoreStatusTimelineTooltipAfterRender,
  SyncHistoryTooltipToPointer,
} from './monitoring';
import { OpenOSCDictionary, OpenOscHttpDebugTerminal } from './osc-feeds';
import {
  ApplyUpdateManagerButtonLocks,
  CloseAllModals,
  CreateNewShowFile,
  NewShow,
  OpenAboutModal,
  OpenGroupCreationModal,
  OpenGroupManager,
  OpenNoShowPrompt,
  OpenRequestedShow,
  OpenShow,
  OpenUpdateManagerModal,
  PromptShowFileUpgrade,
  RenderShowFileName,
  SaveShow,
  SaveShowAs,
  SetUpdateManagerDownloadProgress,
} from './modals';
import { InitServerIdentity, OpenRequestedServerIdentityImport } from './server-identity';
import {
  BuildNetworkDiscoveryChecks,
  HandleNetworkDiscoveryEvent,
  OpenMonitoringTargetEditor,
  OpenNetworkDiscoveryModal,
  ResetNetworkDiscoveryState,
  SetNetworkDiscoveryChoice,
  SetNetworkDiscoveryStatus,
  StartNetworkDiscoveryScan,
  StopNetworkDiscoveryScan,
} from './monitoring-editor';
import { OpenAlertRuleManager, OpenCreateAlertRuleEditor } from './alert-rules';
import { UpdateIdentifyStatusBanner } from './selection-init';
import { TestAllNotifications } from './lib/debug-notifications';
import { OpenScriptManager } from './script-manager';
import { OpenTagManager } from './tag-manager';
import { OpenVariableManager } from './variable-manager';
import { OpenDummyClientEditor } from './dummy-clients';
import { OpenFreeKioskEditor } from './freekiosk-editor';
import {
  OpenUnassignedClientCreationModal,
  RefreshUnassignedClientMenuVisibility,
} from './unassigned-clients';

export { WireGlobalUI } from './init-global-ui';

/**
 * Guards the history tooltip's document-level dismiss listeners.
 *
 * They are native (scroll has to be captured, and does not bubble) so jQuery's
 * `.off()` namespacing cannot clear them. WireGlobalUI may run again, and a
 * second set of listeners would be silent but permanent.
 */
let HistoryTooltipDismissBound = false;

export async function Init() {
  WireWindowEvents();

  setConfig(await window.API.GetConfig());
  $('#APPLICATION_NAVBAR_TITLE').text(`${Config.Application.Name}`);
  $('#APPLICATION_NAVBAR_STATUS').text('');

  // Reveal dev-only debug tools on uncompiled builds (electron-forge start),
  // where app.isPackaged is false. Hidden entirely on packaged releases.
  if (!Config.Application.IsPackaged) {
    document.querySelectorAll('.debug-menu-item').forEach((el) => el.removeAttribute('hidden'));
    $('#SHOWTRAK_DEBUG_TEST_NOTIFICATIONS').on('click', () => {
      TestAllNotifications();
    });
  }

  // The Web UI is a live control surface, not a show-file editor. Skip the
  // desktop show-file bootstrap prompts entirely on the browser surface.
  if (!Capabilities.isWeb) {
    // Show the currently open .ShowTrak file name in the navbar and keep it in
    // sync as files are opened/saved/created.
    // First, verify the previously open file still exists; if it was deleted or
    // moved, the working data is wiped and the empty state asks for the file.
    // A show file opened from the operating system replaces the last session's
    // show before that is checked: it is the show the operator asked for. One
    // arriving while ShowTrak runs is opened the same way.
    window.API.OnShowOpenRequested(() => {
      void OpenRequestedShow().then((Outcome) => {
        if (Outcome && Outcome.Status === 'UpgradeRequired') {
          void PromptShowFileUpgrade(Outcome.Upgrade);
        }
      });
    });
    const Requested = await OpenRequestedShow();
    const [, MissingResult] = (await window.API.EnsureShowFileExists()) || [];
    const MissingShowFile = MissingResult && MissingResult.Missing ? MissingResult.FilePath : null;
    const CurrentShowFile = await window.API.GetCurrentShowFile();
    RenderShowFileName(CurrentShowFile);
    window.API.OnShowFileUpdated((Path) => RenderShowFileName(Path));

    WireShowFilePrompts();

    if (Requested && Requested.Status === 'UpgradeRequired') {
      // Not awaited, as Loaded() below must not wait on the operator.
      void PromptShowFileUpgrade(Requested.Upgrade);
    } else if (MissingShowFile) {
      OpenNoShowPrompt(
        `The last show file could not be found at ${MissingShowFile}. It may have been moved, ` +
          'renamed or deleted. Open the show file you want to use.'
      );
    } else if (!CurrentShowFile) {
      const HasLegacyData = await window.API.HasUnsavedShowData();
      if (HasLegacyData) {
        openModal('SHOWTRAK_MODAL_MIGRATE');
      } else {
        OpenNoShowPrompt();
      }
    } else {
      // After an update the open show file was last saved by an older version:
      // ask before upgrading it. Not awaited, as Loaded() below must not wait
      // on the operator.
      const [, Upgrade] = (await window.API.CheckShowFileUpgrade()) || [];
      if (Upgrade) void PromptShowFileUpgrade(Upgrade);
    }
  } else {
    // Ensure the desktop-only modals never leak into the browser surface.
    closeModal('SHOWTRAK_MODAL_NO_SHOW');
    closeModal('SHOWTRAK_MODAL_MIGRATE');
    closeModal('SHOWTRAK_MODAL_UPGRADE_SHOW');
  }

  WireSettingsAndAboutButtons();

  // The settings (cog) and show file menus both sit 10px higher than Popper
  // places them.
  NudgeDropdownMenuUp('SETTINGS_MENU_DROPDOWN', 'SETTINGS_MENU', 'settingsOffset');
  NudgeDropdownMenuUp('FILE_MENU_DROPDOWN', 'FILE_MENU', 'settingsOffset');

  WireAddMenuActions();
  await RefreshUnassignedClientMenuVisibility();

  WireAddMenuDialogs();
  NudgeDropdownMenuUp(
    'ADD_MONITORING_TARGET_DROPDOWN',
    'ADD_MONITORING_TARGET_MENU',
    'addTargetOffset'
  );

  WireNetworkDiscoveryModal();
  WireMonitorHistoryModal();
  window.API.OnNetworkDeviceScanEvent((Event) => {
    HandleNetworkDiscoveryEvent(Event);
  });
  WireToolsMenu();
  WireUpdateManagerDownloadProgress();

  // Initialize application mode from backend and wire toggle
  try {
    const mode = await window.API.GetMode();
    RenderMode(mode);
  } catch (_) {
    RenderMode('SHOW');
  }

  await window.API.Loaded();
  UpdateIdentifyStatusBanner();
  // A server identity file that started the app (double-clicked): now that the
  // window is up, straight to importing it.
  void OpenRequestedServerIdentityImport();
}

// The app menu's actions click their button, and on macOS the body follows
// native fullscreen.
function WireWindowEvents() {
  window.API.OnAppMenuAction((ActionID) => {
    const id = String(ActionID || '').trim();
    if (!id) return;
    const button = document.getElementById(id);
    if (!button) return;
    button.click();
  });

  const isMacOS =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ===
      'macOS' || /Mac/i.test(navigator.platform || '');
  if (isMacOS) {
    window.API.OnWindowFullscreenChanged((IsFullscreen) => {
      document.body.classList.toggle('macos-native-fullscreen', Boolean(IsFullscreen));
    });
  }
}

function WireShowFilePrompts() {
  // When no show is open, prompt the user to open one or create a new show.
  $('#NO_SHOW_OPEN').on('click', async () => {
    await OpenShow();
    const Opened = await window.API.GetCurrentShowFile();
    if (Opened) closeModal('SHOWTRAK_MODAL_NO_SHOW');
  });
  // A new show must be saved somewhere: cancelling the location prompt
  // leaves the operator here rather than with an untitled show.
  $('#NO_SHOW_NEW').on('click', async () => {
    if (await CreateNewShowFile()) closeModal('SHOWTRAK_MODAL_NO_SHOW');
  });

  // Legacy-data migration guard: force a Save As before continuing so data from
  // a pre-show-file version is not lost.
  $('#MIGRATE_SAVE').on('click', async () => {
    await SaveShowAs();
    const Saved = await window.API.GetCurrentShowFile();
    if (Saved) closeModal('SHOWTRAK_MODAL_MIGRATE');
  });
}

function WireSettingsAndAboutButtons() {
  $('#SHOWTRAK_MODEL_CORE_OPEN_SETTINGS').on('click', async () => {
    await CloseAllModals();
    openModal('SHOWTRAK_MODAL_SETTINGS');
  });

  $('#SHOWTRAK_USER_GUIDE_BUTTON').on('click', () => void OpenHelp(HELP_PAGES.Guide));
  $('#NO_SHOW_HELP').on('click', () => void OpenHelp(HELP_PAGES.GettingStarted));

  $('#SHOWTRAK_ABOUT_BUTTON').on('click', async () => {
    await OpenAboutModal();
  });

  $('#SHOWTRAK_ABOUT_WEBSITE').on('click', async () => {
    await window.API.OpenShowTrakWebsiteInBrowser();
  });

  $('#SHOWTRAK_ABOUT_GITHUB').on('click', async () => {
    await window.API.OpenShowTrakGithubInBrowser();
  });

  $('#SHOWTRAK_ABOUT_DEPENDENCIES').on(
    'click',
    '.SHOWTRAK_ABOUT_DEPENDENCY_LINK',
    async (Event) => {
      const PackageName = $(Event.currentTarget).attr('data-package-name');
      if (!PackageName) return;
      await window.API.OpenNpmPackageInBrowser(PackageName);
    }
  );
}

// Shift a dropdown's menu 10px up while it is open, as Popper places it 10px
// lower than it sits. `Namespace` keys the handlers so a re-run replaces them.
function NudgeDropdownMenuUp(DropdownID: string, MenuID: string, Namespace: string) {
  const menu = document.getElementById(MenuID);
  $(`#${DropdownID}`)
    .off(`shown.bs.dropdown.${Namespace} hidden.bs.dropdown.${Namespace}`)
    .on(`shown.bs.dropdown.${Namespace}`, () => {
      if (!menu) return;
      const currentTransform = menu.style.transform || '';
      if (currentTransform.includes('translateY(-10px)')) return;
      menu.style.transform = `${currentTransform} translateY(-10px)`.trim();
    })
    .on(`hidden.bs.dropdown.${Namespace}`, () => {
      if (!menu) return;
      const currentTransform = menu.style.transform || '';
      menu.style.transform = currentTransform
        .replace(' translateY(-10px)', '')
        .replace('translateY(-10px)', '')
        .trim();
    });
}

// The Add menu's editors for a monitor, a FreeKiosk terminal, a dummy client
// and unassigned clients.
function WireAddMenuActions() {
  $('#ADD_TARGET_MANUAL_ACTION').on('click', async () => {
    await OpenMonitoringTargetEditor(null);
  });

  $('#ADD_FREEKIOSK_TERMINAL_ACTION').on('click', async () => {
    await OpenFreeKioskEditor(null);
  });
  $('#ADD_DUMMY_CLIENT_ACTION').on('click', async () => {
    await OpenDummyClientEditor(null);
  });

  $('#ADD_UNASSIGNED_CLIENT_ACTION').on('click', async () => {
    await OpenUnassignedClientCreationModal();
  });
}

// The Add menu's LAN discovery, group and alert rule dialogs.
function WireAddMenuDialogs() {
  $('#ADD_TARGET_BROWSE_ACTION').on('click', async () => {
    await OpenNetworkDiscoveryModal();
  });

  $('#ADD_GROUP_ACTION').on('click', async () => {
    await OpenGroupCreationModal();
  });

  $('#ADD_ALERT_ACTION').on('click', async () => {
    await OpenCreateAlertRuleEditor();
  });
}

function WireNetworkDiscoveryModal() {
  $('#NETWORK_DISCOVERY_TOGGLE_SCAN').on('click', async () => {
    if (NetworkDiscoveryScanning) {
      await StopNetworkDiscoveryScan();
      SetNetworkDiscoveryStatus('Stopped');
      return;
    }
    await StartNetworkDiscoveryScan();
  });

  $('#NETWORK_DISCOVERY_RESULTS')
    .off('click', '.NETWORK_DISCOVERY_ADD')
    .on('click', '.NETWORK_DISCOVERY_ADD', async function () {
      const id = String($(this).attr('data-id') || '')
        .trim()
        .toLowerCase();
      if (!id || !NetworkDiscoveryResults.has(id)) return;
      const selected = NetworkDiscoveryResults.get(id)!;
      await StopNetworkDiscoveryScan();
      // A port-probe result is named by its IP, so prefer the hostname then.
      const Nickname =
        selected.Name && selected.Name !== selected.Address
          ? selected.Name
          : selected.Hostname || selected.Address || '';
      await OpenMonitoringTargetEditor(null, {
        Nickname,
        Address: selected.Address || '',
        Hostname: selected.Hostname || null,
        Checks: BuildNetworkDiscoveryChecks(selected),
      });
    });

  $('#NETWORK_DISCOVERY_RESULTS')
    .off('change', '.NETWORK_DISCOVERY_METHOD')
    .on('change', '.NETWORK_DISCOVERY_METHOD', function () {
      const id = String($(this).attr('data-id') || '')
        .trim()
        .toLowerCase();
      if (id) SetNetworkDiscoveryChoice(id, String($(this).val() || ''));
    });

  $('#SHOWTRAK_MODAL_NETWORK_DISCOVERY')
    .off('hidden.bs.modal.networkDiscovery')
    .on('hidden.bs.modal.networkDiscovery', async () => {
      await StopNetworkDiscoveryScan();
      ResetNetworkDiscoveryState();
    });
}

// The view modal's history: rendered when shown, and its hover tooltip.
function WireMonitorHistoryModal() {
  $('#SHOWTRAK_CLIENT_INFO')
    .off('shown.bs.modal.monitorHistory')
    .on('shown.bs.modal.monitorHistory', () => {
      RenderMonitoringHistoryModal();
    });

  // Hover tooltip for status-timeline blocks and metric charts.
  //
  // ONE handler on the container rather than one per target type. Delegated
  // handlers only ever fired while the pointer was over a block or a chart
  // column, so moving onto a section heading, a metric label, or the gap between
  // two charts fired nothing and left the tooltip up describing a bucket the
  // pointer had left. Every mousemove now decides afresh, and deciding includes
  // hiding.
  $('#MONITOR_HISTORY_TIMELINES')
    .off('mousemove.statusTt mouseleave.statusTt')
    .on('mousemove.statusTt', function (e) {
      SyncHistoryTooltipToPointer(e.target as Element, e.clientX, e.clientY);
    })
    .on('mouseleave.statusTt', function () {
      setMonitorHistoryTooltipHover(null);
      HideStatusTimelineTooltip();
    });

  // Scrolling and leaving the window both move the content out from under a
  // pointer that never moved, so no mouse event fires on the container at all.
  // Capture phase because scroll does not bubble, and once because this runs on
  // every re-init while the listener outlives them.
  if (!HistoryTooltipDismissBound) {
    HistoryTooltipDismissBound = true;
    document.addEventListener('scroll', () => RestoreStatusTimelineTooltipAfterRender(), true);
    document.addEventListener('mouseleave', () => {
      setMonitorHistoryTooltipHover(null);
      HideStatusTimelineTooltip();
    });
    // A drag, an alt-tab or a context menu can steal the pointer without ever
    // sending a leave event to the page.
    window.addEventListener('blur', () => {
      setMonitorHistoryTooltipHover(null);
      HideStatusTimelineTooltip();
    });
  }
}

// The cogs menu's tools, managers, folders, server identity, show file,
// support and shutdown items.
function WireToolsMenu() {
  $('#SHOWTRAK_MODEL_CORE_OSC_ROUTE_LIST_BUTTON').on('click', async () => {
    await OpenOSCDictionary();
  });

  $('#SHOWTRAK_MODEL_CORE_OSC_HTTP_DEBUG_BUTTON').on('click', async () => {
    await OpenOscHttpDebugTerminal();
  });

  $('#SHOWTRAK_MODEL_CORE_SCRIPT_MANAGER_BUTTON').on('click', async () => {
    await OpenScriptManager();
  });

  $('#SHOWTRAK_MODEL_CORE_GROUP_MANAGER_BUTTON').on('click', async () => {
    await OpenGroupManager();
  });

  $('#SHOWTRAK_MODEL_CORE_TAG_MANAGER_BUTTON').on('click', async () => {
    await OpenTagManager();
  });

  $('#SHOWTRAK_MODEL_CORE_VARIABLE_MANAGER_BUTTON').on('click', async () => {
    await OpenVariableManager();
  });

  $('#SHOWTRAK_MODEL_CORE_ALERT_MANAGER_BUTTON').on('click', async () => {
    await OpenAlertRuleManager();
  });

  $('#SHOWTRAK_MODEL_CORE_UPDATE_MANAGER_BUTTON').on('click', async () => {
    await OpenUpdateManagerModal();
  });

  $('#SHOWTRAK_MODEL_CORE_LOGSFOLDER').on('click', async () => {
    await window.API.OpenLogsFolder();
  });

  $('#SHOWTRAK_MODEL_CORE_SCRIPTSFOLDER').on('click', async () => {
    await window.API.OpenScriptsFolder();
  });

  $('#SHOWTRAK_MODEL_CORE_BACKUPSFOLDER').on('click', async () => {
    await window.API.OpenBackupsFolder();
  });

  InitServerIdentity();

  $('#SHOWTRAK_MODEL_CORE_SAVEAS').on('click', async () => {
    await SaveShowAs();
  });

  $('#SHOWTRAK_MODEL_CORE_SAVE').on('click', async () => {
    await SaveShow();
  });

  $('#SHOWTRAK_MODEL_CORE_OPEN').on('click', async () => {
    await OpenShow();
  });

  $('#SHOWTRAK_MODEL_CORE_NEW').on('click', async () => {
    await NewShow();
  });

  $('#SHOWTRAK_MODEL_CORE_SUPPORTDISCORD').on('click', async () => {
    await window.API.OpenDiscordInviteLinkInBrowser();
  });

  $('#SHOWTRAK_MODEL_CORE_SHUTDOWN_BUTTON').on('click', async () => {
    await window.API.Shutdown();
  });
}

function WireUpdateManagerDownloadProgress() {
  window.API.OnUpdateManagerDownloadProgress((Progress) => {
    try {
      if (!Progress) return;
      const Percent = typeof Progress.percent === 'number' ? Progress.percent : 0;
      const Message = Progress.message || '';
      // 'complete' and 'error' both end a download (a failed one must not
      // leave the buttons locked as if it were still running).
      const Phase = Progress.phase || '';
      setUpdateManagerDownloadInProgress(Phase !== 'complete' && Phase !== 'error');
      SetUpdateManagerDownloadProgress(Percent, Message);
      ApplyUpdateManagerButtonLocks();
    } catch (e) {
      HandleNonFatalError('UpdateManager:DownloadProgress', e);
    }
  });
}
