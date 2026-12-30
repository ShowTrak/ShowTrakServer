// The Files tab: what both processes need to agree on. Compiled into both programs: no
// Node and no DOM here.
import { IsKeyChangeUnaccepted, type KeyChangeSubject } from './key-change';

/** The setting that switches it on or off for this server. */
export const FILES_SETTING_KEY = 'SYSTEM_ALLOW_FILES';
/** The first ShowTrak Client that has it. */
export const FILES_CLIENT_VERSION = '3.32.1';

/** The protocol's `FilesBlockReason`, and what this server works out for itself. */
export type FilesBlock =
  | 'feature-disabled'
  | 'offline'
  | 'client-too-old'
  | 'client-disabled'
  | 'unencrypted'
  | 'unsupported'
  | 'key-changed';

export interface FilesSubject extends KeyChangeSubject {
  Online?: boolean | null;
  Integrated?: boolean | null;
  /** What the client reported; null or absent when it never has. */
  Files?: { Available: boolean; Reason: FilesBlock | null } | null;
}

/** Why a client's files cannot be looked through right now, or null when they can. */
export function GetFilesBlock(
  Client: FilesSubject | null | undefined,
  FeatureEnabled: boolean
): FilesBlock | null {
  if (!FeatureEnabled) return 'feature-disabled';
  if (!Client || Client.Integrated) return 'client-too-old';
  if (!Client.Online) return 'offline';
  if (Client.Files?.Available) return null;
  if (IsKeyChangeUnaccepted(Client)) return 'key-changed';
  // A client that knows the feature says so as soon as it connects.
  if (!Client.Files) return 'client-too-old';
  return Client.Files.Reason || 'unsupported';
}

const MESSAGES: Record<FilesBlock, string> = {
  'feature-disabled': 'File Management is switched off in ShowTrak Preferences.',
  offline: 'This client is offline.',
  'client-too-old': `Files needs ShowTrak Client ${FILES_CLIENT_VERSION} or newer.`,
  'client-disabled': 'File Management is off on this client. Turn it on there, under Access.',
  unencrypted:
    'Files needs Client Encryption. Set it to Preferred or Required in ShowTrak Preferences.',
  unsupported: 'Files is not available on this client.',
  'key-changed':
    'This client connected with a different encryption key. If it was reinstalled, accept the key with Reset Encryption Key on its Info tab.',
};

/** A sentence for the operator: why there are no files. */
export function DescribeFilesBlock(Block: FilesBlock): string {
  return MESSAGES[Block] || MESSAGES.unsupported;
}

/** `C:\Show\a.wav` as `a.wav`. A drive has only its path. */
export function NameOf(Path: string): string {
  return Path.replace(/[\\/]+$/, '').replace(/^.*[\\/]/, '') || Path;
}

/** `show.wav`, or `3 items`. */
export function DescribeItems(Name: string | null, Count: number): string {
  return Name ?? `${Count.toLocaleString('en')} items`;
}
