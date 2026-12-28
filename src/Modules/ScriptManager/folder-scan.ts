// Reading the scripts directory: listing the script folders, walking each
// folder's files and checksumming them (with a cache of earlier checksums), and
// loading one folder's Script.json into a catalog entry.
import path from 'path';
import fs from 'fs';

import { CreateLogger } from '../Logger';
import { ChecksumFile } from '@showtrak/protocol/runtime';
import { Manager as BroadcastManager } from '../Broadcast';

import { PLATFORM_KEYS, NormalizeScriptConfig } from './schema';
import { InvalidScript, Script } from './catalog-entries';
import { MAX_SCRIPT_FILE_BYTES, RefuseLargeFiles } from './client-catalog';
import type { ScriptCatalogEntry, ScriptFileEntry, ScriptPlatformMap } from '@showtrak/protocol';

const Logger = CreateLogger('ScriptManager');

// Simple bounded-concurrency runner
async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T, i: number) => Promise<void>
) {
  if (!items || items.length === 0) return;
  const size = Math.max(1, Math.min(limit || 8, items.length));
  let index = 0;
  const runners = new Array(size).fill(0).map(async () => {
    while (true) {
      const i = index++;
      if (i >= items.length) break;
      // i < items.length (checked above) → in-bounds.
      await worker(items[i]!, i);
    }
  });
  await Promise.all(runners);
}

// A file found by the folder walk, with the stat fields the checksum cache keys on.
interface WalkedFile {
  Entry: ScriptFileEntry;
  FullPath: string;
  Size: number;
  MtimeMs: number;
  CtimeMs: number;
}

// Enumerate a folder recursively, producing relative paths in the same order
// as before (directory entry, then its contents). Asynchronous, so a large
// scripts folder no longer blocks the main process at boot or on every reload.
async function RecursiveFileList(
  dir: string,
  baseDir: string = dir,
  Files: WalkedFile[] = []
): Promise<ScriptFileEntry[]> {
  const results: ScriptFileEntry[] = [];
  const list = await fs.promises.readdir(dir).catch((err: Error) => {
    Logger.warn(`Left out of the script catalog: ${err.message}`);
    return [] as string[];
  });
  // Stat siblings together, then walk them in listing order.
  // One that cannot be read (a dangling link, a temporary file already gone
  // again) is left out; it must not cost the show its whole catalog.
  const stats = await Promise.all(
    list.map((file) =>
      fs.promises.stat(path.join(dir, file)).catch((err: Error) => {
        Logger.warn(`Left out of the script catalog: ${err.message}`);
        return null;
      })
    )
  );
  for (let i = 0; i < list.length; i++) {
    const filePath = path.join(dir, list[i]!);
    const stat = stats[i];
    // Finder writes a .DS_Store in every folder it shows; it is no part of a script.
    if (!stat || list[i] === '.DS_Store') continue;
    if (stat.isDirectory()) {
      results.push({ Path: path.relative(baseDir, filePath), Type: 'directory' });
      results.push(...(await RecursiveFileList(filePath, baseDir, Files)));
    } else {
      const Entry: ScriptFileEntry = {
        Path: path.relative(baseDir, filePath),
        Type: 'file',
        Checksum: null,
      };
      results.push(Entry);
      Files.push({
        Entry,
        FullPath: filePath,
        Size: stat.size,
        MtimeMs: stat.mtimeMs,
        CtimeMs: stat.ctimeMs,
      });
    }
  }
  return results;
}

// Checksums from earlier scans, keyed by absolute path and valid while the
// file's size, modification and change times are unchanged. Every scan used to
// re-hash every file in every script folder, and the folder watcher triggers a
// full rescan on any change, so editing one Script.json re-read every payload.
interface CachedChecksum {
  Size: number;
  MtimeMs: number;
  CtimeMs: number;
  Checksum: string;
}
const ChecksumCache = new Map<string, CachedChecksum>();

async function ChecksumWalkedFile(File: WalkedFile): Promise<string | null> {
  const Cached = ChecksumCache.get(File.FullPath);
  if (
    Cached &&
    Cached.Size === File.Size &&
    Cached.MtimeMs === File.MtimeMs &&
    Cached.CtimeMs === File.CtimeMs
  ) {
    return Cached.Checksum;
  }
  const Checksum = await ChecksumFile(File.FullPath, (m) => Logger.error(m));
  if (Checksum) {
    ChecksumCache.set(File.FullPath, {
      Size: File.Size,
      MtimeMs: File.MtimeMs,
      CtimeMs: File.CtimeMs,
      Checksum,
    });
  } else {
    ChecksumCache.delete(File.FullPath);
  }
  return Checksum || null;
}

// Determine which platforms reference an existing file inside the script folder.
function ResolveCompatiblePlatforms(
  ScriptFolderPath: string,
  Platforms: ScriptPlatformMap
): string[] {
  const Compatible: string[] = [];
  for (const key of PLATFORM_KEYS) {
    const rel = Platforms[key];
    if (!rel) continue;
    const target = path.join(ScriptFolderPath, rel);
    try {
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        Compatible.push(key);
      }
    } catch {
      // Ignore unreadable paths; the platform is simply not compatible.
    }
  }
  return Compatible;
}

// Load (and normalize) a single script folder. Returns a Script/InvalidScript.
export async function LoadScriptFolder(ScriptsDirectory: string, ScriptFolder: string) {
  const ScriptFolderPath = path.join(ScriptsDirectory, ScriptFolder);
  const scriptJsonPath = path.join(ScriptFolderPath, 'Script.json');

  let RawText: string;
  try {
    RawText = await fs.promises.readFile(scriptJsonPath, 'utf-8');
  } catch (err) {
    Logger.error(`Failed to read Script.json for ${ScriptFolder}:`, err);
    BroadcastManager.emit(
      'Notify',
      `Script.json for ${ScriptFolder} could not be read`,
      'error',
      15000
    );
    return new InvalidScript(
      ScriptFolder,
      `Failed to read Script.json: ${(err as Error).message}`,
      ''
    );
  }

  let Parsed: unknown;
  try {
    Parsed = JSON.parse(RawText);
  } catch (err) {
    Logger.error(`Failed to parse Script.json for ${ScriptFolder}:`, err);
    BroadcastManager.emit(
      'Notify',
      `Invalid JSON in Script.json for ${ScriptFolder}`,
      'error',
      15000
    );
    return new InvalidScript(ScriptFolder, `Invalid JSON: ${(err as Error).message}`, RawText);
  }

  const { config, changed, errors } = NormalizeScriptConfig(Parsed, ScriptFolder);

  // Persist auto-repairs so the on-disk file always matches the schema.
  if (changed) {
    try {
      await fs.promises.writeFile(scriptJsonPath, JSON.stringify(config, null, 2) + '\n', 'utf-8');
      Logger.log(`Normalized Script.json for ${ScriptFolder}`);
    } catch (err) {
      Logger.error(`Failed to write normalized Script.json for ${ScriptFolder}:`, err);
    }
  }

  const filesNeedingChecksum: WalkedFile[] = [];
  const AllFilesInFolder = await RecursiveFileList(
    ScriptFolderPath,
    ScriptFolderPath,
    filesNeedingChecksum
  );
  // One over the limit is never sent, so it needs no checksum either.
  const Large = filesNeedingChecksum.filter((File) => File.Size > MAX_SCRIPT_FILE_BYTES);
  const Sendable = filesNeedingChecksum.filter((File) => File.Size <= MAX_SCRIPT_FILE_BYTES);
  // Compute checksums with bounded concurrency to avoid blocking startup
  await runWithConcurrency(Sendable, 8, async (File) => {
    File.Entry.Checksum = await ChecksumWalkedFile(File);
  });

  const CompatiblePlatforms = ResolveCompatiblePlatforms(ScriptFolderPath, config.Platforms);
  const Loaded = new Script(ScriptFolder, config, AllFilesInFolder, CompatiblePlatforms, errors);
  if (Large.length > 0) {
    RefuseLargeFiles(
      Loaded,
      Large.map((File) => ({ Path: File.Entry.Path, Size: File.Size }))
    );
  }
  return Loaded;
}

export async function ListScriptFolders(ScriptsDirectory: string): Promise<string[]> {
  const IsValidScriptFolderName = (FolderName: string) => /^[A-Za-z0-9_-]+$/.test(FolderName);

  const Names = (await fs.promises.readdir(ScriptsDirectory)).filter(IsValidScriptFolderName);
  const IsFolder = await Promise.all(
    Names.map((file) =>
      fs.promises.stat(path.join(ScriptsDirectory, file)).then(
        (stat) => stat.isDirectory(),
        () => false
      )
    )
  );
  return Names.filter((_file, i) => IsFolder[i]);
}

export function FileExists(FilePath: string): Promise<boolean> {
  return fs.promises.access(FilePath).then(
    () => true,
    () => false
  );
}

// Forget checksums of files that are no longer in any script folder.
export function PruneChecksumCache(ScriptsDirectory: string, Scripts: ScriptCatalogEntry[]): void {
  const Present = new Set<string>();
  for (const Script of Scripts) {
    for (const File of Script.Files || []) {
      if (File.Type === 'file') Present.add(path.join(ScriptsDirectory, Script.ID, File.Path));
    }
  }
  for (const Key of ChecksumCache.keys()) {
    if (!Present.has(Key)) ChecksumCache.delete(Key);
  }
}
