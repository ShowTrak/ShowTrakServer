// Running a script as administrator on a client: what both processes need to
// agree on. The server decides whether a run may be sent; the renderer asks
// the same question to say, before anybody presses anything, why it would not
// be. Compiled into both programs: no Node and no DOM here.

/**
 * Why a script cannot be run as administrator on a client. The same list as
 * the protocol's `ElevationBlockReason`, spelled out here because this folder
 * imports nothing from either process: a reason added there and not here fails
 * to compile wherever a client's reported state is passed in.
 */
export type ElevationBlockReason =
  'offline' | 'client-too-old' | 'not-installed' | 'unencrypted' | 'unsupported' | 'start-failed';

/** The part of a client's reported administrator state this file reads. */
export interface ElevationReport {
  Available: boolean;
  Reason: ElevationBlockReason | null;
}

/** What is known about a client when asking whether it can run as administrator. */
export interface ElevationSubject {
  Online?: boolean | null;
  Integrated?: boolean | null;
  /** What the client reported; null or absent when it never has. */
  Elevation?: ElevationReport | null;
}

/** Why a script cannot be run as administrator on a client right now, or null when it can. */
export function GetElevationBlockReason(
  Client: ElevationSubject | null | undefined
): ElevationBlockReason | null {
  if (!Client || Client.Integrated) return 'client-too-old';
  if (!Client.Online) return 'offline';
  const Reported = Client.Elevation;
  // A client that knows about administrator rights says so as soon as it connects.
  if (!Reported) return 'client-too-old';
  if (Reported.Available) return null;
  return Reported.Reason || 'unsupported';
}

const BLOCK_MESSAGES: Record<ElevationBlockReason, string> = {
  offline: 'This client is offline.',
  'client-too-old': 'Running a script as administrator needs ShowTrak Client 3.32.0 or newer.',
  'not-installed':
    'The administrator helper is not installed on this client. Install it from the ShowTrak Client window on that machine.',
  unencrypted:
    'Running a script as administrator needs an encrypted connection to this client. Set Client Encryption to Preferred or Required in ShowTrak Preferences.',
  unsupported: 'This client has no way to run a script as administrator.',
  'start-failed':
    'The administrator helper is installed on this client, but it did not start. The client keeps trying on its own; its log says why.',
};

/** A sentence for the operator. */
export function DescribeElevationBlock(Reason: ElevationBlockReason): string {
  return BLOCK_MESSAGES[Reason] || BLOCK_MESSAGES.unsupported;
}
