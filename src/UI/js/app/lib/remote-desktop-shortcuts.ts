// Remote Desktop: the key combinations the Send Keys menu offers. Many of them this
// computer keeps for itself, so they cannot be typed while in control (short of full
// screen).
import type { RemoteDesktopInputEvent } from '@showtrak/protocol';
import { NormalizeClientPlatform, type ClientPlatform } from '../../../../common/client-platform';

export interface Shortcut {
  /** What the keys are called on that system. */
  Keys: string;
  /** What they do there, in a word or two. */
  Does: string;
  /** By `KeyboardEvent.code`, in the order they go down. */
  Codes: string;
}

/** Windows only takes this one from its desktop service, not from a keyboard's events. */
export const SECURE_ATTENTION = 'secure-attention';

const Row = (Keys: string, Does: string, Codes: string): Shortcut => ({ Keys, Does, Codes });

// prettier-ignore
export const SHORTCUTS: Record<ClientPlatform, readonly Shortcut[]> = {
  Windows: [
    Row('Ctrl+Alt+Del', '', SECURE_ATTENTION),
    Row('Ctrl+Shift+Esc', 'Task Manager', 'ControlLeft ShiftLeft Escape'),
    Row('Alt+Tab', 'Last window', 'AltLeft Tab'),
    Row('Alt+F4', 'Close', 'AltLeft F4'),
    Row('Win', 'Start', 'MetaLeft'),
    Row('Win+Tab', 'Task View', 'MetaLeft Tab'),
    Row('Win+D', 'Desktop', 'MetaLeft KeyD'),
    Row('Win+E', 'Explorer', 'MetaLeft KeyE'),
    Row('Win+R', 'Run', 'MetaLeft KeyR'),
    Row('Win+P', 'Projection', 'MetaLeft KeyP'),
  ],
  macOS: [
    Row('Cmd+Tab', 'Last app', 'MetaLeft Tab'),
    Row('Cmd+Space', 'Spotlight', 'MetaLeft Space'),
    Row('Cmd+Q', 'Quit', 'MetaLeft KeyQ'),
    Row('Cmd+W', 'Close window', 'MetaLeft KeyW'),
    Row('Option+Cmd+Esc', 'Force Quit', 'AltLeft MetaLeft Escape'),
    Row('Ctrl+Up', 'Mission Control', 'ControlLeft ArrowUp'),
    Row('Ctrl+Cmd+F', 'Full screen', 'ControlLeft MetaLeft KeyF'),
    Row('Ctrl+Cmd+Q', 'Lock', 'ControlLeft MetaLeft KeyQ'),
  ],
  Linux: [
    Row('Alt+Tab', 'Last window', 'AltLeft Tab'),
    Row('Alt+F4', 'Close', 'AltLeft F4'),
    Row('Super', 'Menu', 'MetaLeft'),
    Row('Alt+F2', 'Run', 'AltLeft F2'),
    Row('Ctrl+Alt+T', 'Terminal', 'ControlLeft AltLeft KeyT'),
    Row('Ctrl+Alt+Del', '', 'ControlLeft AltLeft Delete'),
  ],
};

/** The combinations for a client, by the system it reports. */
export function ShortcutsFor(OperatingSystem: string | null | undefined): readonly Shortcut[] {
  const Platform = NormalizeClientPlatform(OperatingSystem);
  return Platform ? SHORTCUTS[Platform] : [];
}

/** All of them down in order, and up again the other way round. */
export function ShortcutEvents(Codes: string): RemoteDesktopInputEvent[] {
  const Down = Codes.split(' ');
  return [
    ...Down.map((c): RemoteDesktopInputEvent => ({ t: 'k', c, d: true })),
    ...Down.reverse().map((c): RemoteDesktopInputEvent => ({ t: 'k', c, d: false })),
  ];
}
