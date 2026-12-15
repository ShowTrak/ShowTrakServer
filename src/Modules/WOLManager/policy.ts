// The "Wake on LAN" preference (SYSTEM_ALLOW_WOL, in ShowTrak Preferences >
// Features): one name for the setting, one rule for reading it and one sentence
// for refusing, shared by everything that can ask for a wake.
//
// Where it is enforced:
//   - the WakeOnLan handler (main/registrars/clients), the only caller of
//     WOLManager.Wake. The desktop window, the Web UI, ShowTrak Remote and the
//     SDK's wol.* commands all send through it, so with the preference off no
//     magic packet leaves this server whoever asks;
//   - the OSC and HTTP WakeOnLAN routes (Modules/OSC), which would otherwise
//     answer "queued" for a wake that handler then refuses.
//
// Nothing is imported here, so both can use it without pulling in the other's
// dependencies.

export const WOL_SETTING_KEY = 'SYSTEM_ALLOW_WOL';

/** What a refused wake says, wherever it was asked from. */
export const WOL_DISABLED_MESSAGE = 'Wake on LAN is turned off in ShowTrak Preferences';

/**
 * Whether the preference's stored value allows a wake. On only when it is set:
 * the same reading the context menu and the Web UI and Remote capability hints
 * use to decide whether to offer Wake on LAN at all.
 */
export function IsWakeOnLanAllowed(Value: unknown): boolean {
  return !!Value;
}
