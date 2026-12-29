// Main-window ownership for the Electron main process.
//
// `src/main.ts` used to hold `MainWindow` as a module-local `let`, which meant
// every handler / broadcast subscriber that needed to guard against window
// teardown had to live in the same 2,600-line closure. Extracting the window
// reference behind get/set/has accessors lets the decomposed registrar and
// broadcast-bridge modules share it without a giant `deps` object, while main.ts
// remains the sole writer (it creates and tears down the BrowserWindow).

import type { BrowserWindow } from 'electron';
import { PushToRenderers } from './renderer-bus';

// The live BrowserWindow, or null before creation / after teardown. Callers that
// dereference the getter (`.webContents`/`.close()`) or hand it to Electron's
// `showMessageBox` guard with `hasMainWindow()` first (and assert / branch on the
// result), so the real value domain is expressed here rather than hidden behind `any`.
let MainWindow: BrowserWindow | null = null;

function getMainWindow(): BrowserWindow | null {
  return MainWindow;
}

function setMainWindow(window: BrowserWindow | null): void {
  MainWindow = window;
}

// True when a usable (non-destroyed) window exists. The canonical guard used
// before any webContents access or dialog parenting.
function hasMainWindow(): boolean {
  return !!MainWindow && !MainWindow.isDestroyed();
}

// Navbar/title sync when the open ShowTrak file path changes. Best-effort: the
// window may be mid-teardown, in which case the update is simply dropped.
function sendShowFileUpdated(filePath: string | null): void {
  try {
    if (hasMainWindow()) {
      PushToRenderers('ShowFileUpdated', filePath || null);
    }
  } catch {
    // Window may be mid-teardown; navbar update is non-critical.
  }
}

// The window with the wall of client screens (./remote-desktop-wall), while there is
// one. Kept here so that asking about it does not load what makes it.
let WallWindow: BrowserWindow | null = null;

function getWallWindow(): BrowserWindow | null {
  return WallWindow && !WallWindow.isDestroyed() ? WallWindow : null;
}

function setWallWindow(window: BrowserWindow | null): void {
  WallWindow = window;
}

/** Whether an IPC request came from the wall. */
function isWallWindow(event: unknown): boolean {
  const Sender = event ? (event as { sender?: unknown }).sender : undefined;
  const Window = getWallWindow();
  return !!Sender && !!Window && Window.webContents === Sender;
}

// The windows that each show one client (./remote-desktop-popout), by its UUID. Here for
// the same reason.
const PopoutWindows = new Map<string, BrowserWindow>();

function getPopoutWindow(UUID: string): BrowserWindow | null {
  const Window = PopoutWindows.get(UUID);
  return Window && !Window.isDestroyed() ? Window : null;
}

function setPopoutWindow(UUID: string, window: BrowserWindow | null): void {
  if (window) PopoutWindows.set(UUID, window);
  else PopoutWindows.delete(UUID);
}

/** The client whose own window an IPC request came from, if it came from one. */
function clientOfPopout(event: unknown): string | null {
  const Sender = event ? (event as { sender?: unknown }).sender : undefined;
  if (!Sender) return null;
  for (const [UUID, Window] of PopoutWindows) {
    if (!Window.isDestroyed() && Window.webContents === Sender) return UUID;
  }
  return null;
}

export {
  getPopoutWindow,
  setPopoutWindow,
  clientOfPopout,
  getMainWindow,
  setMainWindow,
  hasMainWindow,
  sendShowFileUpdated,
  getWallWindow,
  setWallWindow,
  isWallWindow,
};
