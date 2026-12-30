// A window beside the main one: the wall of client screens (./remote-desktop-wall), and
// a client that was popped out (./remote-desktop-popout). Made in one place so that none
// is ever less well guarded than the main window, hears more than its share, or keeps
// the app running once the main window has closed.
import path from 'path';
import type { BrowserWindow as ElectronBrowserWindow } from 'electron';
import { app, BrowserWindow } from 'electron/main';
import {
  applyWindowSecurityGuards,
  applyWindowZoomShortcuts,
} from '@showtrak/protocol/electron-main';
import { DIST_ROOT } from '../Modules/Config/dist-root';
import { CreateLogger } from '../Modules/Logger';
import { Manager as RemoteDesktopManager } from '../Modules/RemoteDesktopManager';
import { getMainWindow } from './app-window';
import { StreamKeyOf } from './ipc/desktop-streams';
import { RegisterRendererSink } from './renderer-bus';
import { BASE_WEB_PREFERENCES, WINDOW_CHROME_OPTIONS, getWindowIconPath } from './window-options';
import { OntoScreens, StorePlace, type WindowPlace } from './window-places';

const Logger = CreateLogger('Main');

// What the page paints its title bar with (--surface-2): the system's buttons lie in it.
const TITLE_BAR_COLOUR = '#1d1a2f';
/** How high that is (.side-title). */
export const SIDE_TITLE_HEIGHT = 32;

export interface SideWindowOptions {
  /** Until its page has one of its own. */
  Title: string;
  /** In dist/UI. */
  Page: string;
  Query?: Record<string, string>;
  Place: { x?: number; y?: number; width: number; height: number };
  /** Where it is when it closes is remembered by this name (./window-places). */
  PlaceName: string;
  /** What it is told of a push to the main window: its arguments, or null for nothing. */
  Hear(Channel: string, ...Args: unknown[]): unknown[] | null;
  OnClosed(): void;
}

const HasPlace = (Place: SideWindowOptions['Place']): Place is WindowPlace =>
  Place.x !== undefined && Place.y !== undefined;

export function CreateSideWindow(Options: SideWindowOptions): ElectronBrowserWindow {
  const Window: ElectronBrowserWindow = new BrowserWindow({
    show: false,
    backgroundColor: '#161618',
    title: Options.Title,
    // Without a place, the system finds one.
    ...(HasPlace(Options.Place) ? OntoScreens(Options.Place) : Options.Place),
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
    // system's buttons. macOS draws them already: there it is only for the page to know
    // how much of the title bar they leave.
    ...(process.platform === 'darwin'
      ? { titleBarOverlay: { height: SIDE_TITLE_HEIGHT } }
      : {
          titleBarOverlay: {
            color: TITLE_BAR_COLOUR,
            symbolColor: '#ffffff',
            height: SIDE_TITLE_HEIGHT,
          },
        }),
  });
  applyWindowSecurityGuards(Window);
  applyWindowZoomShortcuts(Window, {
    // While a client is controlled from this window, its keys go to the client.
    isPaused: () => RemoteDesktopManager.IsControlling(StreamKeyOf(Window.webContents)),
  });

  const Unregister = RegisterRendererSink((channel: string, ...args: unknown[]) => {
    const Heard = Window.isDestroyed() ? null : Options.Hear(channel, ...args);
    if (Heard) Window.webContents.send(channel, ...Heard);
  });
  // It goes with the main window: the app quits when its last window has closed, and
  // that must not be left waiting on this one.
  const Main = getMainWindow();
  const CloseWithMain = () => {
    if (!Window.isDestroyed()) Window.destroy();
  };
  Main?.once('closed', CloseWithMain);

  // Only looked at here, and written once, when it closes.
  let Place: WindowPlace | null = null;
  const Placed = () => {
    if (!Window.isMinimized() && !Window.isFullScreen()) Place = Window.getNormalBounds();
  };
  Window.on('move', Placed);
  Window.on('resize', Placed);

  Window.once('ready-to-show', () => Window.show());
  Window.once('closed', () => {
    Unregister();
    if (Main && !Main.isDestroyed()) Main.removeListener('closed', CloseWithMain);
    if (Place) StorePlace(Options.PlaceName, Place);
    Options.OnClosed();
  });
  Window.loadFile(path.join(DIST_ROOT, 'UI', Options.Page), { query: Options.Query }).catch(
    (Err: unknown) => {
      // Closed again before it was there.
      if (!Window.isDestroyed()) Logger.error(`Failed to load ${Options.Page}:`, Err);
    }
  );
  return Window;
}

export function BringToFront(Window: ElectronBrowserWindow): void {
  if (Window.isMinimized()) Window.restore();
  Window.show();
  Window.focus();
}
