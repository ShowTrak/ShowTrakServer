// Electron main process entrypoint and composition root. Responsibilities:
// - Enforce single-instance behavior
// - Boot the back-end managers (their require-time side effects bind the HTTP +
//   Socket.IO server and the OSC UDP listener; explicit Init() calls follow)
// - Create and manage the Preloader and Main windows + application menu
// - Own the window / shutdown lifecycle (save prompts, cleanup, power hooks)
// - Wire the decomposed IPC registrars and the broadcast → renderer bridge
//
// The bulk of the previous 2,600-line file (the ~90 IPC handlers, the ~23
// broadcast subscribers, and the deployment orchestration) now lives under
// src/main/ (registrars/, broadcast-bridge.ts, deployment.ts, initial-state.ts).
import type {
  BrowserWindow as ElectronBrowserWindow,
  BrowserWindowConstructorOptions,
} from 'electron';
// Process set-up that has to come before any module loads (the libuv thread
// pool size, V8's compile cache) is done by the entry point, ./boot.ts, which
// then loads this file as part of the main-process bundle; Squirrel's install
// runs stop in ./entry.ts before this file loads.
import { app, BrowserWindow, dialog } from 'electron/main';
import { powerMonitor, autoUpdater as nativeAutoUpdater } from 'electron';
import {
  IdentityFiles,
  OnShowFileRequest,
  RequestShowFileOpen,
  ShowFileFromArgv,
} from './main/file-associations';

import { Manager as AppDataManager } from './Modules/AppData';
AppDataManager.Initialize();
import { CreateLogger } from './Modules/Logger';
const Logger = CreateLogger('Main');
// Install the process-wide fault guards before any socket-binding module loads,
// so a mid-boot interface drop (mDNS/OSC/etc.) is caught rather than crashing the
// process. See @showtrak/protocol/runtime's InstallProcessGuards.
import { InstallProcessGuards } from '@showtrak/protocol/runtime';
InstallProcessGuards(CreateLogger('ProcessGuard'));
// Gate multiple instances. If another instance is already running, quit early.
// The arguments go across as additionalData too: Chromium adds its own switches
// to the argv that 'second-instance' reports, and can reorder it.
const gotTheLock = app.requestSingleInstanceLock({ argv: process.argv, cwd: process.cwd() });
if (!gotTheLock) {
  Logger.error('Another instance of ShowTrak Server is already running. Exiting this instance.');
  app.quit();
  process.exit(0);
} else {
  Logger.log('Single instance lock acquired');
}

// A server identity imported last session (File menu > Import Server
// Identity) takes this installation's place now: before the server, mDNS or
// anything else has read the one it replaces, and only in the instance that
// holds the lock. See ./Modules/IdentityTransfer.
import { Manager as IdentityTransfer } from './Modules/IdentityTransfer';
IdentityTransfer.ApplyPendingImport();

// --- Show files opened from the operating system ----------------------------
// Held until the renderer takes them (Show:OpenRequested); see
// ./main/file-associations. macOS sends 'open-file', before 'ready' when the
// file launched the app, so it is registered here rather than in whenReady.
// Windows and Linux pass the path as an argument: ours at launch, or a second
// instance's, which hands it over and exits.
app.on('open-file', (event: { preventDefault(): void }, FilePath: string) => {
  event.preventDefault();
  // A server identity file goes to Import Server Identity, not to Open.
  if (IdentityFiles.IsShowFilePath(FilePath)) {
    Logger.log('Server identity file opened from the system:', FilePath);
    IdentityFiles.RequestShowFileOpen(FilePath);
    return;
  }
  Logger.log('Show file opened from the system:', FilePath);
  RequestShowFileOpen(FilePath);
});
{
  const LaunchFile = ShowFileFromArgv(process.argv.slice(1));
  if (LaunchFile) {
    Logger.log('Launched with show file:', LaunchFile);
    RequestShowFileOpen(LaunchFile);
  }
  const LaunchIdentity = IdentityFiles.ShowFileFromArgv(process.argv.slice(1));
  if (LaunchIdentity) {
    Logger.log('Launched with server identity file:', LaunchIdentity);
    IdentityFiles.RequestShowFileOpen(LaunchIdentity);
  }
}
app.on(
  'second-instance',
  (_event: unknown, Argv: string[], WorkingDirectory: string, Data: unknown) => {
    const Handed = (Data && typeof Data === 'object' ? Data : {}) as {
      argv?: unknown;
      cwd?: unknown;
    };
    const FromData = Array.isArray(Handed.argv) ? (Handed.argv as unknown[]).slice(1) : null;
    const Cwd = typeof Handed.cwd === 'string' ? Handed.cwd : WorkingDirectory;
    const FilePath = ShowFileFromArgv(FromData ?? Argv.slice(1), Cwd);
    FocusMainWindow();
    if (FilePath) {
      Logger.log('Show file handed over by a second instance:', FilePath);
      RequestShowFileOpen(FilePath);
    }
    const IdentityPath = IdentityFiles.ShowFileFromArgv(FromData ?? Argv.slice(1), Cwd);
    if (IdentityPath) {
      Logger.log('Server identity file handed over by a second instance:', IdentityPath);
      IdentityFiles.RequestShowFileOpen(IdentityPath);
    }
  }
);
OnShowFileRequest(() => {
  FocusMainWindow();
  PushToRenderers('ShowOpenRequested');
});
IdentityFiles.OnShowFileRequest(() => {
  FocusMainWindow();
  PushToRenderers('ServerIdentityImportRequested');
});

import {
  MAIN_WINDOW_READY_TIMEOUT_MS,
  PRELOADER_MIN_DISPLAY_MS,
  PRELOADER_SHOW_DELAY_MS,
} from './Modules/Config/constants';
import { whenInitialStateDelivered } from '@showtrak/protocol/electron-main';

// --- Back-end manager boot ---------------------------------------------------
// Load order is preserved from the original main.ts. `require('./Modules/Server')`
// and `require('./Modules/OSC')` bind their listeners on load, so they are loaded
// here explicitly and early rather than lazily via a registrar. The remaining
// managers are loaded during this module's evaluation via the registrar and
// broadcast-bridge requires below (each manager pulls its own dependencies).
import { Manager as ScriptManager } from './Modules/ScriptManager';
ScriptManager.GetScripts().catch((Err: unknown) => Logger.error('Failed to load scripts:', Err));
import { Manager as SampleScriptsManager } from './Modules/SampleScripts';
SampleScriptsManager.Initialize();
import { Config } from './Modules/Config';
import { WhenListening as WhenServerListening, Listen as ServerListen } from './Modules/Server'; // binds HTTP + Socket.IO server on load
import { Manager as BonjourManager } from './Modules/Bonjour';
import { EnsureClientPortBound } from './main/client-port-guard';
// Bonjour is started in app.whenReady, once the client port is bound: see
// main/client-port-guard.ts.
import './Modules/OSC'; // binds the OSC UDP listener on load
import { Manager as MonitoringTargetManager } from './Modules/MonitoringTargetManager';
import { Manager as MonitoringActionFavourites } from './Modules/MonitoringActionFavourites';
import { Manager as ClientManager } from './Modules/ClientManager';
import { Manager as GroupManager } from './Modules/GroupManager';
import { Manager as TagManager } from './Modules/TagManager';
import { Manager as FogManager } from './Modules/FogManager';
import { Manager as DummyClientManager } from './Modules/DummyClientManager';
import { Manager as FreeKioskManager } from './Modules/FreeKioskManager';
import { Manager as AlertsManager } from './Modules/AlertsManager';
import { Manager as AudioAssetManager } from './Modules/AudioAssetManager';
import { Manager as BroadcastManager } from './Modules/Broadcast';
import { Manager as NetworkInterfaces } from './Modules/NetworkInterfaces';
import { Manager as SettingsManager } from './Modules/SettingsManager';
import { Manager as ModeManager } from './Modules/ModeManager';
import { RunWithAuditSource } from './Modules/AuditLog/source';
import { Wait } from './Modules/Utils';
import path from 'path';

// --- Main-process infrastructure (no manager dependencies) -------------------
import { RPC } from './main/rpc';
import { RegisterRendererSink, PushToRenderers } from './main/renderer-bus';
import { getMainWindow, setMainWindow, hasMainWindow } from './main/app-window';
import {
  StartDevReload,
  applyWindowSecurityGuards,
  applyWindowZoomShortcuts,
} from '@showtrak/protocol/electron-main';
import { DIST_ROOT } from './Modules/Config/dist-root';
import { configureApplicationMenu } from './main/app-menu';
import { ShowErrorMessage } from './main/message-box';
import { scheduleAutosave } from './main/autosave';
import {
  setAccidentalShutdownProtection,
  handleMainWindowClose,
  handleMainWindowClosed,
  handleRpcShutdown,
  handleBroadcastShutdown,
  handleBroadcastShutdownForce,
  handleBeforeQuit,
  handlePowerMonitorShutdown,
  handleBeforeQuitForUpdate,
} from './main/shutdown-coordinator';
import { Manager as AppUpdater } from './main/app-updater';

// The Electron desktop window is a renderer sink: forward every pushed channel
// to it (guarded against teardown). Web sockets register their own sink later.
RegisterRendererSink((channel: string, ...args: unknown[]) => {
  const Window = getMainWindow();
  if (Window) {
    Window.webContents.send(channel, ...args);
  }
});

// Start watching network interfaces for the whole app (multicast checks, the
// discovery scanner and the Web UI address list all read from this authority).
// Push the live external-IPv4 list to renderers whenever the set changes so any
// open UI (e.g. the Remote Access panel) stays current without a manual refresh.
NetworkInterfaces.Init();
NetworkInterfaces.OnChange((Change: { Current: unknown }) => {
  try {
    PushToRenderers('NetworkInterfacesChanged', Change.Current);
  } catch (Err) {
    Logger.error('Failed to push NetworkInterfacesChanged:', Err);
  }
});

const BASE_WEB_PREFERENCES = Object.freeze({
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webSecurity: true,
});
const WINDOW_DRAGBAR_HEIGHT_PX = 32;
const MAC_TRAFFIC_LIGHT_DIAMETER_PX = 12;
const MAC_TRAFFIC_LIGHT_LEFT_PADDING_PX = 12;
const MAC_TRAFFIC_LIGHT_TOP_PADDING_PX = Math.max(
  0,
  Math.round((WINDOW_DRAGBAR_HEIGHT_PX - MAC_TRAFFIC_LIGHT_DIAMETER_PX) / 2)
);

const WINDOW_CHROME_OPTIONS: Pick<
  BrowserWindowConstructorOptions,
  'frame' | 'titleBarStyle' | 'trafficLightPosition'
> =
  process.platform === 'darwin'
    ? {
        frame: true,
        titleBarStyle: 'hidden',
        trafficLightPosition: {
          x: MAC_TRAFFIC_LIGHT_LEFT_PADDING_PX,
          y: MAC_TRAFFIC_LIGHT_TOP_PADDING_PX,
        },
      }
    : {
        frame: true,
        titleBarStyle: 'hidden',
      };

function sendMainWindowFullscreenChanged(isFullscreen: boolean) {
  try {
    if (hasMainWindow()) {
      PushToRenderers('MainWindowFullscreenChanged', Boolean(isFullscreen));
    }
  } catch {
    // Non-critical UI sync; ignore transient teardown errors.
  }
}

function getWindowIconPath() {
  const iconName = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  return path.join(__dirname, 'images', iconName);
}

// Main UI window is owned by ./main/app-window (get/set via accessors). The
// window/shutdown lifecycle handshake (flags, prompts, cleanup) lives in
// ./main/shutdown-coordinator; the Electron events below delegate to it.
function sendAppMenuAction(actionID: string) {
  try {
    if (hasMainWindow()) {
      PushToRenderers('AppMenuAction', String(actionID || ''));
    }
  } catch {
    // Best-effort UI action dispatch; ignore teardown races.
  }
}

// Bring the main window forward for a show file opened from the system, or a
// second launch. Before the window is shown at start-up there is nothing to do:
// it appears once the renderer is ready.
function FocusMainWindow() {
  const Window = getMainWindow();
  if (!Window || Window.isDestroyed() || !Window.isVisible()) return;
  if (Window.isMinimized()) Window.restore();
  Window.focus();
}

// The splash appears only if the main window is not ready shortly after the
// splash is (a fast start goes straight to the main window), and once shown it
// stays for its minimum so it never flickers. PreloaderShownAt is null until
// it has appeared; MainWindowRevealed stops a late timer from showing it.
let PreloaderWindow!: ElectronBrowserWindow;
let PreloaderShownAt: number | null = null;
let MainWindowRevealed = false;
let PreloaderShowTimer: ReturnType<typeof setTimeout> | null = null;

// Lightweight splash that keeps the app responsive while heavy init finishes
function CreatePreloaderWindow(): void {
  PreloaderWindow = new BrowserWindow({
    show: false,
    backgroundColor: '#161618',
    width: 400,
    height: 500,
    resizable: false,
    webPreferences: {
      ...BASE_WEB_PREFERENCES,
      preload: path.join(__dirname, 'bridge_preloader.js'),
      devTools: !app.isPackaged,
    },
    icon: getWindowIconPath(),
    ...WINDOW_CHROME_OPTIONS,
  });

  PreloaderWindow.once('ready-to-show', () => {
    PreloaderShowTimer = setTimeout(() => {
      PreloaderShowTimer = null;
      if (MainWindowRevealed || PreloaderWindow.isDestroyed()) return;
      PreloaderWindow.show();
      PreloaderShownAt = Date.now();
      Logger.debug('[startup] splash shown');
    }, PRELOADER_SHOW_DELAY_MS);
  });

  PreloaderWindow.loadFile(path.join(__dirname, 'UI', 'preloader.html'));
  applyWindowSecurityGuards(PreloaderWindow);
}

// Primary UI window. Defer showing until UI is loaded to avoid white flash.
function CreateMainWindow(): ElectronBrowserWindow {
  const MainWindow: ElectronBrowserWindow = new BrowserWindow({
    show: false,
    backgroundColor: '#161618',
    width: 1600,
    height: 940,
    minWidth: 1108,
    minHeight: 600,
    webPreferences: {
      ...BASE_WEB_PREFERENCES,
      preload: path.join(__dirname, 'bridge_main.js'),
      devTools: !app.isPackaged,
    },
    icon: getWindowIconPath(),
    ...WINDOW_CHROME_OPTIONS,
  });
  setMainWindow(MainWindow);
  // Development only (npm start): reload the window when the built renderer
  // changes, keeping the main process and everything connected to it.
  StartDevReload({
    Root: path.join(DIST_ROOT, 'UI'),
    GetWindow: getMainWindow,
    Logger: CreateLogger('DevReload'),
  });
  return MainWindow;
}

// Started once the main window has loaded its page, none of them awaited: the
// managers that wait for the database, the slug back-fill, the audio assets
// and the FOG poller.
function StartManagersAfterLoad(): void {
  // Boot monitoring loops once the DB schema is ready
  MonitoringTargetManager.Init().catch((Err: unknown) =>
    Logger.error('Failed to init MonitoringTargetManager:', Err)
  );
  MonitoringActionFavourites.Init().catch((Err: unknown) =>
    Logger.error('Failed to init MonitoringActionFavourites:', Err)
  );
  DummyClientManager.Init().catch((Err: unknown) =>
    Logger.error('Failed to init DummyClientManager:', Err)
  );
  FreeKioskManager.Init().catch((Err: unknown) =>
    Logger.error('Failed to init FreeKioskManager:', Err)
  );
  AlertsManager.Init().catch((Err: unknown) => Logger.error('Failed to init AlertsManager:', Err));
  // Ensure every client / monitoring target / group has a non-null slug. Rows
  // created before slugs existed are back-filled with generated unique values.
  // Run sequentially so the shared client namespace never hands out the same
  // slug to two entities in the same pass.
  (async () => {
    try {
      await ClientManager.BackfillSlugs();
      await MonitoringTargetManager.BackfillSlugs();
      await FreeKioskManager.BackfillSlugs();
      await GroupManager.BackfillSlugs();
      await TagManager.BackfillSlugs();
    } catch (Err: unknown) {
      Logger.error('Failed to back-fill slugs:', Err);
    }
  })();
  AudioAssetManager.Init()
    .then(() => ValidateAlertAudioAssets())
    .catch((Err: unknown) => Logger.error('Failed to init AudioAssetManager:', Err));
  // The FOG poller always starts; while the integration is disabled it polls
  // once and stops, and turning the setting on starts it without a restart.
  // Deliberately not awaited: a slow or unreachable FOG server must not hold up
  // the main window appearing.
  FogManager.Start().catch((Err: unknown) => Logger.error('Failed to start FogManager:', Err));
}

// The main window has loaded its page: hydrate the renderer, start the
// managers above, and show the window once the renderer has its initial state.
async function OnMainWindowLoaded(MainWindow: ElectronBrowserWindow): Promise<void> {
  Logger.log('MainWindow finished loading UI');
  sendMainWindowFullscreenChanged(MainWindow.isFullScreen());
  // Initial payloads to hydrate renderer stores
  UpdateAdoptionList();
  StartManagersAfterLoad();
  // Reveal once the renderer has initialised and received its data, rather
  // than a fixed 800 ms after the page loaded (which on a fast machine was most
  // of the startup time). Capped, so a broken renderer is still shown.
  await whenInitialStateDelivered(MAIN_WINDOW_READY_TIMEOUT_MS);
  // A splash that did appear stays up for its minimum, counting the time it
  // has already been showing; one that never appeared never will.
  if (PreloaderShownAt !== null) {
    await Wait(Math.max(0, PRELOADER_MIN_DISPLAY_MS - (Date.now() - PreloaderShownAt)));
  }
  MainWindowRevealed = true;
  if (PreloaderShowTimer) clearTimeout(PreloaderShowTimer);
  if (!PreloaderWindow.isDestroyed()) PreloaderWindow.close();
  if (await SettingsManager.GetValue('SYSTEM_AUTO_MAXIMIZE_ON_BOOT')) {
    MainWindow.maximize();
  }
  MainWindow.show();
  Logger.debug('[startup] main window shown');
  const SettingsNotice = SettingsManager.TakeNotice();
  if (SettingsNotice) void ShowErrorMessage('Settings File Problem', SettingsNotice);
  // Housekeeping that must not compete with startup: compact the working
  // database if a past session left it mostly free space (./main/db-maintenance).
  StartDatabaseMaintenance();
  // Write the compile cache now that startup has loaded everything it needs:
  // Node only writes it at a clean exit otherwise, which a hard stop skips.
  try {
    (require('node:module') as typeof import('node:module')).flushCompileCache?.();
  } catch {
    /* intentional: best-effort, like enabling it */
  }
}

// The main window's guards and lifecycle events; closing it and the session
// ending go through ./main/shutdown-coordinator.
function WireMainWindow(MainWindow: ElectronBrowserWindow): void {
  applyWindowSecurityGuards(MainWindow);
  applyWindowZoomShortcuts(MainWindow);
  MainWindow.on('close', (event) => handleMainWindowClose(MainWindow, event));
  // Windows: a shutdown, restart or log-off. powerMonitor's 'shutdown' is macOS
  // and Linux only, so on Windows the show was never saved on the way out. Held
  // (preventDefault) and routed through the same graceful path; Windows carries
  // on once the app has quit.
  MainWindow.on('query-session-end', (event) => handlePowerMonitorShutdown(event));
  MainWindow.on('closed', () => {
    handleMainWindowClosed();
    setMainWindow(null);
  });
  MainWindow.on('enter-full-screen', () => sendMainWindowFullscreenChanged(true));
  MainWindow.on('leave-full-screen', () => sendMainWindowFullscreenChanged(false));
}

app.whenReady().then(async () => {
  Logger.debug('[startup] electron ready');

  // Nothing opens until the client port is ours: without it no client can
  // connect, so the operator can only retry (once the port is freed) or quit.
  const PortBound = await EnsureClientPortBound({
    Port: Config.Application.Port,
    Initial: WhenServerListening(),
    Retry: ServerListen,
    AskRetry: async (Title, Message, Detail) => {
      const { response } = await dialog.showMessageBox({
        type: 'error',
        title: Title,
        message: Message,
        detail: Detail,
        buttons: ['Retry', 'Quit ShowTrak Server'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      return response === 0;
    },
    Log: (Message, Err) =>
      Logger.error(Message, (Err as NodeJS.ErrnoException | null)?.code || Err),
  });
  if (!PortBound) {
    // There is no show to save, but loading the modules above has already opened
    // the databases. quit, not exit, so that before-quit closes them first (see
    // ./main/shutdown-coordinator): exiting with a statement still in flight
    // aborts the process.
    app.quit();
    return;
  }
  // Init reads settings to build its TXT record, so it is async. Publishing is
  // fire-and-forget, and a failure inside is already logged rather than thrown.
  void BonjourManager.Init();

  configureApplicationMenu({
    sendAppMenuAction,
    // A menu click is the desktop operator, as much as a click in the window.
    setMode: (mode: string) => RunWithAuditSource('Desktop', () => ModeManager.Set(mode)),
  });

  const ExistingWindow = getMainWindow();
  if (ExistingWindow) {
    ExistingWindow.close();
    setMainWindow(null);
  }

  // Applied once settings have loaded, without holding up the windows: their
  // creation and page loads overlap the database opening instead of waiting
  // for it. Nothing can be closed before then; the main window is not shown
  // until the renderer has its (settings-dependent) initial state.
  SettingsManager.GetValue('SYSTEM_CONFIRM_SHUTDOWN_ON_ALT_F4')
    .then((Enabled) => setAccidentalShutdownProtection(!!Enabled))
    .catch((Err: unknown) => Logger.error('Failed to apply shutdown protection:', Err));

  CreatePreloaderWindow();

  const MainWindow = CreateMainWindow();
  MainWindow.loadFile(path.join(__dirname, 'UI', 'index.html')).then(() =>
    OnMainWindowLoaded(MainWindow)
  );
  WireMainWindow(MainWindow);

  // Register every IPC handler (grouped by domain under ./main/registrars).
  RegisterAllHandlers();

  // Renderer-invoked shutdown. The coordinator decides whether to quit now or
  // ask the renderer to confirm first (show mode).
  RPC.handle('Shutdown', async (_event: unknown, Confirmed = false) => {
    await handleRpcShutdown(!!Confirmed);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      // macOS: consider re-creating or showing a window when the dock icon is clicked.
    }
  });
});

// --- Broadcast → renderer bridge ---------------------------------------------
// Registering the subscribers here (during module evaluation, before whenReady
// fires) matches the original registration timing.
import {
  RegisterBroadcastBridge,
  StartAlertBaselineSweep,
  StartStatusHistorySampler,
  ValidateAlertAudioAssets,
  UpdateAdoptionList,
} from './main/broadcast-bridge';
import { RegisterAllHandlers } from './main/registrars';
import { StartHistoryRetentionSweep } from './main/history-retention';
import { StartDatabaseMaintenance } from './main/db-maintenance';
import { Manager as AuditLog } from './Modules/AuditLog';
import { RegisterAuditRecorder } from './main/audit-recorder';
// The audit log (its own database in app data, never the show file) starts
// before anything can report a status change, and purges itself to 24 hours.
AuditLog.Start().catch((Err: unknown) => Logger.error('Failed to start the audit log:', Err));
RegisterAuditRecorder();
RegisterBroadcastBridge();
// Faults that were already true at start-up are held rather than announced as
// fresh outages; this slow sweep is what raises the ones that turn out to be
// real once the rig has had time to finish coming up.
StartAlertBaselineSweep();
// Offline clients send no updates, so their status history is topped up on a
// timer or their timelines would go grey mid-outage (see ./main/broadcast-bridge).
StartStatusHistorySampler();
// Everything ShowTrak remembers ages out after 12 hours; this reaches the stores
// nothing writes to any more (see ./main/history-retention).
StartHistoryRetentionSweep();

// --- Autosave ----------------------------------------------------------------
// The autosave timer lives in ./main/autosave; reschedule it on settings change
// and once at boot. `stopAutosave` runs in the shutdown cleanup path below.
BroadcastManager.on('AutosaveSettingsChanged', scheduleAutosave);
scheduleAutosave().catch((Err: unknown) => Logger.error('Failed to schedule autosave:', Err));

// --- Live-applied settings ---------------------------------------------------
// Log level, default monitoring interval, and shutdown protection are applied
// at boot and re-applied on change (no restart required). See ./main/live-settings.
import { initLiveSettings } from './main/live-settings';
initLiveSettings().catch((Err: unknown) => Logger.error('Failed to init live settings:', Err));

// --- Remote/OS shutdown hooks ------------------------------------------------
BroadcastManager.on('Shutdown', handleBroadcastShutdown);
BroadcastManager.on('ShutdownForce', handleBroadcastShutdownForce);

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', handleBeforeQuit);

// The server and display are kept awake by ./main/live-settings
// (initLiveSettings, wired above).

// Electron hands 'shutdown' listeners an event whose preventDefault() holds off
// the system shutdown (as its own docs for the event say), but declares the
// listener without arguments; hence the assertion.
powerMonitor.on('shutdown', (...Args: unknown[]) =>
  handlePowerMonitorShutdown(Args[0] as Parameters<typeof handlePowerMonitorShutdown>[0])
);

// macOS's updater emits this; Windows' (Squirrel) does not, so the updater
// also calls the hook itself just before a Squirrel install quits.
nativeAutoUpdater.on('before-quit-for-update', () => void handleBeforeQuitForUpdate());
AppUpdater.SetBeforeQuitForUpdate(handleBeforeQuitForUpdate);

// Final shutdown hook: place for flushing buffers/closing resources if needed.
app.on('will-quit', (_event: unknown) => {
  Logger.log('App is closing, performing cleanup...');
});
