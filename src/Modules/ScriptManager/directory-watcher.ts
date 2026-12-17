// Watches the scripts directory and reloads the catalog, debounced, when
// anything in it changes.
import fs from 'fs';

import { CreateLogger } from '../Logger';

const Logger = CreateLogger('ScriptManager');

let ScriptDirectoryWatcher: fs.FSWatcher | null = null;
let ScriptDirectoryWatcherPath: string | null = null;
let ScriptDirectoryReloadTimer: ReturnType<typeof setTimeout> | null = null;

function CloseScriptDirectoryWatcher() {
  if (!ScriptDirectoryWatcher) return;
  try {
    ScriptDirectoryWatcher.close();
  } catch {
    /* intentional: closing an already-closed fs watcher is harmless */
  }
  ScriptDirectoryWatcher = null;
  ScriptDirectoryWatcherPath = null;
}

function ScheduleScriptDirectoryReload(Reload: () => Promise<unknown>) {
  if (ScriptDirectoryReloadTimer) clearTimeout(ScriptDirectoryReloadTimer);
  ScriptDirectoryReloadTimer = setTimeout(async () => {
    ScriptDirectoryReloadTimer = null;
    try {
      await Reload();
    } catch (Err) {
      Logger.error('Failed to reload scripts after filesystem change:', Err);
    }
  }, 350);
  // Debounce timer for a background reload: it must never, on its own, keep the
  // process alive (the app's main process always is).
  if (typeof ScriptDirectoryReloadTimer.unref === 'function') ScriptDirectoryReloadTimer.unref();
}

// Watch ScriptsDirectory (and nothing else), calling Reload once changes to it
// settle.
export function EnsureScriptDirectoryWatcher(
  ScriptsDirectory: string,
  Reload: () => Promise<unknown>
) {
  if (!ScriptsDirectory || !fs.existsSync(ScriptsDirectory)) {
    CloseScriptDirectoryWatcher();
    return;
  }
  if (ScriptDirectoryWatcher && ScriptDirectoryWatcherPath === ScriptsDirectory) {
    return;
  }

  CloseScriptDirectoryWatcher();

  const RecursiveWatchSupported = process.platform === 'darwin' || process.platform === 'win32';

  try {
    ScriptDirectoryWatcher = fs.watch(
      ScriptsDirectory,
      { recursive: RecursiveWatchSupported },
      (_EventType: string, FileName: string | Buffer | null) => {
        if (FileName && String(FileName).includes('.DS_Store')) return;
        ScheduleScriptDirectoryReload(Reload);
      }
    );
    // Background filesystem watcher: like the reload timer above, it must never
    // be the thing holding the event loop open, or a clean shutdown (and the
    // test runner) would hang waiting on a watch that never ends on its own.
    if (typeof ScriptDirectoryWatcher.unref === 'function') ScriptDirectoryWatcher.unref();
    ScriptDirectoryWatcherPath = ScriptsDirectory;
    Logger.log(
      `Watching scripts directory for changes: ${ScriptsDirectory} (${RecursiveWatchSupported ? 'recursive' : 'non-recursive'})`
    );
  } catch (Err) {
    Logger.warn(
      `Failed to watch scripts directory (${ScriptsDirectory}): ${(Err as Error).message}`
    );
  }
}
