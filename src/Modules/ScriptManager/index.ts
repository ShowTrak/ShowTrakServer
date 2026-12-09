// ScriptManager
// - Discovers scripts from the scripts directory (one folder per script)
// - Loads Script.json metadata, normalizes it (auto-repairing invalid/missing
//   keys) and calculates checksums for all files
// - Exposes a readonly in-memory catalog plus edit helpers for the Script
//   Manager UI
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';

import { CreateLogger } from '../Logger';
import { Manager as AppDataManager } from '../AppData';
import { ChecksumFile } from '@showtrak/protocol/runtime';
import { Manager as BroadcastManager } from '../Broadcast';
import { Ok, Fail } from '../Utils';
import { IsArray } from '@showtrak/protocol/common';
import { SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS } from '../Config/constants';
import { RecordEdit, RecordUpdate } from '../AuditLog/edits';
import { Entity, Line } from '../AuditLog/message';
import { AuditBefore, AuditStep, ColourName, DiffSettings, Seconds } from '../Shared/audit-names';

import {
  PLATFORM_KEYS,
  SCRIPT_COLOURS,
  DEFAULT_CONSOLE_FILTER_MODE,
  IsConfirmationLevel,
  NormalizeScriptConfig,
  ResolveConfirmationLevel,
} from './schema';
import type {
  Result,
  ScriptCatalogEntry,
  ScriptCatalogInvalidScript,
  ScriptCatalogScript,
  ScriptConfig,
  ScriptConfirmationLevel,
  ScriptConsoleFilter,
  ScriptConsoleFilterMode,
  ScriptEditable,
  ScriptFileEntry,
  ScriptPlatformMap,
} from '@showtrak/protocol';

const Logger = CreateLogger('ScriptManager');

// The catalog (Script and InvalidScript below, union ScriptCatalogEntry), each
// folder's file listing (ScriptFileEntry), its per-platform launch and argument
// maps (ScriptPlatformMap: { Windows, macOS, Linux }) and the editable
// projection the Script Manager UI reads (ScriptEditable) are the protocol's.

// Structured field edits accepted by SaveFields (from the renderer). Every
// field is validated/normalized at runtime, so inputs are permissive.
interface ScriptEditableInput {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  colour?: unknown;
  icon?: unknown;
  confirmation?: unknown;
  /** Legacy boolean form of `confirmation`, honoured when that is absent. */
  confirm?: unknown;
  timeoutMs?: unknown;
  enabled?: unknown;
  /** Run as administrator on the client. Left out: the script keeps what it has. */
  elevated?: unknown;
  platforms?: unknown;
  arguments?: unknown;
  consoleFilter?: unknown;
}

// A single file inside a sample template (base64-encoded content).
interface TemplateFile {
  path?: unknown;
  content?: unknown;
}

interface ScriptTemplate {
  files: TemplateFile[];
  [key: string]: unknown;
}

// SaveFields succeeds with the final (possibly renamed) ID plus any non-fatal
// normalization warnings.
interface ScriptSaveResult {
  id: string;
  warnings: string[];
}

// CreateFromTemplate keeps a discriminated-object return (not Result<T>)
// because the renderer's auto-retry loop needs to distinguish an ID *conflict*
// from a genuine failure, information a `[string, null]` failure tuple cannot
// carry. See CreateScriptFromTemplateWithGeneratedID in the renderer.
interface ScriptTemplateResult {
  ok: boolean;
  id?: string;
  conflict?: boolean;
  errors?: string[];
}

interface ScriptManagerType {
  GetScripts(Force?: boolean): Promise<ScriptCatalogEntry[]>;
  ReloadScripts(): Promise<ScriptCatalogEntry[]>;
  GetDeploymentFingerprint(): Promise<string>;
  Get(ID: string): Promise<ScriptCatalogEntry | null>;
  GetEditable(ID: string): Promise<Result<ScriptEditable>>;
  SaveFields(ID: string, Fields: ScriptEditableInput): Promise<Result<ScriptSaveResult>>;
  SetOrder(OrderedIDs: unknown): Promise<Result<true>>;
  CreateBlank(): Promise<Result<{ id: string }>>;
  CreateFromTemplate(Sample: unknown, DesiredID: unknown): Promise<ScriptTemplateResult>;
  Delete(ID: string): Promise<Result<true>>;
}

// Catalog cache; populated on first GetScripts() call
let Scripts: ScriptCatalogEntry[] = [];
let ScriptDirectoryWatcher: fs.FSWatcher | null = null;
let ScriptDirectoryWatcherPath: string | null = null;
let ScriptDirectoryReloadTimer: ReturnType<typeof setTimeout> | null = null;
let DeploymentFingerprint = '';

// Instances go on the wire as they are (GetScripts, SetScriptList), so each
// class implements its protocol entry. Declaring a field here makes it an own
// property of every instance, which the catalog's readers test with `in`: only
// add one the protocol entry declares.
class Script implements ScriptCatalogScript {
  ID: string;
  Name: string;
  Description: string;
  Colour: number;
  Icon: string;
  Weight: number;
  Confirmation: boolean;
  ConfirmationLevel: ScriptConfirmationLevel;
  Timeout: number;
  Platforms: ScriptPlatformMap;
  Arguments: ScriptPlatformMap;
  ConsoleFilter: ScriptConsoleFilter;
  CompatiblePlatforms: string[];
  Files: ScriptFileEntry[];
  isEnabled: boolean;
  Elevated: boolean;
  isValid: true;
  ValidationErrors: string[];
  Config: ScriptConfig;

  constructor(
    ID: string,
    Config: ScriptConfig,
    AllFilesInFolder: ScriptFileEntry[],
    CompatiblePlatforms: string[],
    ValidationErrors: string[]
  ) {
    this.ID = ID;
    this.Name = Config.Name;
    this.Description = Config.Description || '';
    // Colour index (integer, 0–7); see SCRIPT_COLOURS in schema.js.
    this.Colour = typeof Config.Colour === 'number' ? Config.Colour : 6;
    // Bootstrap Icons name (without the "bi-" prefix); see schema.js.
    this.Icon = typeof Config.Icon === 'string' && Config.Icon ? Config.Icon : 'terminal';
    this.Weight = Config.Weight || 0;
    this.Confirmation = Config.Confirmation || false;
    this.ConfirmationLevel = ResolveConfirmationLevel(Config);
    this.Timeout =
      typeof Config.Timeout === 'number' && Number.isInteger(Config.Timeout) && Config.Timeout > 0
        ? Config.Timeout
        : SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS;

    // Cross-platform launch map ({ Windows, macOS, Linux }).
    this.Platforms = Config.Platforms || {};
    // Optional per-platform argument string ({ Windows, macOS, Linux }).
    this.Arguments = Config.Arguments || {};
    // Optional console filter ({ Mode, Pattern }) applied client-side to the
    // live console tail. Mode "none" (the default) surfaces every line.
    this.ConsoleFilter =
      Config.ConsoleFilter && typeof Config.ConsoleFilter === 'object'
        ? Config.ConsoleFilter
        : { Mode: DEFAULT_CONSOLE_FILTER_MODE, Pattern: '', Strip: false };
    // Platforms that have a non-empty path pointing at an existing file.
    this.CompatiblePlatforms = CompatiblePlatforms || [];

    this.Files = AllFilesInFolder;

    this.isEnabled = Config.Enabled || false;
    // Run as administrator on the client (see ScriptExecutionManager).
    this.Elevated = Config.Elevated === true;
    this.isValid = true;
    this.ValidationErrors = ValidationErrors || [];
    // Full normalized config, used by the Script Manager UI.
    this.Config = Config;
  }
}

// Represents a script whose Script.json failed to parse. It is surfaced to the
// Script Manager UI so the author can fix it, but is never runnable.
class InvalidScript implements ScriptCatalogInvalidScript {
  ID: string;
  Name: string;
  Description: string;
  Colour: number;
  Icon: string;
  Weight: number;
  Confirmation: boolean;
  ConfirmationLevel: ScriptConfirmationLevel;
  Platforms: ScriptPlatformMap;
  Arguments: ScriptPlatformMap;
  CompatiblePlatforms: string[];
  Files: ScriptFileEntry[];
  isEnabled: boolean;
  Elevated: boolean;
  isValid: false;
  ParseError: string;
  RawText: string;
  ValidationErrors: string[];
  Config: null;

  constructor(ID: string, ParseError: string, RawText: unknown) {
    this.ID = ID;
    this.Name = ID;
    this.Description = '';
    this.Colour = 6;
    this.Icon = 'terminal';
    this.Weight = 0;
    this.Confirmation = false;
    this.ConfirmationLevel = 'None';
    this.Platforms = {};
    this.Arguments = {};
    this.CompatiblePlatforms = [];
    this.Files = [];
    this.isEnabled = false;
    this.Elevated = false;
    this.isValid = false;
    this.ParseError = ParseError;
    this.RawText = typeof RawText === 'string' ? RawText : '';
    this.ValidationErrors = [];
    this.Config = null;
  }
}

// Methods are assigned incrementally below (some helpers reference Manager.X
// before all are defined), so the surface is declared up front and populated.
const Manager = {} as ScriptManagerType;

// Stable, comparable projections used only to compute the deployment
// fingerprint hash (field order is irrelevant; JSON.stringify uses insertion order).
interface FingerprintFileEntry {
  Path: string;
  Type: string;
  Checksum: string | null;
}

interface FingerprintScriptEntry {
  ID: string;
  Name: string;
  Description: string;
  Colour: number;
  Icon: string;
  Weight: number;
  Confirmation: boolean;
  Timeout: number;
  Enabled: boolean;
  Platforms: ScriptPlatformMap;
  Arguments: ScriptPlatformMap;
  // Mode is any string here, not just a known one: this is hash input, built
  // field by field below, and it must hash exactly as it always has.
  ConsoleFilter: { Mode: string; Pattern: string; Strip: boolean };
  isValid: boolean;
  ParseError: string;
  Files: FingerprintFileEntry[];
}

function NormalizeFileEntryForFingerprint(File: ScriptFileEntry): FingerprintFileEntry | null {
  if (!File || typeof File !== 'object') return null;
  return {
    Path: String(File.Path || ''),
    Type: String(File.Type || ''),
    Checksum: File.Checksum ? String(File.Checksum) : null,
  };
}

function BuildDeploymentFingerprint(ScriptList: ScriptCatalogEntry[]): string {
  const Normalized = (Array.isArray(ScriptList) ? ScriptList : [])
    .map((Script): FingerprintScriptEntry | null => {
      if (!Script || typeof Script !== 'object') return null;
      const Files = (Array.isArray(Script.Files) ? Script.Files : [])
        .map((File) => NormalizeFileEntryForFingerprint(File))
        .filter((Entry): Entry is FingerprintFileEntry => Entry !== null)
        .sort((A, B) => {
          if (A.Path === B.Path) return A.Type.localeCompare(B.Type);
          return A.Path.localeCompare(B.Path);
        });

      return {
        ID: String(Script.ID || ''),
        Name: String(Script.Name || ''),
        Description: String(Script.Description || ''),
        Colour: typeof Script.Colour === 'number' ? Script.Colour : 6,
        Icon: typeof Script.Icon === 'string' && Script.Icon ? Script.Icon : 'terminal',
        Weight: typeof Script.Weight === 'number' ? Script.Weight : 0,
        Confirmation: !!Script.Confirmation,
        Timeout:
          'Timeout' in Script && typeof Script.Timeout === 'number'
            ? Script.Timeout
            : SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS,
        Enabled: !!Script.isEnabled,
        Platforms: Script.Platforms || {},
        Arguments: Script.Arguments || {},
        ConsoleFilter:
          'ConsoleFilter' in Script &&
          Script.ConsoleFilter &&
          typeof Script.ConsoleFilter === 'object'
            ? {
                Mode: String(Script.ConsoleFilter.Mode || DEFAULT_CONSOLE_FILTER_MODE),
                Pattern: String(Script.ConsoleFilter.Pattern || ''),
                Strip: Script.ConsoleFilter.Strip === true,
              }
            : { Mode: DEFAULT_CONSOLE_FILTER_MODE, Pattern: '', Strip: false },
        isValid: Script.isValid !== false,
        ParseError: 'ParseError' in Script && Script.ParseError ? String(Script.ParseError) : '',
        Files,
      };
    })
    .filter((Entry): Entry is FingerprintScriptEntry => Entry !== null)
    .sort((A, B) => A.ID.localeCompare(B.ID));

  return crypto.createHash('sha256').update(JSON.stringify(Normalized)).digest('hex');
}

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

function ScheduleScriptDirectoryReload() {
  if (ScriptDirectoryReloadTimer) clearTimeout(ScriptDirectoryReloadTimer);
  ScriptDirectoryReloadTimer = setTimeout(async () => {
    ScriptDirectoryReloadTimer = null;
    try {
      await Manager.ReloadScripts();
    } catch (Err) {
      Logger.error('Failed to reload scripts after filesystem change:', Err);
    }
  }, 350);
  // Debounce timer for a background reload: it must never, on its own, keep the
  // process alive (the app's main process always is).
  if (typeof ScriptDirectoryReloadTimer.unref === 'function') ScriptDirectoryReloadTimer.unref();
}

function EnsureScriptDirectoryWatcher(ScriptsDirectory: string) {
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
        ScheduleScriptDirectoryReload();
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
  const list = await fs.promises.readdir(dir);
  // Stat siblings together, then walk them in listing order.
  const stats = await Promise.all(list.map((file) => fs.promises.stat(path.join(dir, file))));
  for (let i = 0; i < list.length; i++) {
    const filePath = path.join(dir, list[i]!);
    const stat = stats[i]!;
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
async function LoadScriptFolder(ScriptsDirectory: string, ScriptFolder: string) {
  const ScriptFolderPath = path.join(ScriptsDirectory, ScriptFolder);
  const scriptJsonPath = path.join(ScriptFolderPath, 'Script.json');

  let RawText: string;
  try {
    RawText = await fs.promises.readFile(scriptJsonPath, 'utf-8');
  } catch (err) {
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
  // Compute checksums with bounded concurrency to avoid blocking startup
  await runWithConcurrency(filesNeedingChecksum, 8, async (File) => {
    File.Entry.Checksum = await ChecksumWalkedFile(File);
  });

  const CompatiblePlatforms = ResolveCompatiblePlatforms(ScriptFolderPath, config.Platforms);
  return new Script(ScriptFolder, config, AllFilesInFolder, CompatiblePlatforms, errors);
}

async function ListScriptFolders(ScriptsDirectory: string): Promise<string[]> {
  const IsValidScriptFolderName = (FolderName: string) => /^[A-Za-z0-9_-]+$/.test(FolderName);

  const Names = (await fs.promises.readdir(ScriptsDirectory)).filter(IsValidScriptFolderName);
  const IsFolder = await Promise.all(
    Names.map((file) =>
      fs.promises.stat(path.join(ScriptsDirectory, file)).then((stat) => stat.isDirectory())
    )
  );
  return Names.filter((_file, i) => IsFolder[i]);
}

function FileExists(FilePath: string): Promise<boolean> {
  return fs.promises.access(FilePath).then(
    () => true,
    () => false
  );
}

// A scan in progress, which a non-forced request joins rather than starting
// a second walk of the same folders (boot, a client asking for the catalog and
// the folder watcher can all arrive together).
let ScanInFlight: Promise<ScriptCatalogEntry[]> | null = null;

async function ScanScripts(): Promise<ScriptCatalogEntry[]> {
  const TempScripts: ScriptCatalogEntry[] = [];
  const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
  EnsureScriptDirectoryWatcher(ScriptsDirectory);

  Logger.log(`Loading scripts from ${ScriptsDirectory}`);
  if (!(await FileExists(ScriptsDirectory))) {
    Scripts = [];
    return Scripts;
  }

  const ScriptFolders = await ListScriptFolders(ScriptsDirectory);

  for (const ScriptFolder of ScriptFolders) {
    Logger.log(`Loading script from folder: ${ScriptFolder}`);
    const scriptJsonPath = path.join(ScriptsDirectory, ScriptFolder, 'Script.json');
    if (!(await FileExists(scriptJsonPath))) {
      Logger.error(`Script.json not found in ${ScriptFolder}, skipping...`);
      BroadcastManager.emit('Notify', `Script.json not found in ${ScriptFolder}`, 'error', 15000);
      continue;
    }
    TempScripts.push(await LoadScriptFolder(ScriptsDirectory, ScriptFolder));
  }
  // Forget checksums of files that are no longer in any script folder.
  const Present = new Set<string>();
  for (const Script of TempScripts) {
    for (const File of Script.Files || []) {
      if (File.Type === 'file') Present.add(path.join(ScriptsDirectory, Script.ID, File.Path));
    }
  }
  for (const Key of ChecksumCache.keys()) {
    if (!Present.has(Key)) ChecksumCache.delete(Key);
  }
  Scripts = TempScripts;
  DeploymentFingerprint = BuildDeploymentFingerprint(Scripts);
  return Scripts;
}

Manager.GetScripts = async (Force = false) => {
  if (!Force && Scripts.length > 0) return Scripts; // Return cached catalog
  if (!Force && ScanInFlight) return ScanInFlight;
  const Scan = ScanScripts();
  ScanInFlight = Scan;
  try {
    return await Scan;
  } finally {
    if (ScanInFlight === Scan) ScanInFlight = null;
  }
};

// Reload the catalog from disk and notify listeners (Web UI / connected clients).
Manager.ReloadScripts = async () => {
  await Manager.GetScripts(true);
  BroadcastManager.emit('ScriptsUpdated');
  return Scripts;
};

Manager.GetDeploymentFingerprint = async () => {
  if (Scripts.length === 0) await Manager.GetScripts();
  if (!DeploymentFingerprint) {
    DeploymentFingerprint = BuildDeploymentFingerprint(Scripts);
  }
  return DeploymentFingerprint;
};

// Resolve a script by folder ID; ensure catalog is loaded first
Manager.Get = async (ID: string) => {
  if (Scripts.length === 0) await Manager.GetScripts();
  const Script = Scripts.find((s) => s.ID === ID);
  if (!Script) return null;
  return Script;
};

// --- Audit log ---------------------------------------------------------------
// A save is reported field by field, as the Script Manager labels them.

const CONFIRMATION_NAMES: Record<string, string> = {
  None: 'No confirmation',
  Standard: 'Confirmation',
  Critical: 'Critical warning',
};

const SCRIPT_PLATFORMS = ['Windows', 'macOS', 'Linux'] as const;

function ScriptAuditView(Script: ScriptEditable): Record<string, string | number | boolean | null> {
  const Filter = Script.consoleFilter;
  const View: Record<string, string | number | boolean | null> = {
    ID: Script.id,
    Name: Script.name,
    Description: Script.description,
    Colour: ColourName(Script.colour),
    Icon: Script.icon,
    'Before Running': CONFIRMATION_NAMES[Script.confirmation] || Script.confirmation,
    Enabled: Script.enabled,
    'Run as Administrator': Script.elevated === true,
    Timeout: Seconds(Script.timeoutMs / 1000),
    'Console Filter':
      Filter && Filter.Mode && Filter.Mode !== 'none'
        ? `${Filter.Mode}: ${Filter.Pattern}${Filter.Strip ? ' (remove match)' : ''}`
        : null,
  };
  for (const Platform of SCRIPT_PLATFORMS) {
    View[`${Platform} file`] = (Script.platforms || {})[Platform] || null;
    View[`${Platform} arguments`] = (Script.arguments || {})[Platform] || null;
  }
  return View;
}

function ScriptAuditBase(ID: string, Name: string | null | undefined) {
  return { EntityType: 'script' as const, EntityID: ID, EntityName: Name || ID };
}

function ScriptOrder(): string {
  return Scripts.slice()
    .sort((A, B) => (A.Weight || 0) - (B.Weight || 0))
    .map((Script) => Script.ID)
    .join('\n');
}

// A folder ID must be a safe single path segment.
function IsSafeFolderID(ID: unknown): ID is string {
  return (
    typeof ID === 'string' &&
    ID.length > 0 &&
    !ID.includes('..') &&
    !ID.includes('/') &&
    !ID.includes('\\')
  );
}

// Validate a user-supplied new script ID.
function ValidateNewID(NewID: unknown): string | null {
  if (typeof NewID !== 'string' || !NewID.trim()) return 'ID is required';
  const Trimmed = NewID.trim();
  if (/\s/.test(Trimmed)) return 'ID cannot contain spaces';
  if (!/^[A-Za-z0-9_-]+$/.test(Trimmed)) {
    return 'ID can only contain letters, numbers, hyphens and underscores';
  }
  return null;
}

// Return the editable fields + the non-config files in a script folder.
// Standard `[Err, Data]` result order.
Manager.GetEditable = async (ID: string): Promise<Result<ScriptEditable>> => {
  if (!IsSafeFolderID(ID)) return Fail('Invalid script ID');
  const Script = await Manager.Get(ID);
  if (!Script) return Fail('Script not found');

  const Files = (Script.Files || [])
    .filter((f) => f.Type === 'file' && f.Path !== 'Script.json')
    .map((f) => f.Path);

  // InvalidScript has no Timeout; fall back to the default for its editor view.
  const Timeout =
    'Timeout' in Script && typeof Script.Timeout === 'number'
      ? Script.Timeout
      : SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS;

  return Ok({
    id: Script.ID,
    name: Script.Name || Script.ID,
    description: Script.Description || '',
    colour: typeof Script.Colour === 'number' ? Script.Colour : 6,
    icon: typeof Script.Icon === 'string' && Script.Icon ? Script.Icon : 'terminal',
    confirmation: Script.ConfirmationLevel,
    timeoutMs: Timeout,
    enabled: !!Script.isEnabled,
    elevated: Script.Elevated === true,
    platforms: Script.Platforms || {},
    arguments: Script.Arguments || {},
    consoleFilter:
      'ConsoleFilter' in Script && Script.ConsoleFilter && typeof Script.ConsoleFilter === 'object'
        ? {
            // Already one of the modes: NormalizeScriptConfig settled it.
            Mode: String(
              Script.ConsoleFilter.Mode || DEFAULT_CONSOLE_FILTER_MODE
            ) as ScriptConsoleFilterMode,
            Pattern: String(Script.ConsoleFilter.Pattern || ''),
            Strip: Script.ConsoleFilter.Strip === true,
          }
        : { Mode: DEFAULT_CONSOLE_FILTER_MODE, Pattern: '', Strip: false },
    files: Files,
    valid: !!Script.isValid,
  });
};

// Persist structured field edits and optionally rename the folder/ID. On
// success the data carries the final (possibly renamed) ID plus any non-fatal
// normalization warnings.
Manager.SaveFields = async (
  ID: string,
  Fields: ScriptEditableInput
): Promise<Result<ScriptSaveResult>> => {
  if (!IsSafeFolderID(ID)) return Fail('Invalid script ID');
  const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
  const ScriptFolderPath = path.join(ScriptsDirectory, ID);
  const scriptJsonPath = path.join(ScriptFolderPath, 'Script.json');

  if (!fs.existsSync(ScriptFolderPath)) {
    return Fail('Script not found');
  }
  if (!Fields || typeof Fields !== 'object') {
    return Fail('Invalid fields');
  }
  const Before = await AuditBefore(async () => {
    const [Err, Editable] = await Manager.GetEditable(ID);
    return Err || !Editable ? null : ScriptAuditView(Editable);
  });

  // Resolve the desired new ID (defaults to the current one).
  const DesiredID = typeof Fields.id === 'string' ? Fields.id.trim() : ID;
  if (DesiredID !== ID) {
    const IDError = ValidateNewID(DesiredID);
    if (IDError) return Fail(IDError);
    if (fs.existsSync(path.join(ScriptsDirectory, DesiredID))) {
      return Fail(`A script named "${DesiredID}" already exists`);
    }
  }

  // Preserve the existing weight so editing fields never changes ordering.
  const Existing = await Manager.Get(ID);
  const Weight = Existing && typeof Existing.Weight === 'number' ? Existing.Weight : 0;

  const Platforms = (
    Fields.platforms && typeof Fields.platforms === 'object' ? Fields.platforms : {}
  ) as Record<string, unknown>;
  const Arguments = (
    Fields.arguments && typeof Fields.arguments === 'object' ? Fields.arguments : {}
  ) as Record<string, unknown>;
  const Confirmation: ScriptConfirmationLevel = IsConfirmationLevel(Fields.confirmation)
    ? Fields.confirmation
    : Fields.confirm
      ? 'Standard'
      : 'None';
  // An editor that does not know the setting (an older Remote or Web UI) says
  // nothing about it: the script keeps what it has, rather than quietly losing
  // its administrator rights on an unrelated edit.
  const Elevated =
    typeof Fields.elevated === 'boolean'
      ? Fields.elevated
      : !!Existing && Existing.Elevated === true;

  const RawConfig = {
    Name: Fields.name,
    Description: Fields.description,
    Colour: typeof Fields.colour === 'number' ? Fields.colour : 6,
    Icon: typeof Fields.icon === 'string' ? Fields.icon : 'terminal',
    Weight,
    Confirmation: Confirmation !== 'None',
    ...(Confirmation === 'Critical' ? { ConfirmationStyle: 'Critical' } : {}),
    Timeout: Fields.timeoutMs,
    Enabled: !!Fields.enabled,
    ...(Elevated ? { Elevated: true } : {}),
    Platforms: {
      Windows: Platforms.Windows,
      macOS: Platforms.macOS,
      Linux: Platforms.Linux,
    },
    Arguments: {
      Windows: Arguments.Windows,
      macOS: Arguments.macOS,
      Linux: Arguments.Linux,
    },
    // Normalized (validated against the mode enum) inside NormalizeScriptConfig.
    ConsoleFilter: Fields.consoleFilter,
  };

  const { config, errors } = NormalizeScriptConfig(RawConfig, DesiredID);

  try {
    fs.writeFileSync(scriptJsonPath, JSON.stringify(config, null, 2) + '\n', 'utf-8');
  } catch (err) {
    return Fail(`Failed to write Script.json: ${(err as Error).message}`);
  }

  let FinalID = ID;
  if (DesiredID !== ID) {
    try {
      fs.renameSync(ScriptFolderPath, path.join(ScriptsDirectory, DesiredID));
      FinalID = DesiredID;
    } catch (err) {
      await Manager.ReloadScripts();
      return Fail(`Failed to rename script folder: ${(err as Error).message}`);
    }
  }

  await Manager.ReloadScripts();
  if (Before) {
    await AuditStep(async () => {
      const [Err, Editable] = await Manager.GetEditable(FinalID);
      if (Err || !Editable) return;
      RecordUpdate({
        ...ScriptAuditBase(FinalID, Editable.name),
        Summary: Line('Edited ', Entity(Editable.name)),
        Changes: DiffSettings(Before, ScriptAuditView(Editable), { Label: (Key) => Key }),
      });
    });
  }
  return Ok({ id: FinalID, warnings: errors });
};

// Persist a new ordering by reassigning Weight in folder order.
Manager.SetOrder = async (OrderedIDs: unknown): Promise<Result<true>> => {
  if (!IsArray(OrderedIDs)) return Fail('Invalid order');
  const Before = await AuditBefore(async () => {
    if (Scripts.length === 0) await Manager.GetScripts();
    return ScriptOrder();
  });
  const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
  let Weight = 10;
  for (const ID of OrderedIDs) {
    if (!IsSafeFolderID(ID)) continue;
    const scriptJsonPath = path.join(ScriptsDirectory, ID, 'Script.json');
    if (!fs.existsSync(scriptJsonPath)) continue;
    try {
      const Parsed: unknown = JSON.parse(fs.readFileSync(scriptJsonPath, 'utf-8'));
      const { config } = NormalizeScriptConfig(Parsed, ID);
      config.Weight = Weight;
      fs.writeFileSync(scriptJsonPath, JSON.stringify(config, null, 2) + '\n', 'utf-8');
      Weight += 10;
    } catch (err) {
      Logger.error(`Failed to reweight ${ID}:`, err);
    }
  }
  await Manager.ReloadScripts();
  if (Before !== null && Before !== ScriptOrder()) {
    await AuditStep(() =>
      RecordEdit({ EntityType: 'script', EntityID: null, Summary: Line('Reordered scripts') })
    );
  }
  return Ok(true);
};

// Compute the next Weight value that places a new script at the bottom of the list.
async function GetBottomWeight(): Promise<number> {
  const Existing = await Manager.GetScripts();
  let Max = 0;
  for (const Script of Existing) {
    const Weight = typeof Script.Weight === 'number' ? Script.Weight : 0;
    if (Weight > Max) Max = Weight;
  }
  return Max + 10;
}

// Find an unused, schema-valid script ID derived from Base.
function GetAvailableID(Base: unknown, ScriptsDirectory: string): string {
  let Root = String(Base || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!Root) Root = 'NewScript';
  let Candidate = Root;
  let Counter = 1;
  while (fs.existsSync(path.join(ScriptsDirectory, Candidate))) {
    Counter += 1;
    Candidate = `${Root}${Counter}`;
  }
  return Candidate;
}

// Create a brand new, blank script.
Manager.CreateBlank = async (): Promise<Result<{ id: string }>> => {
  const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
  if (!fs.existsSync(ScriptsDirectory)) {
    fs.mkdirSync(ScriptsDirectory, { recursive: true });
  }

  const ID = GetAvailableID('NewScript', ScriptsDirectory);
  const ScriptFolderPath = path.join(ScriptsDirectory, ID);

  const Weight = await GetBottomWeight();

  const PlaceholderFiles: Record<string, string> = {
    'windows.bat': '@echo off\r\nREM TODO: Add your Windows commands here\r\n',
    'macos.sh': '#!/bin/bash\n# TODO: Add your macOS commands here\n',
    'linux.sh': '#!/bin/bash\n# TODO: Add your Linux commands here\n',
  };

  const RawConfig = {
    Name: 'New Script',
    Description: 'Describe what this script does.',
    Colour: 6,
    Weight,
    Confirmation: false,
    Timeout: SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS,
    // Not runnable until the author maps platforms and enables it.
    Enabled: false,
    Platforms: { Windows: '', macOS: '', Linux: '' },
    Arguments: { Windows: '', macOS: '', Linux: '' },
  };

  const { config } = NormalizeScriptConfig(RawConfig, ID);

  try {
    fs.mkdirSync(ScriptFolderPath, { recursive: true });
    for (const [FileName, Contents] of Object.entries(PlaceholderFiles)) {
      fs.writeFileSync(path.join(ScriptFolderPath, FileName), Contents, 'utf-8');
    }
    fs.writeFileSync(
      path.join(ScriptFolderPath, 'Script.json'),
      JSON.stringify(config, null, 2) + '\n',
      'utf-8'
    );
  } catch (err) {
    return Fail(`Failed to create script: ${(err as Error).message}`);
  }

  await Manager.ReloadScripts();
  await AuditStep(() =>
    RecordEdit({
      ...ScriptAuditBase(ID, config.Name),
      Summary: Line('Created ', Entity(config.Name)),
    })
  );
  return Ok({ id: ID });
};

// Create a new script from a fetched sample (template). Returns a discriminated
// object (not Result<T>) so the renderer can distinguish an ID `conflict` from
// a genuine failure and auto-retry with a fresh ID.
Manager.CreateFromTemplate = async (
  Sample: unknown,
  DesiredID: unknown
): Promise<ScriptTemplateResult> => {
  if (!Sample || typeof Sample !== 'object' || !Array.isArray((Sample as ScriptTemplate).files)) {
    return { ok: false, errors: ['Invalid template'] };
  }
  const Template = Sample as ScriptTemplate;

  const TargetID = typeof DesiredID === 'string' ? DesiredID.trim() : '';
  const IDError = ValidateNewID(TargetID);
  if (IDError) return { ok: false, errors: [IDError] };

  const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
  if (!fs.existsSync(ScriptsDirectory)) {
    fs.mkdirSync(ScriptsDirectory, { recursive: true });
  }

  const ScriptFolderPath = path.join(ScriptsDirectory, TargetID);
  if (fs.existsSync(ScriptFolderPath)) {
    return {
      ok: false,
      conflict: true,
      errors: [`A script named "${TargetID}" already exists; choose a different ID.`],
    };
  }

  const Weight = await GetBottomWeight();

  try {
    fs.mkdirSync(ScriptFolderPath, { recursive: true });

    for (const File of Template.files) {
      if (!File || typeof File.path !== 'string') continue;
      if (File.path === 'Script.json') continue; // written separately below
      const RelativePath = File.path.replace(/\\/g, '/');
      // Reject any path that escapes the script folder.
      if (RelativePath.split('/').some((Seg: string) => Seg === '..' || Seg === '')) continue;
      if (path.isAbsolute(RelativePath)) continue;
      const TargetFilePath = path.join(ScriptFolderPath, RelativePath);
      const Resolved = path.resolve(TargetFilePath);
      const Prefix = path.resolve(ScriptFolderPath) + path.sep;
      if (!Resolved.startsWith(Prefix)) continue;
      fs.mkdirSync(path.dirname(TargetFilePath), { recursive: true });
      fs.writeFileSync(TargetFilePath, Buffer.from(String(File.content || ''), 'base64'));
    }
  } catch (err) {
    try {
      fs.rmSync(ScriptFolderPath, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    return {
      ok: false,
      errors: [`Failed to create script from template: ${(err as Error).message}`],
    };
  }

  // Build the config from the template's Script.json (if present) but always
  // force the new script to the bottom of the list.
  let TemplateConfig: Record<string, unknown> = {};
  const ConfigFile = Template.files.find((f) => f && f.path === 'Script.json');
  if (ConfigFile) {
    try {
      // Asserted rather than narrowed so a template whose Script.json is not an
      // object fails on the Weight assignment below, as it always has.
      TemplateConfig = JSON.parse(
        Buffer.from(String(ConfigFile.content || ''), 'base64').toString('utf-8')
      ) as Record<string, unknown>;
    } catch {
      TemplateConfig = {};
    }
  }
  TemplateConfig.Weight = Weight;

  const { config } = NormalizeScriptConfig(TemplateConfig, TargetID);
  config.Weight = Weight;

  try {
    fs.writeFileSync(
      path.join(ScriptFolderPath, 'Script.json'),
      JSON.stringify(config, null, 2) + '\n',
      'utf-8'
    );
  } catch (err) {
    try {
      fs.rmSync(ScriptFolderPath, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    return { ok: false, errors: [`Failed to write Script.json: ${(err as Error).message}`] };
  }

  await Manager.ReloadScripts();
  await AuditStep(() =>
    RecordEdit({
      ...ScriptAuditBase(TargetID, config.Name),
      Summary: Line('Created ', Entity(config.Name || TargetID), ' from a template'),
    })
  );
  return { ok: true, id: TargetID };
};

// Delete a script folder from disk entirely.
Manager.Delete = async (ID: string): Promise<Result<true>> => {
  if (!IsSafeFolderID(ID)) return Fail('Invalid script ID');
  const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
  const ScriptFolderPath = path.join(ScriptsDirectory, ID);
  if (!fs.existsSync(ScriptFolderPath)) return Fail('Script not found');
  const Name = await AuditBefore(async () => (await Manager.Get(ID))?.Name || ID);
  try {
    fs.rmSync(ScriptFolderPath, { recursive: true, force: true });
  } catch (err) {
    return Fail(`Failed to delete script folder: ${(err as Error).message}`);
  }
  await Manager.ReloadScripts();
  if (Name) {
    await AuditStep(() =>
      RecordEdit({
        ...ScriptAuditBase(ID, Name),
        Summary: Line('Deleted ', Entity(Name)),
        Severity: 'warning',
      })
    );
  }
  return Ok(true);
};

export { Manager, SCRIPT_COLOURS };
