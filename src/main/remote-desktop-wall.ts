// The wall of client screens: a window of its own, opened from the main one, that
// shows a small picture of many clients side by side. The pictures are asked for by
// RemoteDesktopManager while the page says what it is showing (SetRemoteDesktopWall);
// this is the window, and what it is told of the clients.
//
// Made on request and gone when closed, and this file is not loaded before the first
// time.
import path from 'path';
import type { BrowserWindow as ElectronBrowserWindow } from 'electron';
import { app, BrowserWindow } from 'electron/main';
import {
  applyWindowSecurityGuards,
  applyWindowZoomShortcuts,
} from '@showtrak/protocol/electron-main';
import { DIST_ROOT } from '../Modules/Config/dist-root';
import { Manager as ClientManager } from '../Modules/ClientManager';
import { Manager as GroupManager } from '../Modules/GroupManager';
import { Manager as ModeManager } from '../Modules/ModeManager';
import { Manager as SettingsManager } from '../Modules/SettingsManager';
import { Manager as TagManager } from '../Modules/TagManager';
import { Manager as RemoteDesktopManager } from '../Modules/RemoteDesktopManager';
import { RecordWallOpened } from '../Modules/RemoteDesktopManager/audit';
import { CreateLogger } from '../Modules/Logger';
import { FlushClientPushes } from '../Modules/Server/client-push';
import type { SubscribeChannel } from '../Modules/IPCRegistry/channels';
import { StreamKeyOf } from './ipc/desktop-streams';
import { getMainWindow, getWallWindow, setWallWindow } from './app-window';
import { ToRendererClientList } from './broadcast-bridge-clients';
import { RegisterRendererSink } from './renderer-bus';
import { BASE_WEB_PREFERENCES, WINDOW_CHROME_OPTIONS, getWindowIconPath } from './window-options';

const Logger = CreateLogger('Main');

// What the wall is kept up to date with: who the clients are and what may be done.
// Not the rest of what the main window hears, or every sound, notice and alert
// would come twice.
const WALL_CHANNELS = new Set<string>([
  'SetFullClientList',
  'ClientPatches',
  'ClientUpdated',
  'SetTagList',
  'UpdateSettings',
  'ModeUpdated',
  'ShowOpened',
] satisfies SubscribeChannel[]);

function Create(): ElectronBrowserWindow {
  const Window: ElectronBrowserWindow = new BrowserWindow({
    show: false,
    backgroundColor: '#161618',
    title: 'Client Screens',
    width: 1280,
    height: 800,
    minWidth: 480,
    minHeight: 320,
    webPreferences: {
      ...BASE_WEB_PREFERENCES,
      preload: path.join(DIST_ROOT, 'bridge_main.js'),
      devTools: !app.isPackaged,
    },
    icon: getWindowIconPath(),
    ...WINDOW_CHROME_OPTIONS,
    // The main window is closed from its own menu. This one has none, so it gets the
    // system's buttons where macOS does not draw them already.
    ...(process.platform === 'darwin'
      ? {}
      : { titleBarOverlay: { color: '#161618', symbolColor: '#ffffff', height: 32 } }),
  });
  applyWindowSecurityGuards(Window);
  applyWindowZoomShortcuts(Window, {
    // While a client is controlled from this window, its keys go to the client.
    isPaused: () => RemoteDesktopManager.IsControlling(StreamKeyOf(Window.webContents)),
  });

  const Unregister = RegisterRendererSink((channel: string, ...args: unknown[]) => {
    if (WALL_CHANNELS.has(channel) && !Window.isDestroyed()) {
      Window.webContents.send(channel, ...args);
    }
  });
  // It goes with the main window: the app quits when its last window has closed, and
  // that must not be left waiting on this one.
  const Main = getMainWindow();
  const CloseWithMain = () => {
    if (!Window.isDestroyed()) Window.destroy();
  };
  Main?.once('closed', CloseWithMain);

  Window.once('ready-to-show', () => Window.show());
  Window.once('closed', () => {
    Unregister();
    if (Main && !Main.isDestroyed()) Main.removeListener('closed', CloseWithMain);
    setWallWindow(null);
  });
  Window.loadFile(path.join(DIST_ROOT, 'UI', 'remote-desktop-wall.html')).catch((Err: unknown) =>
    Logger.error('Failed to load the wall of client screens:', Err)
  );
  return Window;
}

/** Open the wall, or bring the one that is open to the front. */
export async function OpenWallWindow(): Promise<void> {
  const Open = getWallWindow();
  if (Open) {
    if (Open.isMinimized()) Open.restore();
    Open.show();
    Open.focus();
    return;
  }
  setWallWindow(Create());
  await RecordWallOpened();
}

/**
 * The wall's page has loaded: send it, and nobody else, what it starts from. The
 * live pushes above take it from there.
 */
export async function PushInitialWallState(): Promise<void> {
  const [ClientsErr, Clients] = await ClientManager.GetAll();
  const [GroupsErr, Groups] = await GroupManager.GetAll();
  if (ClientsErr || GroupsErr) {
    Logger.error('Failed to read the clients for the wall:', ClientsErr || GroupsErr);
  }
  const Settings = await SettingsManager.GetAll();
  const SettingGroups = await SettingsManager.GetGroups();
  const Tags = await TagManager.GetAllViews();
  const Window = getWallWindow();
  if (!Window) return;
  const Push = (channel: SubscribeChannel, ...args: unknown[]) =>
    Window.webContents.send(channel, ...args);
  // Changes still queued go out first: a patch made before this list would
  // otherwise land on top of it.
  FlushClientPushes();
  Push('UpdateSettings', Settings, SettingGroups);
  Push('SetTagList', Tags || []);
  Push('SetFullClientList', ToRendererClientList(Clients), Groups || []);
  Push('ModeUpdated', ModeManager.Get());
}
