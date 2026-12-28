// Watches the scripts directory and reloads the catalog, debounced, when
// anything in it changes.
import fs from 'fs';
import path from 'path';

import { CreateLogger } from '../Logger';

const Logger = CreateLogger('ScriptManager');

let ScriptDirectoryWatcher: fs.FSWatcher | null = null;
let ScriptDirectoryWatcherPath: string | null = null;
let ScriptDirectoryReloadTimer: ReturnType<typeof setTimeout> | null = null;
// Where the system cannot watch a whole tree with one watcher (Linux), every folder
// below the scripts directory has its own. Keyed by path, inode and time of creation:
// a folder that was deleted and made again is another one, whose old watcher hears
// nothing, and it is often given the same inode number.
const FolderWatchers = new Map<string, fs.FSWatcher>();

// Every folder below Folder. Links are not followed, and one that cannot be read
// is left out: what is in it cannot be deployed either.
function FoldersBelow(Folder: string, Found = new Map<string, string>()): Map<string, string> {
  try {
    for (const Entry of fs.readdirSync(Folder, { withFileTypes: true })) {
      if (!Entry.isDirectory()) continue;
      const Full = path.join(Folder, Entry.name);
      const Stat = fs.statSync(Full, { bigint: true });
      Found.set(`${Full}:${Stat.ino}:${Stat.birthtimeNs}`, Full);
      FoldersBelow(Full, Found);
    }
  } catch {
    /* intentional: gone again, or not ours to read */
  }
  return Found;
}

// Watch the folders there are now, and only those.
function WatchFoldersBelow(ScriptsDirectory: string, OnChange: () => void) {
  const Folders = FoldersBelow(ScriptsDirectory);
  for (const [Key, Watcher] of FolderWatchers) {
    if (Folders.has(Key)) continue;
    Watcher.close();
    FolderWatchers.delete(Key);
  }
  for (const [Key, Folder] of Folders) {
    if (FolderWatchers.has(Key)) continue;
    try {
      const Watcher = fs.watch(Folder, OnChange);
      Watcher.on('error', () => {});
      if (typeof Watcher.unref === 'function') Watcher.unref();
      FolderWatchers.set(Key, Watcher);
    } catch (Err) {
      Logger.warn(`Changes in ${Folder} will not be noticed: ${(Err as Error).message}`);
    }
  }
}

function CloseScriptDirectoryWatcher() {
  for (const Watcher of FolderWatchers.values()) Watcher.close();
  FolderWatchers.clear();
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
// settle. Answers whether it is being watched now.
export function EnsureScriptDirectoryWatcher(
  ScriptsDirectory: string,
  Reload: () => Promise<unknown>
): boolean {
  if (!ScriptsDirectory || !fs.existsSync(ScriptsDirectory)) {
    CloseScriptDirectoryWatcher();
    return false;
  }
  if (ScriptDirectoryWatcher && ScriptDirectoryWatcherPath === ScriptsDirectory) {
    return true;
  }

  CloseScriptDirectoryWatcher();

  const RecursiveWatchSupported = process.platform === 'darwin' || process.platform === 'win32';

  const OnChange = () => {
    ScheduleScriptDirectoryReload(() => {
      // First, so that nothing written from here on is missed.
      if (!RecursiveWatchSupported && ScriptDirectoryWatcher) {
        WatchFoldersBelow(ScriptsDirectory, OnChange);
      }
      return Reload();
    });
  };

  try {
    ScriptDirectoryWatcher = fs.watch(
      ScriptsDirectory,
      { recursive: RecursiveWatchSupported },
      (_EventType: string, FileName: string | Buffer | null) => {
        if (FileName && String(FileName).includes('.DS_Store')) return;
        OnChange();
      }
    );
    // Background filesystem watcher: like the reload timer above, it must never
    // be the thing holding the event loop open, or a clean shutdown (and the
    // test runner) would hang waiting on a watch that never ends on its own.
    if (typeof ScriptDirectoryWatcher.unref === 'function') ScriptDirectoryWatcher.unref();
    ScriptDirectoryWatcherPath = ScriptsDirectory;
    if (!RecursiveWatchSupported) WatchFoldersBelow(ScriptsDirectory, OnChange);
    Logger.log(
      `Watching scripts directory for changes: ${ScriptsDirectory} (${RecursiveWatchSupported ? 'recursive' : 'one watcher per folder'})`
    );
    return true;
  } catch (Err) {
    Logger.warn(
      `Failed to watch scripts directory (${ScriptsDirectory}): ${(Err as Error).message}`
    );
    return false;
  }
}
