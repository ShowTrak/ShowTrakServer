// Remote Desktop: what both processes need to agree on. The server decides
// whether a session may be opened; the renderer asks the same question to
// decide what to offer and how to explain what it does not. Compiled into both
// programs: no Node and no DOM here.

import { IsKeyChangeUnaccepted, type KeyChangeSubject } from './key-change';

/**
 * Why a client's screen cannot be shown. The protocol's
 * `RemoteDesktopBlockReason` list, spelled out here because this folder imports
 * nothing from either process: a reason added there and not here fails to
 * compile wherever a client's reported state is passed in. And one more that
 * this server works out for itself and no client ever reports: 'key-changed'
 * (see ./key-change).
 */
export type RemoteDesktopBlockReason =
  | 'feature-disabled'
  | 'offline'
  | 'client-too-old'
  | 'client-disabled'
  | 'unencrypted'
  | 'permission'
  | 'wayland'
  | 'unsupported'
  | 'key-changed';

/** Why a screen can be seen and not controlled (the protocol's `RemoteDesktopControlBlock`). */
export type RemoteDesktopControlBlockReason = 'view-only' | 'permission' | 'unsupported';

/** What Windows says about its desktop service (the protocol's `RemoteDesktopSecureDesktop`). */
export type RemoteDesktopSecureDesktopState = 'available' | 'not-installed' | 'update-needed';

/** The part of a client's reported state this file reads. */
export interface RemoteDesktopReport {
  Available: boolean;
  Reason: RemoteDesktopBlockReason | null;
}

/** The setting that switches the feature on or off for this server. */
export const REMOTE_DESKTOP_SETTING_KEY = 'SYSTEM_ALLOW_REMOTE_DESKTOP';
/** The setting for whether the viewer's toolbar starts out pinned. */
export const REMOTE_DESKTOP_PIN_SETTING_KEY = 'UI_REMOTE_DESKTOP_PIN_TOOLBAR';
/** The setting for how often Multiview renews its pictures. */
export const MULTIVIEW_INTERVAL_SETTING_KEY = 'MULTIVIEW_INTERVAL_MS';

/** Both are on until they are known to be off. */
export function IsSettingOn(
  Settings: readonly { Key?: string | null; Value?: unknown }[],
  Key: typeof REMOTE_DESKTOP_SETTING_KEY | typeof REMOTE_DESKTOP_PIN_SETTING_KEY
): boolean {
  return Settings.find((Entry) => Entry && Entry.Key === Key)?.Value !== false;
}

/**
 * What each quality is called, wherever one is named (the protocol's
 * `RemoteDesktopQuality`).
 */
export const REMOTE_DESKTOP_QUALITY_NAMES = {
  auto: 'Auto',
  sharp: 'High',
  balanced: 'Medium',
  low: 'Low',
  minimal: 'Very Low',
} as const;

/** The first ShowTrak Client that has the feature. */
export const REMOTE_DESKTOP_CLIENT_VERSION = '3.32.1';

/** The most input events one message carries. The rest of a longer list is dropped. */
export const REMOTE_DESKTOP_MAX_INPUT_EVENTS = 256;
/** The most characters one text event (a paste) carries. Longer text goes in several. */
export const REMOTE_DESKTOP_MAX_TEXT_CHARS = 4096;

/** The highest number a client's screen can have. */
export const REMOTE_DESKTOP_MAX_SCREEN = 64;
/** The most tiles one wall asks pictures for. */
export const REMOTE_DESKTOP_MAX_TILES = 200;
/** Milliseconds between two pictures of one client in Multiview. */
export const MULTIVIEW_INTERVAL_MS = { Min: 100, Max: 30_000, Default: 1000 } as const;

/** The nearest interval that is allowed; the default for what is no number at all. */
export function MultiviewInterval(Wanted: unknown): number {
  const Ms = typeof Wanted === 'number' ? Math.round(Wanted) : NaN;
  if (!Number.isFinite(Ms)) return MULTIVIEW_INTERVAL_MS.Default;
  return Math.min(MULTIVIEW_INTERVAL_MS.Max, Math.max(MULTIVIEW_INTERVAL_MS.Min, Ms));
}

/** What is known about a client when asking whether its screen can be shown. */
export interface RemoteDesktopSubject extends KeyChangeSubject {
  Online?: boolean | null;
  Integrated?: boolean | null;
  /** What the client reported; null or absent when it never has. */
  RemoteDesktop?: RemoteDesktopReport | null;
}

/** Why a client's screen cannot be shown right now, or null when it can. */
export function GetRemoteDesktopBlockReason(
  Client: RemoteDesktopSubject | null | undefined,
  FeatureEnabled: boolean
): RemoteDesktopBlockReason | null {
  if (!FeatureEnabled) return 'feature-disabled';
  if (!Client || Client.Integrated) return 'client-too-old';
  if (!Client.Online) return 'offline';
  const Reported = Client.RemoteDesktop;
  if (Reported && Reported.Available) return null;
  // Whatever else it said, or did not say: it is not the client proven.
  if (IsKeyChangeUnaccepted(Client)) return 'key-changed';
  // A client that knows the feature says so as soon as it connects.
  if (!Reported) return 'client-too-old';
  return Reported.Reason || 'unsupported';
}

const BLOCK_MESSAGES: Record<RemoteDesktopBlockReason, string> = {
  'feature-disabled': 'Remote Desktop is switched off in ShowTrak Preferences.',
  offline: 'This client is offline.',
  'client-too-old': `Remote Desktop needs ShowTrak Client ${REMOTE_DESKTOP_CLIENT_VERSION} or newer.`,
  // Also what a Mac or a Windows PC says until somebody sets it up there.
  'client-disabled': 'Remote Desktop is off on this client. Turn it on there, under Access.',
  unencrypted:
    'Remote Desktop needs Client Encryption. Set it to Preferred or Required in ShowTrak Preferences.',
  permission: 'macOS does not allow screen recording on this client. Fix it there, under Access.',
  wayland: 'Remote Desktop needs an X11 session on this client, not Wayland.',
  unsupported: 'Remote Desktop is not available on this client.',
  'key-changed':
    'This client connected with a different encryption key. If it was reinstalled, accept the key with Reset Encryption Key on its Info tab.',
};

/** A sentence for the operator: why there is no picture. */
export function DescribeRemoteDesktopBlock(Reason: RemoteDesktopBlockReason): string {
  return BLOCK_MESSAGES[Reason] || BLOCK_MESSAGES.unsupported;
}

const CONTROL_MESSAGES: Record<RemoteDesktopControlBlockReason, string> = {
  'view-only': 'Control is off on this client.',
  permission: 'macOS does not allow control of this client. Fix it there, under Access.',
  unsupported: 'This client can only be viewed.',
};

/** A sentence for the operator: why the screen can be seen and not controlled. */
export function DescribeRemoteDesktopControlBlock(
  Reason: RemoteDesktopControlBlockReason | null | undefined
): string {
  return (Reason && CONTROL_MESSAGES[Reason]) || CONTROL_MESSAGES.unsupported;
}

const SECURE_DESKTOP_MESSAGES: Record<RemoteDesktopSecureDesktopState, string> = {
  available: 'UAC prompts and the lock screen can be seen and controlled.',
  'not-installed':
    'UAC prompts and the lock screen need the desktop service. Install it on the client, under Access.',
  'update-needed':
    'UAC prompts and the lock screen need a newer desktop service. Update it on the client, under Access.',
};

/**
 * A sentence for the operator on UAC prompts and the lock screen, or null for a
 * client that has no such thing (macOS, Linux).
 */
export function DescribeRemoteDesktopSecureDesktop(
  State: RemoteDesktopSecureDesktopState | null | undefined
): string | null {
  return (State && SECURE_DESKTOP_MESSAGES[State]) || null;
}

const EXIT_MESSAGES: Record<string, string> = {
  closed: 'Disconnected.',
  replaced: 'Opened in another window.',
  moved: 'Moved to another window.',
  disabled: 'Switched off on the client.',
  'ended-on-client': 'Ended on the client.',
  'client-disconnected': 'The client went offline.',
  'client-removed': 'This client was removed.',
  'display-changed': 'The monitors changed.',
  permission: 'macOS stopped allowing screen recording.',
  'window-closed': 'Disconnected.',
  'server-closed': 'ShowTrak Server was closed.',
  'feature-disabled': 'Switched off in ShowTrak Preferences.',
};

/** How a session ended, for the operator. */
export function DescribeRemoteDesktopExit(Exit: {
  Reason: string | null;
  Error?: string | null;
}): string {
  // The reason is the client's word, and an object has names of its own.
  const Known =
    Exit.Reason && Object.prototype.hasOwnProperty.call(EXIT_MESSAGES, Exit.Reason)
      ? EXIT_MESSAGES[Exit.Reason]
      : undefined;
  if (Known) return Known;
  return Exit.Error || 'The session ended.';
}
