// The deployment fingerprint: a SHA-256 over a stable projection of the script
// catalog.
import crypto from 'crypto';

import { SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS } from '../Config/constants';
import { DEFAULT_CONSOLE_FILTER_MODE } from './schema';
import type { ScriptCatalogEntry, ScriptFileEntry, ScriptPlatformMap } from '@showtrak/protocol';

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
  Icon?: string;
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

/**
 * `WithIcon: false` is the form every client reports: they hash the catalog without
 * the icon, which is no reason to send anything again (the icon is also in
 * Script.json, whose checksum both forms hash).
 */
export function BuildDeploymentFingerprint(
  ScriptList: ScriptCatalogEntry[],
  { WithIcon = true }: { WithIcon?: boolean } = {}
): string {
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
        ...(WithIcon
          ? { Icon: typeof Script.Icon === 'string' && Script.Icon ? Script.Icon : 'terminal' }
          : {}),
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
