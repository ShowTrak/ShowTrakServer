// The catalog's entries: a loaded script (Script) and one whose Script.json
// could not be read or parsed (InvalidScript).
import { SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS } from '../Config/constants';
import { DEFAULT_CONSOLE_FILTER_MODE, ResolveConfirmationLevel } from './schema';
import type {
  ScriptCatalogInvalidScript,
  ScriptCatalogScript,
  ScriptConfig,
  ScriptConfirmationLevel,
  ScriptConsoleFilter,
  ScriptFileEntry,
  ScriptPlatformMap,
} from '@showtrak/protocol';

// Instances go on the wire as they are (GetScripts, SetScriptList), so each
// class implements its protocol entry. Declaring a field here makes it an own
// property of every instance, which the catalog's readers test with `in`: only
// add one the protocol entry declares.
export class Script implements ScriptCatalogScript {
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
export class InvalidScript implements ScriptCatalogInvalidScript {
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
