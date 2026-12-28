// Live Terminal: what both processes need to agree on. The server decides
// whether a session may be opened; the renderer asks the same question to
// decide what to offer and how to explain what it does not. Compiled into both
// programs: no Node and no DOM here.

import { IsKeyChangeUnaccepted, type KeyChangeSubject } from './key-change';

/**
 * Why a terminal cannot be opened on a client. The protocol's
 * `TerminalBlockReason` list, spelled out here because this folder imports
 * nothing from either process: a reason added there and not here fails to
 * compile wherever a client's reported state is passed in. And one more that
 * this server works out for itself and no client ever reports: 'key-changed'
 * (see ./key-change).
 */
export type TerminalBlockReason =
  | 'feature-disabled'
  | 'offline'
  | 'client-too-old'
  | 'client-disabled'
  | 'unencrypted'
  | 'unsupported'
  | 'key-changed';

/** The part of a client's reported terminal state this file reads. */
export interface TerminalReport {
  Available: boolean;
  Reason: TerminalBlockReason | null;
}

/** The setting that switches the feature on or off for this server. */
export const TERMINAL_SETTING_KEY = 'SYSTEM_ALLOW_TERMINAL';

/** The most one input message carries. Matches the client's own limit. */
export const TERMINAL_MAX_INPUT_CHARS = 64 * 1024;
/** The most one output message may carry (a client sends at most half this). */
export const TERMINAL_MAX_OUTPUT_CHARS = 64 * 1024;
export const TERMINAL_MAX_COLS = 500;
export const TERMINAL_MAX_ROWS = 300;

/** What is known about a client when asking whether it can have a terminal. */
export interface TerminalSubject extends KeyChangeSubject {
  Online?: boolean | null;
  Integrated?: boolean | null;
  /** What the client reported; null or absent when it never has. */
  Terminal?: TerminalReport | null;
}

/** Why a terminal cannot be opened on a client right now, or null when it can. */
export function GetTerminalBlockReason(
  Client: TerminalSubject | null | undefined,
  FeatureEnabled: boolean
): TerminalBlockReason | null {
  if (!FeatureEnabled) return 'feature-disabled';
  if (!Client || Client.Integrated) return 'client-too-old';
  if (!Client.Online) return 'offline';
  const Reported = Client.Terminal;
  if (Reported && Reported.Available) return null;
  // Whatever else it said, or did not say: it is not the client proven.
  if (IsKeyChangeUnaccepted(Client)) return 'key-changed';
  // A client that knows the feature says so as soon as it connects.
  if (!Reported) return 'client-too-old';
  return Reported.Reason || 'unsupported';
}

const BLOCK_MESSAGES: Record<TerminalBlockReason, string> = {
  'feature-disabled': 'Live Terminal is switched off in ShowTrak Preferences.',
  offline: 'This client is offline.',
  'client-too-old': 'Live Terminal needs ShowTrak Client 3.32.0 or newer.',
  'client-disabled': 'Live Terminal is switched off on this client.',
  unencrypted:
    'Live Terminal needs an encrypted connection to this client. Set Client Encryption to Preferred or Required in ShowTrak Preferences.',
  unsupported: 'Live Terminal is not available on this client.',
  'key-changed':
    'Live Terminal is off for this client: it connected with a different encryption key from the one on record. If the client was reset or reinstalled, accept its new key with Reset Encryption Key on its Info tab.',
};

/** A sentence for the operator. */
export function DescribeTerminalBlock(Reason: TerminalBlockReason): string {
  return BLOCK_MESSAGES[Reason] || BLOCK_MESSAGES.unsupported;
}

const EXIT_MESSAGES: Record<string, string> = {
  closed: 'Session closed.',
  'client-disconnected': 'The client disconnected.',
  'feature-disabled': 'Live Terminal was switched off in ShowTrak Preferences.',
  replaced: 'Another session was opened on this client.',
  disabled: 'Live Terminal was switched off on this client.',
  'ended-on-client': 'The session was ended on the client.',
  'window-closed': 'Session closed.',
  'server-closed': 'ShowTrak Server was closed.',
};

/** How a session ended, for the operator. */
export function DescribeTerminalExit(Exit: {
  ExitCode: number | null;
  Signal: number | null;
  Reason: string | null;
}): string {
  if (Exit.Reason) return EXIT_MESSAGES[Exit.Reason] || 'Session ended.';
  if (Exit.Signal) return `The shell was ended by signal ${Exit.Signal}.`;
  if (Exit.ExitCode === null || Exit.ExitCode === 0) return 'The shell exited.';
  return `The shell exited with code ${Exit.ExitCode}.`;
}
