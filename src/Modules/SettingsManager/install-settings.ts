// Install-level settings store
// - Backs settings declared with Scope: 'INSTALL' (see DefaultSettings).
// - Lives in a JSON file under the app data Storage folder, NOT in the show
//   database, so the value belongs to this machine and survives opening,
//   importing or swapping show files.
// - Mirrors the Settings repository's GetByKey/GetAll/Upsert shape so the
//   SettingsManager can use either store interchangeably.
import fs from 'fs';
import path from 'path';
import { Manager as AppDataManager } from '../AppData';
import { CreateLogger } from '../Logger';
import { CreateStoredFileReader } from '../Shared/stored-file';
import { ReplaceFileSync } from '@showtrak/protocol/runtime';
import { IsArray, IsObject } from '@showtrak/protocol/common';
import type { DBResult } from '../DB';
import type { SettingRow } from '../DB/rows';

const Logger = CreateLogger('SettingsManager');

function DefaultFilePath(): string {
  return path.join(AppDataManager.GetStorageDirectory(), 'install-settings.json');
}

export function CreateInstallSettingsStore(GetFilePath: () => string = DefaultFilePath) {
  const ReadFile = CreateStoredFileReader(GetFilePath, (FilePath, Err) =>
    Logger.error(`The settings of this installation cannot be read: ${FilePath}`, Err)
  );

  // The same settings in a second file, for when the first is damaged or cannot
  // be read. Without it Required encryption silently became Preferred.
  const CopyPath = () => `${GetFilePath()}.last-good`;
  let CopyIsCurrent = false;
  // What the operator is to be told about it, once.
  let Notice: string | null = null;

  function Parse(Text: string): Record<string, unknown> | null {
    try {
      const Parsed: unknown = JSON.parse(Text);
      return IsObject(Parsed) && !IsArray(Parsed) ? Parsed : null;
    } catch {
      return null;
    }
  }

  function ReadCopy(): Record<string, unknown> | null {
    try {
      return Parse(fs.readFileSync(CopyPath(), 'utf8'));
    } catch {
      return null;
    }
  }

  function KeepCopy(Text: string): void {
    try {
      ReplaceFileSync(CopyPath(), Text);
      CopyIsCurrent = true;
    } catch (Err) {
      Logger.warn('The second copy of the settings of this installation was not written:', Err);
    }
  }

  // A damaged file is kept aside and the copy takes its place. Without a copy the
  // settings are empty. Throws while the file is there but cannot be read,
  // because then the next write must not replace it.
  function ReadStored(): Record<string, unknown> {
    const Text = ReadFile();
    if (Text === null) return {};
    const Stored = Parse(Text);
    if (Stored) {
      if (!CopyIsCurrent) KeepCopy(Text);
      return Stored;
    }
    const Copy = ReadCopy();
    const Kept = `${GetFilePath()}.damaged-${Date.now()}`;
    Notice = Copy
      ? 'The file with the settings of this installation was damaged. The last good copy of it is used instead. Check your settings in Preferences.'
      : 'The file with the settings of this installation was damaged, and there is no copy of it. Settings such as Client Encryption are back at their defaults. Check them in Preferences.';
    Logger.error(`${Notice} The damaged file is kept as ${Kept}`);
    try {
      fs.renameSync(GetFilePath(), Kept);
      if (Copy) ReplaceFileSync(GetFilePath(), JSON.stringify(Copy, null, 2));
    } catch (Err) {
      Logger.error('Failed to put the damaged settings file aside:', Err);
    }
    return Copy || {};
  }

  // To look at, one that cannot be read is its copy, or else empty (every install
  // setting falls back to its default), rather than a failure, which would stop
  // the whole SettingsManager from initialising.
  function ReadAll(): Record<string, unknown> {
    try {
      return ReadStored();
    } catch {
      const Copy = ReadCopy();
      Notice = Copy
        ? 'The file with the settings of this installation cannot be read just now. The last good copy of it is used instead, and settings of this installation cannot be changed until the file can be read.'
        : 'The file with the settings of this installation cannot be read just now, and there is no copy of it. Settings such as Client Encryption are at their defaults until ShowTrak Server is started again.';
      Logger.error(Notice);
      return Copy || {};
    }
  }

  // Change what is in the file. Written to a temp file then renamed, so a crash
  // mid-write never leaves a truncated file that would silently reset every
  // install setting.
  function Change(
    Next: (Stored: Record<string, unknown>) => Record<string, unknown>
  ): DBResult<unknown> {
    try {
      const Text = JSON.stringify(Next(ReadStored()), null, 2);
      ReplaceFileSync(GetFilePath(), Text);
      KeepCopy(Text);
      return [null, true];
    } catch (Err) {
      return [Err, null];
    }
  }

  return {
    // What went wrong reading the file, to put to the operator; once.
    TakeNotice(): string | null {
      const Taken = Notice;
      Notice = null;
      return Taken;
    },

    async GetByKey(Key: string): Promise<DBResult<SettingRow>> {
      const All = ReadAll();
      if (!Object.prototype.hasOwnProperty.call(All, Key)) return [null, null];
      return [null, { Key, Value: All[Key] }];
    },

    // Every stored value from a single read of the file.
    async GetAll(): Promise<DBResult<SettingRow[]>> {
      return [null, Object.entries(ReadAll()).map(([Key, Value]) => ({ Key, Value }))];
    },

    async Upsert(Key: string, Value: unknown): Promise<DBResult<unknown>> {
      return Change((Stored) => ({ ...Stored, [Key]: Value }));
    },

    // Several values in one write, each only if nothing is stored for it (the
    // first-run adoption of settings that used to live in the show file).
    async AddMissing(Values: Record<string, unknown>): Promise<DBResult<unknown>> {
      return Change((Stored) => ({ ...Values, ...Stored }));
    },
  };
}
