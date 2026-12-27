import path from 'path';
import fs from 'fs';

import { CreateLogger } from '../Logger';
import { Manager as DB } from '../DB';
import { Manager as AppDataManager } from '../AppData';
import { Manager as Broadcast } from '../Broadcast';
import { Config } from '../Config';
import { CompareLooseVersions, IsObject } from '@showtrak/protocol/common';
import { CreateShowFileInfoRepository } from '../DB/repositories/show-file-info';
import type { ResultTuple, ShowFileOpenOutcome, ShowFileUpgrade } from '@showtrak/protocol';

const Logger = CreateLogger('BackupManager');
const ShowFileInfo = CreateShowFileInfoRepository(DB);

// Results are the protocol's ResultTuple: the show-file IPC handlers answer
// with them as they are.

// ShowFileUpgrade (from the protocol) is a show file last saved by an older
// ShowTrak Server, waiting on the operator to agree to upgrade it. FileVersion
// is null for a file saved before versions were stamped into show files.

// The DB layer's error slot is opaque (Error or string); flatten it for the
// renderer-facing [message, null] tuples.
function ErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

function LoadPersistedFilePath(): string | null {
  try {
    const StatePath = AppDataManager.GetStateFilePath();
    if (!fs.existsSync(StatePath)) return null;
    const State: unknown = JSON.parse(fs.readFileSync(StatePath, 'utf8'));
    return IsObject(State) && typeof State.CurrentFilePath === 'string'
      ? State.CurrentFilePath
      : null;
  } catch (err) {
    Logger.error('Failed to read persisted show file path:', err);
    return null;
  }
}

// Path of the .ShowTrak file currently in use. Persisted to disk (outside the
// swappable show database) so the same file is shown as "open" after a relaunch.
// Loaded once on startup from the app-level state file.
let CurrentFilePath: string | null = LoadPersistedFilePath();

function WriteStoredFilePath(Value: string | null): boolean {
  try {
    const StatePath = AppDataManager.GetStateFilePath();
    const Dir = path.dirname(StatePath);
    if (!fs.existsSync(Dir)) fs.mkdirSync(Dir, { recursive: true });
    fs.writeFileSync(StatePath, JSON.stringify({ CurrentFilePath: Value }, null, 2), 'utf8');
    return true;
  } catch (err) {
    Logger.error('Failed to persist show file path:', err);
    return false;
  }
}

function PersistFilePath(Value: string | null): void {
  CurrentFilePath = Value || null;
  WriteStoredFilePath(CurrentFilePath);
}

// Run something that replaces the working data. The stored path is cleared
// first and written again after: a start after a crash (or a failed write) in
// between then finds data with no file and asks where to save it, instead of
// saving one show over the file of another.
async function ReplaceWorkingData(
  Replace: () => ReturnType<typeof DB.ResetToEmpty>
): ReturnType<typeof DB.ResetToEmpty> {
  // Tried again for a moment: on Windows another program can hold the file.
  let Cleared = WriteStoredFilePath(null);
  for (const Delay of [50, 150, 300]) {
    if (Cleared) break;
    await new Promise((resolve) => setTimeout(resolve, Delay));
    Cleared = WriteStoredFilePath(null);
  }
  if (!Cleared) return [new Error('Could not record which show file is open'), null];
  const Result = await Replace();
  if (Result[0]) WriteStoredFilePath(CurrentFilePath);
  return Result;
}

// Saving, opening and the rest run one at a time. An autosave of one show that
// overlapped the opening of another wrote the new show into the old file.
let Queue: Promise<unknown> = Promise.resolve();
function OneAtATime<T>(Work: () => Promise<T>): Promise<T> {
  const Run = Queue.then(Work);
  Queue = Run.catch(() => {});
  return Run;
}

// The older show file the operator is being asked whether to upgrade. Nothing
// writes to it, not even autosave, until they answer.
let PendingUpgrade: ShowFileUpgrade | null = null;
// Whether the working data is that file's own, left open last session. Not so
// for a file the operator picks, even one at the same path.
let PendingIsWorkingData = false;

// Files this session may overwrite without looking again: already backed up,
// or found to have been saved by this version. Keyed by SamePathKey.
const SafeToOverwrite = new Set<string>();

function SamePathKey(FilePath: string): string {
  const Resolved = path.resolve(FilePath);
  return process.platform === 'linux' ? Resolved : Resolved.toLowerCase();
}

function IsSamePath(A: string | null, B: string | null): boolean {
  return !!A && !!B && SamePathKey(A) === SamePathKey(B);
}

function BackupTimestamp(At: Date): string {
  const Pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${At.getFullYear()}-${Pad(At.getMonth() + 1)}-${Pad(At.getDate())} ` +
    `${Pad(At.getHours())}-${Pad(At.getMinutes())}-${Pad(At.getSeconds())}`
  );
}

function HoldForUpgrade(
  FilePath: string,
  FileVersion: string | null,
  IsWorkingData: boolean
): ShowFileUpgrade {
  PendingIsWorkingData = IsWorkingData;
  PendingUpgrade = {
    FilePath,
    FileName: path.basename(FilePath),
    FileVersion,
    CurrentVersion: Config.Application.Version,
  };
  Logger.log('Show file needs upgrading, awaiting confirmation:', FilePath);
  return PendingUpgrade;
}

const ShowFiles = {
  GetCurrentFilePath(): string | null {
    return CurrentFilePath;
  },

  // Whether the show file at FilePath was last saved by an older ShowTrak
  // Server than this one (or before versions were recorded at all), and so
  // would be upgraded by this version writing to it.
  async InspectFile(
    FilePath: string
  ): Promise<ResultTuple<{ NeedsUpgrade: boolean; FileVersion: string | null }>> {
    const [Err, Info] = await DB.ReadFileInfo(FilePath);
    if (Err || !Info) return [ErrorMessage(Err), null];
    const FileVersion = Info.SavedWithVersion;
    // Loose ordering: the stamp is whatever version string saved the file, and
    // it has to rank a pre-release below its release, so a show saved by
    // 3.37.0-beta.2 is backed up before 3.37.0 rewrites it.
    const NeedsUpgrade =
      !FileVersion || CompareLooseVersions(FileVersion, Config.Application.Version) < 0;
    return [null, { NeedsUpgrade, FileVersion }];
  },

  // Copy a show file, untouched, into the Backups folder before anything is
  // written to it. The copy is named after the original and the version that
  // last saved it, e.g. "Main Stage (v3.28.0) 2026-10-26 14-03-12.ShowTrak".
  async BackupFile(FilePath: string, FileVersion: string | null): Promise<ResultTuple<string>> {
    try {
      const Dir = AppDataManager.GetBackupsDirectory();
      if (!fs.existsSync(Dir)) fs.mkdirSync(Dir, { recursive: true });
      const Ext = path.extname(FilePath) || '.ShowTrak';
      const Base = path.basename(FilePath, path.extname(FilePath));
      const Stem = `${Base} (v${FileVersion || 'unknown'}) ${BackupTimestamp(new Date())}`;
      let Target = path.join(Dir, `${Stem}${Ext}`);
      for (let n = 2; fs.existsSync(Target); n++) Target = path.join(Dir, `${Stem} (${n})${Ext}`);
      // Asynchronous: a show file can be tens of megabytes, and a synchronous
      // copy stalled every client socket and monitor for its duration.
      await fs.promises.copyFile(FilePath, Target, fs.constants.COPYFILE_EXCL);
      SafeToOverwrite.add(SamePathKey(FilePath));
      Logger.log('Backed up show file before upgrading it:', FilePath, '->', Target);
      return [null, Target];
    } catch (err) {
      Logger.error('Failed to back up show file:', err);
      return [`Failed to back up the show file: ${ErrorMessage(err)}`, null];
    }
  },

  // "Open" from the UI. A file saved by this version (or a newer one) opens
  // straight away. An older one is left untouched and held as the pending
  // upgrade until the operator answers with AcceptUpgrade or DeclineUpgrade.
  async RequestOpen(FilePath: string): Promise<ResultTuple<ShowFileOpenOutcome>> {
    if (!fs.existsSync(FilePath)) {
      Logger.error('ShowTrak file does not exist:', FilePath);
      return ['ShowTrak file does not exist', null];
    }
    const [InspectErr, Inspection] = await ShowFiles.InspectFile(FilePath);
    if (InspectErr || !Inspection) return [InspectErr, null];
    if (Inspection.NeedsUpgrade) {
      return [
        null,
        {
          Status: 'UpgradeRequired',
          Upgrade: HoldForUpgrade(FilePath, Inspection.FileVersion, false),
        },
      ];
    }
    const [OpenErr] = await ShowFiles.Open(FilePath);
    if (OpenErr) return [OpenErr, null];
    return [null, { Status: 'Opened', FilePath }];
  },

  // Boot-time check of the show file left open last session. After ShowTrak
  // Server updates it was last saved by an older version, so it is held as the
  // pending upgrade until the operator answers. Returns that upgrade, or null
  // when there is nothing to ask.
  async CheckCurrentFile(): Promise<ResultTuple<ShowFileUpgrade | null>> {
    if (PendingUpgrade) return [null, PendingUpgrade];
    const FilePath = CurrentFilePath;
    if (!FilePath || !fs.existsSync(FilePath)) return [null, null];
    if (SafeToOverwrite.has(SamePathKey(FilePath))) return [null, null];
    const [Err, Inspection] = await ShowFiles.InspectFile(FilePath);
    if (Err || !Inspection) return [Err, null];
    if (!Inspection.NeedsUpgrade) {
      SafeToOverwrite.add(SamePathKey(FilePath));
      return [null, null];
    }
    return [null, HoldForUpgrade(FilePath, Inspection.FileVersion, true)];
  },

  GetPendingUpgrade(): ShowFileUpgrade | null {
    return PendingUpgrade;
  },

  // The operator agreed to upgrade the pending file: back it up, then open it
  // and save it straight back so the file itself is upgraded. When it is the
  // file already open from last session, the working data (which may hold
  // changes not yet saved) is kept as it is and the file is upgraded on its
  // next save.
  async AcceptUpgrade(): Promise<ResultTuple<{ FilePath: string; BackupPath: string }>> {
    const Upgrade = PendingUpgrade;
    if (!Upgrade) return ['No show file upgrade is waiting for confirmation', null];
    if (!fs.existsSync(Upgrade.FilePath)) {
      PendingUpgrade = null;
      return ['ShowTrak file does not exist', null];
    }
    const [BackupErr, BackupPath] = await ShowFiles.BackupFile(
      Upgrade.FilePath,
      Upgrade.FileVersion
    );
    if (BackupErr || !BackupPath) return [BackupErr, null];
    PendingUpgrade = null;
    if (!PendingIsWorkingData) {
      const [OpenErr] = await ShowFiles.Open(Upgrade.FilePath);
      if (OpenErr) return [OpenErr, null];
      const [SaveErr] = await ShowFiles.Save(Upgrade.FilePath);
      if (SaveErr) return [SaveErr, null];
    }
    return [null, { FilePath: Upgrade.FilePath, BackupPath }];
  },

  // The operator declined: the older file is left exactly as it is and the
  // working data is cleared with no show file open, ready for a new show to
  // be created in its place.
  async DeclineUpgrade(): Promise<ResultTuple<string>> {
    if (!PendingUpgrade) return ['No show file upgrade is waiting for confirmation', null];
    PendingUpgrade = null;
    const [Err] = await ReplaceWorkingData(() => DB.ResetToEmpty());
    if (Err) {
      Logger.error('Failed to clear working data after a declined upgrade:', Err);
      return [ErrorMessage(Err), null];
    }
    if (typeof DB.MarkClean === 'function') DB.MarkClean();
    PersistFilePath(null);
    Broadcast.emit('ReinitializeSystem');
    return [null, 'Upgrade declined'];
  },

  // Boot-time integrity check: if a show file was open last session but has since
  // been deleted or moved, the working database no longer corresponds to a real
  // file. Wipe the working data and clear the pointer so the user is prompted to
  // open an existing file or create a new one (instead of silently editing data
  // that can no longer be saved back to its origin). Returns { Missing } where
  // Missing indicates the previously open file was gone, and FilePath where it
  // was expected.
  async EnsureCurrentFileExists(): Promise<ResultTuple<{ Missing: boolean; FilePath?: string }>> {
    if (!CurrentFilePath) return [null, { Missing: false }];
    if (fs.existsSync(CurrentFilePath)) return [null, { Missing: false }];
    const MissingPath = CurrentFilePath;

    Logger.warn('Previously open show file is missing, wiping working data:', MissingPath);
    const [Err] = await ReplaceWorkingData(() => DB.ResetToEmpty());
    if (Err) {
      Logger.error('Failed to wipe working data after missing show file:', Err);
      return [ErrorMessage(Err), null];
    }
    if (typeof DB.MarkClean === 'function') DB.MarkClean();
    PersistFilePath(null);
    Broadcast.emit('ReinitializeSystem');
    return [null, { Missing: true, FilePath: MissingPath }];
  },

  // True when the working database holds data but no show file is associated with
  // it (e.g. upgrading from a pre-show-file version). The renderer uses this to
  // force a "Save As" before continuing so the legacy data is not lost.
  async HasUnsavedWorkingData(): Promise<boolean> {
    if (CurrentFilePath) return false;
    return await DB.HasData();
  },

  async HasUnsavedChanges(): Promise<boolean> {
    if (typeof DB.HasUnsavedChanges !== 'function') return false;
    return await DB.HasUnsavedChanges();
  },

  // "Save As": write the entire working database out to a portable .ShowTrak
  // file. The whole database is dumped as a single snapshot, so there is no
  // per-table maintenance and runtime performance is unaffected (the cost is
  // taken only when saving).
  //
  // Every save stamps the file with this version. A file an older version saved
  // is never overwritten unseen: the pending upgrade, or the file left open
  // last session before its upgrade is confirmed, is refused; any other older
  // show file (one replaced by Save As, say) is backed up first.
  async Save(Path: string): Promise<ResultTuple<string>> {
    Logger.log('Saving ShowTrak file to:', Path);
    if (PendingUpgrade && IsSamePath(Path, PendingUpgrade.FilePath)) {
      return ['Confirm the show file upgrade before saving', null];
    }
    const Key = SamePathKey(Path);
    if (!SafeToOverwrite.has(Key) && fs.existsSync(Path)) {
      // A file that is not a show file at all is left to the save dialog.
      const [, Inspection] = await ShowFiles.InspectFile(Path);
      if (Inspection && Inspection.NeedsUpgrade) {
        if (IsSamePath(Path, CurrentFilePath)) {
          Logger.warn('Refusing to save over an older show file before its upgrade is confirmed');
          return ['Confirm the show file upgrade before saving', null];
        }
        const [BackupErr] = await ShowFiles.BackupFile(Path, Inspection.FileVersion);
        if (BackupErr) return [BackupErr, null];
      }
    }
    const [StampErr] = await ShowFileInfo.Set('SavedWithVersion', Config.Application.Version);
    if (StampErr) {
      Logger.error('Failed to stamp the show file version:', StampErr);
      return [ErrorMessage(StampErr), null];
    }
    const [Err] = await DB.SnapshotTo(Path);
    if (Err) {
      Logger.error('Failed to save ShowTrak file:', Err);
      return [ErrorMessage(Err), null];
    }
    if (typeof DB.MarkClean === 'function') DB.MarkClean();
    SafeToOverwrite.add(Key);
    PersistFilePath(Path);
    return [null, 'Saved successfully'];
  },

  // "Open": replace the working database with the selected .ShowTrak file. The
  // DB layer validates the file, swaps it in, and re-applies schema migrations.
  // A full re-hydration of in-memory caches/UI is then triggered. The UI goes
  // through RequestOpen, which asks before an older file is upgraded.
  async Open(Path: string): Promise<ResultTuple<string>> {
    Logger.log('Opening ShowTrak file from:', Path);
    if (!fs.existsSync(Path)) {
      Logger.error('ShowTrak file does not exist:', Path);
      return ['ShowTrak file does not exist', null];
    }
    const [Err] = await ReplaceWorkingData(() => DB.ReplaceWithFile(Path));
    if (Err) {
      Logger.error('Failed to open ShowTrak file:', Err);
      return [ErrorMessage(Err), null];
    }
    if (typeof DB.MarkClean === 'function') DB.MarkClean();
    PersistFilePath(Path);
    Broadcast.emit('ReinitializeSystem');
    return [null, 'Opened successfully'];
  },

  // "New": reset the working database to an empty show and save it straight
  // away to Path, so a new show always has a file behind it.
  async New(Path: string): Promise<ResultTuple<string>> {
    Logger.log('Creating new ShowTrak show at:', Path);
    const [Err] = await ReplaceWorkingData(() => DB.ResetToEmpty());
    if (Err) {
      Logger.error('Failed to create new show:', Err);
      return [ErrorMessage(Err), null];
    }
    if (typeof DB.MarkClean === 'function') DB.MarkClean();
    PersistFilePath(null);
    Broadcast.emit('ReinitializeSystem');
    const [StampErr] = await ShowFileInfo.Set('CreatedWithVersion', Config.Application.Version);
    if (StampErr) Logger.error('Failed to stamp the show file creation version:', StampErr);
    const [SaveErr] = await ShowFiles.Save(Path);
    if (SaveErr) return [SaveErr, null];
    return [null, 'New show created'];
  },
};

const Manager = {
  ...ShowFiles,
  RequestOpen: (Path: string) => OneAtATime(() => ShowFiles.RequestOpen(Path)),
  CheckCurrentFile: () => OneAtATime(() => ShowFiles.CheckCurrentFile()),
  AcceptUpgrade: () => OneAtATime(() => ShowFiles.AcceptUpgrade()),
  DeclineUpgrade: () => OneAtATime(() => ShowFiles.DeclineUpgrade()),
  EnsureCurrentFileExists: () => OneAtATime(() => ShowFiles.EnsureCurrentFileExists()),
  Open: (Path: string) => OneAtATime(() => ShowFiles.Open(Path)),
  New: (Path: string) => OneAtATime(() => ShowFiles.New(Path)),
  Save(Path: string): Promise<ResultTuple<string>> {
    // A save of the open show that waited while another was opened is dropped:
    // the data it was asked to save is no longer there.
    const OfOpenShow = IsSamePath(Path, CurrentFilePath);
    return OneAtATime(async () => {
      if (OfOpenShow && !IsSamePath(Path, CurrentFilePath)) {
        return ['Another show was opened before this one could be saved', null];
      }
      return ShowFiles.Save(Path);
    });
  },
};

export { Manager };
export type { ShowFileOpenOutcome, ShowFileUpgrade };
