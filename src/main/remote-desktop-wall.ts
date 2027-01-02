// Multiview, the wall of client screens: a window of its own, opened from the main one, that
// shows a small picture of many clients side by side. The pictures are asked for by
// RemoteDesktopManager while the page says what it is showing (SetRemoteDesktopWall);
// this is the window, and what it is told of the clients.
//
// Made on request and gone when closed, and this file is not loaded before the first
// time.
import type { BrowserWindow as ElectronBrowserWindow } from 'electron';
import { Manager as ClientManager } from '../Modules/ClientManager';
import { Manager as GroupManager } from '../Modules/GroupManager';
import { Manager as ModeManager } from '../Modules/ModeManager';
import { Manager as SettingsManager } from '../Modules/SettingsManager';
import { Manager as TagManager } from '../Modules/TagManager';
import { RecordWallOpened } from '../Modules/RemoteDesktopManager/audit';
import { CreateLogger } from '../Modules/Logger';
import { FlushClientPushes } from '../Modules/Server/client-push';
import type { SubscribeChannel } from '../Modules/IPCRegistry/channels';
import { getWallWindow, setWallWindow } from './app-window';
import { ToRendererClientList } from './broadcast-bridge-clients';
import { BringToFront, CreateSideWindow } from './side-window';
import { RecallPlace } from './window-places';

const Logger = CreateLogger('Main');

const PLACE_NAME = 'client-screens';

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
  return CreateSideWindow({
    Title: 'Multiview',
    Page: 'remote-desktop-wall.html',
    Place: RecallPlace(PLACE_NAME) ?? { width: 1280, height: 800 },
    PlaceName: PLACE_NAME,
    Hear: (Channel, ...Args) => (WALL_CHANNELS.has(Channel) ? Args : null),
    OnClosed: () => setWallWindow(null),
  });
}

/** Open the wall, or bring the one that is open to the front. */
export async function OpenWallWindow(): Promise<void> {
  const Open = getWallWindow();
  if (Open) return BringToFront(Open);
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
