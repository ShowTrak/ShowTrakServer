// Install-level settings store
// - Backs settings declared with Scope: 'INSTALL' (see DefaultSettings).
// - Lives in a JSON file under the app data Storage folder, NOT in the show
//   database, so the value belongs to this machine and survives opening,
//   importing or swapping show files.
// - Mirrors the Settings repository's GetByKey/GetAll/Upsert shape so the
//   SettingsManager can use either store interchangeably.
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
    Logger.error(
      `The settings of this installation cannot be read, so they are at their defaults: ${FilePath}`,
      Err
    )
  );

  // A corrupt file reads as empty: the next write replaces it. Throws while the
  // file is there but cannot be read, because then the next write must not.
  function ReadStored(): Record<string, unknown> {
    const Text = ReadFile();
    if (Text === null) return {};
    try {
      const Parsed: unknown = JSON.parse(Text);
      return IsObject(Parsed) && !IsArray(Parsed) ? Parsed : {};
    } catch {
      return {};
    }
  }

  // To look at, even one that cannot be read is empty (every install setting
  // falls back to its default) rather than a failure, which would stop the whole
  // SettingsManager from initialising.
  function ReadAll(): Record<string, unknown> {
    try {
      return ReadStored();
    } catch {
      return {};
    }
  }

  // Change what is in the file. Written to a temp file then renamed, so a crash
  // mid-write never leaves a truncated file that would silently reset every
  // install setting.
  function Change(
    Next: (Stored: Record<string, unknown>) => Record<string, unknown>
  ): DBResult<unknown> {
    try {
      ReplaceFileSync(GetFilePath(), JSON.stringify(Next(ReadStored()), null, 2));
      return [null, true];
    } catch (Err) {
      return [Err, null];
    }
  }

  return {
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
