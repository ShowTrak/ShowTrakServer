// Watches the scripts directory and reloads the catalog, debounced, when
// anything in it changes.
import fs from 'fs';
import path from 'path';

import { CreateLogger } from '../Logger';

const Logger = CreateLogger('ScriptManager');

let ScriptDirectoryWatcher: fs.FSWatcher | null = null;
let ScriptDirectoryWatcherPath: string | null = null;
// The folder that watcher was started on (see FolderIdentity), and the number of
// the watch: it goes up each time a watcher is started.
let ScriptDirectoryWatcherFolder: string | null = null;
let WatchNumber = 0;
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
  ScriptDirectoryWatcherFolder = null;
}

// Which folder is at a path now, null when there is none. A watcher listens to the
// folder it was started on, not to the path: once that folder was deleted or moved
// away and another put in its place, it hears nothing of the new one. The inode and
// the time of creation together tell the two apart.
function FolderIdentity(Folder: string): string | null {
  try {
    const Stat = fs.statSync(Folder, { bigint: true });
    return `${Stat.ino}:${Stat.birthtimeNs}`;
  } catch {
    return null;
  }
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

// A folder that is not there cannot be watched, and nothing says when it is back.
// So it is looked for every few seconds (one look, no walk), and once it is there
// the catalog is reloaded as after any change, which is also what tells the window
// and the clients. Without that the next question to the server would read the
// folder for itself and tell nobody.
const FOLDER_RETURN_CHECK_MS = 5000;
let AwaitedFolder: { Path: string; Timer: ReturnType<typeof setTimeout> } | null = null;

// Answers the path that was waited for, null when none was.
function StopWaitingForFolder(): string | null {
  if (!AwaitedFolder) return null;
  const { Path, Timer } = AwaitedFolder;
  clearTimeout(Timer);
  AwaitedFolder = null;
  return Path;
}

function WaitForFolder(ScriptsDirectory: string, Reload: () => Promise<unknown>) {
  if (AwaitedFolder?.Path === ScriptsDirectory) return;
  StopWaitingForFolder();
  const Timer = setTimeout(() => {
    AwaitedFolder = null;
    if (FolderIdentity(ScriptsDirectory)) ScheduleScriptDirectoryReload(Reload);
    else WaitForFolder(ScriptsDirectory, Reload);
  }, FOLDER_RETURN_CHECK_MS);
  // Like the reload timer, never the thing that keeps the process alive.
  if (typeof Timer.unref === 'function') Timer.unref();
  AwaitedFolder = { Path: ScriptsDirectory, Timer };
}

// Watch ScriptsDirectory (and nothing else), calling Reload once changes to it
// settle. Answers the number of the watch that is on it now, 0 when it is not
// watched. The number stays the same for as long as one watcher has listened to one
// folder: what was read under another number may have missed a change. A folder
// that is not there is looked for until it is, and Reload called then.
export function EnsureScriptDirectoryWatcher(
  ScriptsDirectory: string,
  Reload: () => Promise<unknown>
): number {
  const Folder = ScriptsDirectory ? FolderIdentity(ScriptsDirectory) : null;
  if (!Folder) {
    CloseScriptDirectoryWatcher();
    if (ScriptsDirectory) WaitForFolder(ScriptsDirectory, Reload);
    else StopWaitingForFolder();
    return 0;
  }
  // The folder that was waited for is back, and this look found it before the
  // timer did: whoever asked reads it for itself, so the reload is still owed.
  // (Another scripts directory in use: the old one is simply no longer waited for.)
  if (StopWaitingForFolder() === ScriptsDirectory) ScheduleScriptDirectoryReload(Reload);
  if (
    ScriptDirectoryWatcher &&
    ScriptDirectoryWatcherPath === ScriptsDirectory &&
    ScriptDirectoryWatcherFolder === Folder
  ) {
    return WatchNumber;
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
    const Watcher = fs.watch(
      ScriptsDirectory,
      { recursive: RecursiveWatchSupported },
      (_EventType: string, FileName: string | Buffer | null) => {
        const Name = FileName ? String(FileName) : '';
        if (Name.includes('.DS_Store')) return;
        // Windows reports a watched folder that was deleted by its whole path, and
        // goes on reporting it without end: each report would put the reload off
        // again, for good, and keep a processor busy. Stop listening; the reload
        // reads what is there now.
        if (path.isAbsolute(Name) && ScriptDirectoryWatcher === Watcher) {
          CloseScriptDirectoryWatcher();
        }
        OnChange();
      }
    );
    // A watcher that fails says so once and is closed by then. Without a listener
    // that is an uncaught exception, which the app survives only through its last
    // line of defence, and this module would go on taking the folder for watched.
    // The catalog is read again only if the folder is no longer the one that was
    // watched, so that a folder which cannot be watched is not read over and over.
    Watcher.on('error', (Err: Error) => {
      Logger.warn(
        `The watch on the scripts directory (${ScriptsDirectory}) failed: ${Err.message}`
      );
      if (ScriptDirectoryWatcher !== Watcher) return;
      CloseScriptDirectoryWatcher();
      if (FolderIdentity(ScriptsDirectory) !== Folder) OnChange();
    });
    // Background filesystem watcher: like the reload timer above, it must never
    // be the thing holding the event loop open, or a clean shutdown (and the
    // test runner) would hang waiting on a watch that never ends on its own.
    if (typeof Watcher.unref === 'function') Watcher.unref();
    ScriptDirectoryWatcher = Watcher;
    ScriptDirectoryWatcherPath = ScriptsDirectory;
    ScriptDirectoryWatcherFolder = Folder;
    WatchNumber += 1;
    if (!RecursiveWatchSupported) WatchFoldersBelow(ScriptsDirectory, OnChange);
    Logger.log(
      `Watching scripts directory for changes: ${ScriptsDirectory} (${RecursiveWatchSupported ? 'recursive' : 'one watcher per folder'})`
    );
    return WatchNumber;
  } catch (Err) {
    Logger.warn(
      `Failed to watch scripts directory (${ScriptsDirectory}): ${(Err as Error).message}`
    );
    return 0;
  }
}
