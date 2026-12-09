// Loads xterm.js, the Live Terminal's screen, the first time one is opened.
//
// It is half a megabyte that most sessions of the app never need, so it is not
// in the page: its script and stylesheet (copied into vendors/ at install, see
// scripts/copy-xterm.js) are added on demand. Both are served from the app's
// own files, like every other vendored library, so this works offline.
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';

export interface XtermLibrary {
  Terminal: typeof Terminal;
  FitAddon: typeof FitAddon;
}

// What the two scripts leave on the page.
interface XtermGlobals {
  Terminal?: typeof Terminal;
  FitAddon?: { FitAddon?: typeof FitAddon };
}

const VENDOR_PATH = './vendors/xterm';

let Loading: Promise<XtermLibrary> | null = null;

function LoadScript(Source: string): Promise<void> {
  return new Promise((Resolve, Reject) => {
    const Script = document.createElement('script');
    Script.src = Source;
    Script.onload = () => Resolve();
    Script.onerror = () => Reject(new Error(`Failed to load ${Source}`));
    document.head.appendChild(Script);
  });
}

function LoadStylesheet(Source: string): void {
  const Link = document.createElement('link');
  Link.rel = 'stylesheet';
  Link.href = Source;
  document.head.appendChild(Link);
}

export function LoadXterm(): Promise<XtermLibrary> {
  if (Loading) return Loading;
  Loading = (async () => {
    LoadStylesheet(`${VENDOR_PATH}/xterm.css`);
    await LoadScript(`${VENDOR_PATH}/xterm.js`);
    await LoadScript(`${VENDOR_PATH}/addon-fit.js`);
    const Globals = globalThis as XtermGlobals;
    const TerminalClass = Globals.Terminal;
    const FitAddonClass = Globals.FitAddon?.FitAddon;
    if (typeof TerminalClass !== 'function' || typeof FitAddonClass !== 'function') {
      throw new Error('The terminal component did not load');
    }
    return { Terminal: TerminalClass, FitAddon: FitAddonClass };
  })();
  // A failed load is not remembered: the next attempt tries again.
  Loading.catch(() => {
    Loading = null;
  });
  return Loading;
}
