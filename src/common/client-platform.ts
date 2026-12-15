// The operating system a ShowTrak Client reports (ClientView.OperatingSystem,
// shown as "Operating System" in the client info window), read the same way by
// both processes: the server before it sends a client a command, the renderer
// before it offers the control. Compiled into both programs: no Node and no
// DOM here.

/** A client platform ShowTrak tells apart: the keys of a script's `Platforms`. */
export type ClientPlatform = 'Windows' | 'macOS' | 'Linux';

/**
 * The platform behind a reported operating system, or null when it is absent or
 * names none of them (an SDK client reports "Integrated"; a very old client may
 * report nothing).
 *
 * Released clients report exactly "Windows", "macOS" or "Linux", but the server
 * stores whatever string arrives, so this reads it loosely: any case, and a
 * distribution's own name counts as Linux.
 */
export function NormalizeClientPlatform(OperatingSystem: unknown): ClientPlatform | null {
  const Raw = String(OperatingSystem || '')
    .trim()
    .toLowerCase();
  if (!Raw) return null;
  // Before Windows: "darwin" contains "win"
  if (Raw.includes('mac') || Raw.includes('darwin') || Raw.includes('os x')) return 'macOS';
  if (Raw.includes('win')) return 'Windows';
  if (
    Raw.includes('linux') ||
    Raw.includes('ubuntu') ||
    Raw.includes('debian') ||
    Raw.includes('raspbian')
  ) {
    return 'Linux';
  }
  return null;
}

/**
 * Whether a client cannot take a software update sent from the server because
 * of the platform it runs on. True for Linux: its packages (.deb, .rpm, .zip)
 * cannot replace themselves, so the new package has to be installed on the
 * machine. A client that reported no operating system is not held back by this.
 */
export function IsManualUpdatePlatform(OperatingSystem: unknown): boolean {
  return NormalizeClientPlatform(OperatingSystem) === 'Linux';
}

/** What to do about such a client, as one sentence for the operator. */
export const MANUAL_UPDATE_PLATFORM_MESSAGE =
  'ShowTrak Client cannot update itself on Linux. Download the new package from showtrak.co.uk and install it on the machine.';
