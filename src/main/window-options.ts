// What every ShowTrak Server window is made with: the renderer's isolation, the
// title bar the page draws its own bar behind, and the icon. One place, so that a
// second window can never be made with less than the first.
import path from 'path';
import type { BrowserWindowConstructorOptions } from 'electron';
import { DIST_ROOT } from '../Modules/Config/dist-root';

export const BASE_WEB_PREFERENCES = Object.freeze({
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webSecurity: true,
});

const WINDOW_DRAGBAR_HEIGHT_PX = 32;
// Exactly what macOS says they are: in a window with a title bar overlay, one pixel off puts
// them three pixels too low.
const MAC_TRAFFIC_LIGHT_DIAMETER_PX = 14;
const MAC_TRAFFIC_LIGHT_LEFT_PADDING_PX = 12;
const MAC_TRAFFIC_LIGHT_TOP_PADDING_PX = Math.max(
  0,
  Math.round((WINDOW_DRAGBAR_HEIGHT_PX - MAC_TRAFFIC_LIGHT_DIAMETER_PX) / 2)
);

export const WINDOW_CHROME_OPTIONS: Pick<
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

export function getWindowIconPath(): string {
  const iconName = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  return path.join(DIST_ROOT, 'images', iconName);
}
