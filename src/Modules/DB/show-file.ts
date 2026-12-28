// The database as a file on disk: the header tag that marks a ShowTrak file,
// the durable rename and flushes a save relies on, and the read-only checks a
// .ShowTrak file passes before it is opened or its stamps are read.
import fs from 'fs';

import { CreateLogger } from '../Logger';
import type { ShowFileInfo } from '@showtrak/protocol';
import type { DBResult } from './types';

import { Database as SqliteDatabase, OPEN_READONLY } from 'sqlite3';

const Logger = CreateLogger('DB');

// SQLite header "application_id" magic number used to tag ShowTrak database
// files (.ShowTrak). Spells "SHOT" (ShowTrak) so a file can be positively
// identified as ours before it is swapped in. See sqlite.org/fileformat2.html
export const SHOWTRAK_APPLICATION_ID = 0x53484f54;

// Error codes a rename over an existing file can transiently fail with on
// Windows, while antivirus, a sync client (OneDrive, Dropbox) or the search
// indexer briefly holds the target open. Elsewhere a rename over an open file
// succeeds, so these only ever retry there in practice.
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800];

export async function RenameWithRetry(From: string, To: string): Promise<void> {
  for (let Attempt = 0; ; Attempt++) {
    try {
      await fs.promises.rename(From, To);
      return;
    } catch (err) {
      const Code = (err as NodeJS.ErrnoException | null)?.code;
      const Delay = RENAME_RETRY_DELAYS_MS[Attempt];
      if (Delay === undefined || !Code || !TRANSIENT_RENAME_CODES.has(Code)) throw err;
      Logger.warn(`Show file is busy (${Code}); retrying the save in ${Delay} ms`);
      await new Promise((resolve) => setTimeout(resolve, Delay));
    }
  }
}

// Flush a file's contents to the disk. VACUUM INTO does not sync what it writes,
// and a rename can reach the disk before the data it points at: a power cut
// just after a save could otherwise leave the show file empty or torn, with the
// previous version already replaced.
export async function SyncFile(FilePath: string): Promise<void> {
  const Handle = await fs.promises.open(FilePath, 'r+');
  try {
    await Handle.sync();
  } finally {
    await Handle.close();
  }
}

// Flush a folder's entries (the rename itself). Not possible on Windows, where
// opening a folder fails; NTFS journals the rename instead.
export async function SyncDirectory(Dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  try {
    const Handle = await fs.promises.open(Dir, 'r');
    try {
      await Handle.sync();
    } finally {
      await Handle.close();
    }
  } catch {
    /* intentional: best-effort; the file itself is already on disk */
  }
}

// Copying a file keeps its read-only mark (the Read-only tick on Windows, the
// mode elsewhere), and SQLite opens such a file for reading only without a word.
// The working database has to stay writable whatever the show file is.
export function MakeWritable(FilePath: string): void {
  try {
    const { mode } = fs.statSync(FilePath);
    if (!(mode & 0o200)) fs.chmodSync(FilePath, mode | 0o200);
  } catch {
    /* intentional: no such file yet, or not ours to change; opening it reports what is wrong */
  }
}

// The working database while another file is put in its place: moved aside, and
// moved back if the new one cannot be opened. The main file goes last and comes
// back first, so while it is aside, whatever is at WorkingPath is the new one's.
const SIDECARS = ['-journal', '-wal', '-shm'];
const AsideOf = (WorkingPath: string) => `${WorkingPath}.previous`;

export async function SetAside(WorkingPath: string): Promise<void> {
  const Aside = AsideOf(WorkingPath);
  DropAside(WorkingPath);
  for (const Suffix of [...SIDECARS, '']) {
    if (!fs.existsSync(`${WorkingPath}${Suffix}`)) continue;
    // Retried: on Windows a virus scanner can hold either file for a moment.
    await RenameWithRetry(`${WorkingPath}${Suffix}`, `${Aside}${Suffix}`);
  }
}

export async function BringBack(WorkingPath: string): Promise<void> {
  const Aside = AsideOf(WorkingPath);
  if (fs.existsSync(Aside)) {
    for (const Suffix of SIDECARS) fs.rmSync(`${WorkingPath}${Suffix}`, { force: true });
    await RenameWithRetry(Aside, WorkingPath);
  }
  for (const Suffix of SIDECARS) {
    if (!fs.existsSync(`${Aside}${Suffix}`)) continue;
    await RenameWithRetry(`${Aside}${Suffix}`, `${WorkingPath}${Suffix}`);
  }
}

export function DropAside(WorkingPath: string): void {
  try {
    for (const Suffix of ['', ...SIDECARS]) {
      fs.rmSync(`${AsideOf(WorkingPath)}${Suffix}`, { force: true });
    }
  } catch {
    /* intentional: replaced by the next open */
  }
}

// At start: a swap that was cut off (a power cut) with the working database still
// aside is undone.
export function RecoverAside(WorkingPath: string): void {
  const Aside = AsideOf(WorkingPath);
  if (fs.existsSync(WorkingPath) || !fs.existsSync(Aside)) return;
  try {
    for (const Suffix of ['', ...SIDECARS]) {
      if (fs.existsSync(`${Aside}${Suffix}`)) {
        fs.renameSync(`${Aside}${Suffix}`, `${WorkingPath}${Suffix}`);
      }
    }
  } catch (err) {
    Logger.databaseError('Failed to bring back the working database:', err);
  }
}

// Validate that SourcePath is a ShowTrak SQLite database before we trust it.
// Opens read-only so a malformed or unrelated file can never corrupt the live
// working database. Accepts the file if the header application_id matches or, as
// a fallback, all of the core tables are present.
export function ValidateDatabaseFile(SourcePath: string): Promise<DBResult<boolean>> {
  return new Promise((resolve) => {
    const Probe = new SqliteDatabase(SourcePath, OPEN_READONLY, (err: Error | null) => {
      if (err) {
        return resolve([new Error('Selected file is not a valid ShowTrak file'), null]);
      }
      Probe.get(
        'PRAGMA application_id',
        (idErr: Error | null, idRow: { application_id?: number } | undefined) => {
          const ApplicationId =
            idRow && typeof idRow.application_id === 'number' ? idRow.application_id : null;
          if (!idErr && ApplicationId === SHOWTRAK_APPLICATION_ID) {
            Probe.close(() => {});
            return resolve([null, true]);
          }
          Probe.all(
            "SELECT name FROM sqlite_master WHERE type = 'table'",
            (qErr: Error | null, rows: Array<{ name?: string }> | undefined) => {
              Probe.close(() => {});
              if (qErr) {
                return resolve([new Error('Selected file is not a valid ShowTrak file'), null]);
              }
              const Names = new Set((rows || []).map((r) => r && r.name));
              const Required = ['Groups', 'Clients', 'Settings', 'MonitoringTargets'];
              const Missing = Required.filter((name) => !Names.has(name));
              if (Missing.length) {
                return resolve([
                  new Error(
                    `Selected file is not a valid ShowTrak file (missing: ${Missing.join(', ')})`
                  ),
                  null,
                ]);
              }
              resolve([null, true]);
            }
          );
        }
      );
    });
  });
}

// Copy a show file in full beside the working database and check it there, before
// that is touched: a copy that fails part way (disk full, a share that drops) or a
// damaged file must leave the open show as it is. What Use does not take away is removed again.
export async function WithIncomingCopy(
  SourcePath: string,
  WorkingPath: string,
  Use: (Incoming: string) => Promise<DBResult<string>>
): Promise<DBResult<string>> {
  const Incoming = `${WorkingPath}.incoming`;
  try {
    fs.rmSync(Incoming, { force: true });
    fs.copyFileSync(SourcePath, Incoming);
    MakeWritable(Incoming);
    const [DamageErr] = await CheckDatabaseIntact(Incoming);
    if (DamageErr) return [DamageErr, null];
    return await Use(Incoming);
  } catch (err) {
    Logger.databaseError('Failed to copy the show file:', err);
    return [err, null];
  } finally {
    try {
      for (const Suffix of ['', '-wal', '-shm']) fs.rmSync(`${Incoming}${Suffix}`, { force: true });
    } catch {
      /* intentional: replaced by the next open */
    }
  }
}

// Rows that broke a NOT NULL or CHECK rule are reported by quick_check too. An
// old show may hold some and still opens; only a damaged file is refused.
const CONSTRAINT_REPORT =
  /^(NULL value in|CHECK constraint failed in|(NUMERIC|TEXT|NON-\w+) value in)/;

// Read every page of a show file, which the header check above does not: a copy
// that was cut off keeps a good header.
export function CheckDatabaseIntact(SourcePath: string): Promise<DBResult<boolean>> {
  const Damaged = () => new Error('This show file is damaged and cannot be opened');
  return new Promise((resolve) => {
    const Probe = new SqliteDatabase(SourcePath, OPEN_READONLY, (err: Error | null) => {
      if (err) return resolve([Damaged(), null]);
      Probe.all(
        'PRAGMA quick_check',
        (qErr: Error | null, rows: Array<{ quick_check?: unknown }> | undefined) => {
          const Problems = (rows || [])
            .map((Row) => String(Row.quick_check))
            .filter((Text) => Text !== 'ok' && !CONSTRAINT_REPORT.test(Text));
          if (qErr || Problems.length) Logger.error('Show file is damaged:', qErr || Problems[0]);
          // Closed before the answer: Windows cannot rename a file that is open.
          Probe.close(() => resolve(qErr || Problems.length ? [Damaged(), null] : [null, true]));
        }
      );
    });
  });
}

// Read the ShowFileInfo of a .ShowTrak file on disk without opening it as the
// working database: validated first, then probed read-only, so the file is
// never modified. A valid file with no ShowFileInfo table predates version
// stamping and reports both versions as null.
export async function ReadShowFileInfo(SourcePath: string): Promise<DBResult<ShowFileInfo>> {
  const [ValidationErr] = await ValidateDatabaseFile(SourcePath);
  if (ValidationErr) return [ValidationErr, null];
  return new Promise((resolve) => {
    const Probe = new SqliteDatabase(SourcePath, OPEN_READONLY, (err: Error | null) => {
      if (err) return resolve([new Error('Selected file is not a valid ShowTrak file'), null]);
      Probe.all(
        'SELECT Key, Value FROM ShowFileInfo',
        (qErr: Error | null, rows: Array<{ Key?: unknown; Value?: unknown }> | undefined) => {
          Probe.close(() => {});
          const Info: ShowFileInfo = { CreatedWithVersion: null, SavedWithVersion: null };
          // No such table: a file from before version stamping.
          if (qErr) return resolve([null, Info]);
          for (const Row of rows || []) {
            const Value = typeof Row.Value === 'string' && Row.Value ? Row.Value : null;
            if (Row.Key === 'CreatedWithVersion') Info.CreatedWithVersion = Value;
            if (Row.Key === 'SavedWithVersion') Info.SavedWithVersion = Value;
          }
          resolve([null, Info]);
        }
      );
    });
  });
}
