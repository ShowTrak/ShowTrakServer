// ScriptManager
// - Discovers scripts from the scripts directory (one folder per script)
// - Loads Script.json metadata, normalizes it (auto-repairing invalid/missing
//   keys) and calculates checksums for all files
// - Exposes a readonly in-memory catalog plus edit helpers for the Script
//   Manager UI
import path from 'path';
import fs from 'fs';

import { CreateLogger } from '../Logger';
import { Manager as AppDataManager } from '../AppData';
import { Manager as BroadcastManager } from '../Broadcast';
import { Ok, Fail } from '../Utils';
import { IsArray } from '@showtrak/protocol/common';
import { SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS } from '../Config/constants';
import { PowerActionOf, ReadPowerAction } from '../../common/power-action';
import type { PowerActionField } from '../../common/power-action';
import { RecordEdit, RecordUpdate } from '../AuditLog/edits';
import { Entity, Line } from '../AuditLog/message';
import { AuditBefore, AuditStep, DiffSettings } from '../Shared/audit-names';

import {
  SCRIPT_COLOURS,
  DEFAULT_CONSOLE_FILTER_MODE,
  IsConfirmationLevel,
  NormalizeScriptConfig,
} from './schema';
import type {
  Result,
  ScriptCatalogEntry,
  ScriptCatalogScript,
  ScriptConfirmationLevel,
  ScriptConsoleFilterMode,
  ScriptEditable,
} from '@showtrak/protocol';
import { BuildDeploymentFingerprint } from './deployment-fingerprint';
import { EnsureScriptDirectoryWatcher } from './directory-watcher';
import { FileExists, ListScriptFolders, LoadScriptFolder, PruneChecksumCache } from './folder-scan';
import { CatalogForClients } from './client-catalog';
import { ScriptAuditBase, ScriptAuditView, ScriptOrder } from './script-audit';

const Logger = CreateLogger('ScriptManager');

// The catalog (Script and InvalidScript in catalog-entries.ts, union
// ScriptCatalogEntry), each folder's file listing (ScriptFileEntry), its
// per-platform launch and argument maps (ScriptPlatformMap: { Windows, macOS,
// Linux }) and the editable projection the Script Manager UI reads
// (ScriptEditable) are the protocol's.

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
  /** None, Restart or Shutdown. Left out: the script keeps what it has. */
  powerAction?: unknown;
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
  /** The catalog as the clients get it: see client-catalog.ts. */
  GetScriptsForClients(OperatingSystem?: unknown): Promise<ScriptCatalogScript[]>;
  ReloadScripts(): Promise<ScriptCatalogEntry[]>;
  GetDeploymentFingerprint(): Promise<string>;
  /** Whether a client that reports this fingerprint holds the scripts as they are now. */
  IsCurrentDeployment(Reported: string, OperatingSystem?: unknown): Promise<boolean>;
  /** Whether the catalog is empty because there is no scripts directory to read. */
  IsDirectoryMissing(): boolean;
  /** Whether the scripts directory was missing since this was last asked. */
  TakeDirectoryReturn(): boolean;
  Get(ID: string): Promise<ScriptCatalogEntry | null>;
  GetEditable(ID: string): Promise<Result<ScriptEditable & PowerActionField>>;
  SaveFields(ID: string, Fields: ScriptEditableInput): Promise<Result<ScriptSaveResult>>;
  SetOrder(OrderedIDs: unknown): Promise<Result<true>>;
  CreateBlank(): Promise<Result<{ id: string }>>;
  CreateFromTemplate(Sample: unknown, DesiredID: unknown): Promise<ScriptTemplateResult>;
  Delete(ID: string): Promise<Result<true>>;
}

// Catalog cache; populated on first GetScripts() call
let Scripts: ScriptCatalogEntry[] = [];
let DeploymentFingerprint = '';
// An empty catalog is an answer as well: with no script in the folder, asking for the
// catalog or for a script (any path the HTTP server does not know does) must not walk
// the folder again each time. A watched folder reloads when something in it changes;
// one that cannot be watched is looked at again after EMPTY_RESCAN_MS at the earliest.
// A watch is on the folder it was started on, not on the path: when that folder was
// deleted or moved away and another put in its place, nothing more is heard. So the
// watch itself is asked after EMPTY_RESCAN_MS (one look at the folder, no walk), and
// the empty catalog stands only while it is the watch it was read under.
const EMPTY_RESCAN_MS = 5000;
let LastScan: { Directory: string; At: number; Watch: number } | null = null;
// No scripts directory is not a catalog without scripts. A folder that was moved, a
// drive that was pulled or a share that is lost leaves nothing to read, and what is
// deployed then would delete every script on every client. So nothing is deployed
// while it is missing (see DeployTo in main/deployment), the fingerprint goes on
// saying what the clients were last sent, and once the directory is back they all
// get what is in it (see OnScriptsUpdated in main/broadcast-bridge-scripts).
let DirectoryMissing = false;
let DirectoryWasMissing = false;

// Methods are assigned incrementally below (some helpers reference Manager.X
// before all are defined), so the surface is declared up front and populated.
const Manager = {} as ScriptManagerType;

// The directory watcher's reload: Manager.ReloadScripts, looked up when it fires.
const ReloadAfterDirectoryChange = () => Manager.ReloadScripts();

// The number of the watch on the scripts directory, started now if there was none:
// 0 when it cannot be watched.
function WatchOn(ScriptsDirectory: string): number {
  return Number(EnsureScriptDirectoryWatcher(ScriptsDirectory, ReloadAfterDirectoryChange)) || 0;
}

function EmptyCatalogStands(): boolean {
  const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
  if (!LastScan || LastScan.Directory !== ScriptsDirectory) return false;
  if (Date.now() - LastScan.At < EMPTY_RESCAN_MS) return true;
  if (!LastScan.Watch || WatchOn(ScriptsDirectory) !== LastScan.Watch) return false;
  LastScan.At = Date.now();
  return true;
}

// A scan in progress, which a non-forced request joins rather than starting
// a second walk of the same folders (boot, a client asking for the catalog and
// the folder watcher can all arrive together).
let ScanInFlight: Promise<ScriptCatalogEntry[]> | null = null;

async function ScanScripts(): Promise<ScriptCatalogEntry[]> {
  const TempScripts: ScriptCatalogEntry[] = [];
  const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
  const Watch = WatchOn(ScriptsDirectory);

  Logger.log(`Loading scripts from ${ScriptsDirectory}`);
  if (!(await FileExists(ScriptsDirectory))) {
    Scripts = [];
    DirectoryMissing = true;
    DirectoryWasMissing = true;
    LastScan = { Directory: ScriptsDirectory, At: Date.now(), Watch: 0 };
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
  PruneChecksumCache(ScriptsDirectory, TempScripts);
  Scripts = TempScripts;
  DirectoryMissing = false;
  DeploymentFingerprint = BuildDeploymentFingerprint(CatalogForClients(Scripts));
  LastScan = { Directory: ScriptsDirectory, At: Date.now(), Watch };
  return Scripts;
}

Manager.GetScripts = async (Force = false) => {
  if (!Force && (Scripts.length > 0 || EmptyCatalogStands())) return Scripts; // The cached catalog
  if (!Force && ScanInFlight) return ScanInFlight;
  const Scan = ScanScripts();
  ScanInFlight = Scan;
  try {
    return await Scan;
  } finally {
    if (ScanInFlight === Scan) ScanInFlight = null;
  }
};

Manager.GetScriptsForClients = async (OperatingSystem) =>
  CatalogForClients(await Manager.GetScripts(), OperatingSystem);

// Reload the catalog from disk and notify listeners (Web UI / connected clients).
Manager.ReloadScripts = async () => {
  await Manager.GetScripts(true);
  BroadcastManager.emit('ScriptsUpdated');
  return Scripts;
};

Manager.IsCurrentDeployment = async (Reported, OperatingSystem) => {
  if (!Reported) return false;
  if (Reported === (await Manager.GetDeploymentFingerprint())) return true;
  const Sent = CatalogForClients(Scripts, OperatingSystem);
  return Reported === BuildDeploymentFingerprint(Sent, { WithIcon: false });
};

Manager.IsDirectoryMissing = () => DirectoryMissing;

Manager.TakeDirectoryReturn = () => {
  if (DirectoryMissing || !DirectoryWasMissing) return false;
  DirectoryWasMissing = false;
  return true;
};

Manager.GetDeploymentFingerprint = async () => {
  if (Scripts.length === 0) await Manager.GetScripts();
  if (!DeploymentFingerprint) {
    DeploymentFingerprint = BuildDeploymentFingerprint(CatalogForClients(Scripts));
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
Manager.GetEditable = async (ID: string): Promise<Result<ScriptEditable & PowerActionField>> => {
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
    powerAction: PowerActionOf(Script) ?? 'None',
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
  const PowerAction =
    Fields.powerAction === undefined
      ? PowerActionOf(Existing)
      : ReadPowerAction(Fields.powerAction);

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
    ...(PowerAction ? { PowerAction } : {}),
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
    return ScriptOrder(Scripts);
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
  if (Before !== null && Before !== ScriptOrder(Scripts)) {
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
