// A client's screen in a window of its own: the Remote Desktop viewer and nothing else,
// one window for each client at most. The session goes on in it when one is open
// (RemoteDesktopManager.TakeOver); its page asks for that as soon as it is there.
//
// A window is about one client of the show that is open, with the feature on. It closes
// when any of that is over, and its session with it. Made on request, and this file is
// not loaded before the first time.
import type { ResultTuple } from '@showtrak/protocol';
import { Manager as BroadcastManager } from '../Modules/Broadcast';
import { Manager as ClientManager } from '../Modules/ClientManager';
import { ClientDisplayName } from '../Modules/AuditLog/status';
import type { SubscribeChannel } from '../Modules/IPCRegistry/channels';
import { CreateLogger } from '../Modules/Logger';
import { Manager as RemoteDesktopManager } from '../Modules/RemoteDesktopManager';
import { FlushClientPushes } from '../Modules/Server/client-push';
import { Manager as SettingsManager } from '../Modules/SettingsManager';
import { getMainWindow, getPopoutWindow, setPopoutWindow } from './app-window';
import { ToRendererClientList } from './broadcast-bridge-clients';
import { ShapeOf, ShapeWindow } from './popout-shape';
import { BringToFront, CreateSideWindow } from './side-window';
import { RecallPlace, type WindowPlace } from './window-places';

const Logger = CreateLogger('Main');

// A 720p picture under the title bar.
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 752;
/** How far each further window is from the one before, so that none hides another. */
const CASCADE_PX = 32;

const Open = new Set<string>();

/** Its own client, and what decides whether it can be shown. */
function Hear(UUID: string, Channel: string, ...Args: unknown[]): unknown[] | null {
  const Mine = (Entry: unknown) => (Entry as { UUID?: unknown } | null)?.UUID === UUID;
  switch (Channel as SubscribeChannel) {
    case 'UpdateSettings':
      return Args;
    case 'ClientPatches': {
      const Patches = Array.isArray(Args[0]) ? Args[0].filter(Mine) : [];
      return Patches.length ? [Patches] : null;
    }
    case 'SetFullClientList': {
      const Clients = Array.isArray(Args[0]) ? Args[0].filter(Mine) : [];
      return Clients.length ? [Clients, []] : null;
    }
    default:
      return null;
  }
}

/** Where it was the last time, or in front of the main window. */
function PlaceFor(UUID: string): Partial<WindowPlace> & { width: number; height: number } {
  const Before = RecallPlace(UUID);
  if (Before && 'x' in Before) return Before;
  const Size = Before ?? { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  const Main = getMainWindow();
  if (!Main || Main.isDestroyed()) return Size;
  const Behind = Main.getBounds();
  const Step = Open.size * CASCADE_PX;
  return {
    ...Size,
    x: Math.round(Behind.x + (Behind.width - Size.width) / 2) + Step,
    y: Math.round(Behind.y + (Behind.height - Size.height) / 2) + Step,
  };
}

/** The client's window shows this monitor from now on. */
export async function ShapePopoutWindow(UUID: string, ScreenNumber: number | null): Promise<void> {
  const [, Client] = await ClientManager.Get(UUID);
  const Shape = ShapeOf(Client?.DisplayList, ScreenNumber);
  const Window = getPopoutWindow(UUID);
  if (Shape && Window) ShapeWindow(Window, Shape);
}

/** Show a client in its own window, or bring that to the front. */
export async function OpenPopoutWindow(
  UUID: string,
  ScreenNumber: number | null
): Promise<ResultTuple<boolean>> {
  const [Err, Client] = await ClientManager.Get(UUID);
  if (Err || !Client) return [Err || 'Client not found.', null];
  const There = getPopoutWindow(UUID);
  if (There) {
    BringToFront(There);
    return [null, true];
  }
  const Window = CreateSideWindow({
    Title: `${ClientDisplayName(Client)} - View Only`,
    Page: 'remote-desktop-popout.html',
    Query: { client: UUID, ...(ScreenNumber ? { screen: String(ScreenNumber) } : {}) },
    Place: PlaceFor(UUID),
    PlaceName: UUID,
    Hear: (Channel, ...Args) => Hear(UUID, Channel, ...Args),
    OnClosed: () => {
      Open.delete(UUID);
      setPopoutWindow(UUID, null);
      RemoteDesktopManager.SetPoppedOut(UUID, false);
    },
  });
  // Its page crashed: a black window that belongs to nothing.
  Window.webContents.once('render-process-gone', () => Close(UUID));
  Open.add(UUID);
  setPopoutWindow(UUID, Window);
  // Before it is shown.
  const Shape = ShapeOf(Client.DisplayList, ScreenNumber ?? Client.RemoteDesktopScreen);
  if (Shape) ShapeWindow(Window, Shape);
  RemoteDesktopManager.SetPoppedOut(UUID, true);
  return [null, true];
}

/** Its page has loaded: what it starts from. The live pushes take it from there. */
export async function PushInitialPopoutState(UUID: string): Promise<void> {
  const [Err, Client] = await ClientManager.Get(UUID);
  if (Err) Logger.error('Failed to read the client of a Remote Desktop window:', Err);
  const Settings = await SettingsManager.GetAll();
  const SettingGroups = await SettingsManager.GetGroups();
  const Window = getPopoutWindow(UUID);
  if (!Window || !Client) return Close(UUID);
  const Push = (channel: SubscribeChannel, ...args: unknown[]) =>
    Window.webContents.send(channel, ...args);
  // Changes still queued go out first, or they would land on top of this.
  FlushClientPushes();
  Push('UpdateSettings', Settings, SettingGroups);
  Push('SetFullClientList', ToRendererClientList([Client]), []);
}

function Close(UUID: string): void {
  // Its session ends with it (registrars/remote-desktop).
  getPopoutWindow(UUID)?.destroy();
}

function CloseAll(): void {
  for (const UUID of [...Open]) Close(UUID);
}

BroadcastManager.on('ClientDeleted', Close);
// Another show was opened. Its clients may have the same names and be other machines.
BroadcastManager.on('ReinitializeSystem', CloseAll);
BroadcastManager.on('RemoteDesktopSettingChanged', () => {
  RemoteDesktopManager.IsEnabled()
    .then((Enabled) => {
      if (!Enabled) CloseAll();
    })
    .catch((Err: unknown) => Logger.error('Failed to read the Remote Desktop setting:', Err));
});
// A client that was replaced by another machine goes on under that one's UUID.
BroadcastManager.on('ClientListChanged', () => {
  for (const UUID of Open) {
    ClientManager.Get(UUID)
      .then(([, Client]) => {
        if (!Client) Close(UUID);
      })
      .catch((Err: unknown) => Logger.error('Failed to look up a popped out client:', Err));
  }
});
