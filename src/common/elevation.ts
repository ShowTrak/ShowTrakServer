// Running something as administrator on a client (a script, or starting and
// stopping a service or an application): what both processes need to agree on. The server decides
// whether it may be sent; the renderer asks the same question to say, before
// anybody presses anything, why it would not be. Compiled into both programs: no
// Node and no DOM here.

import { IsKeyChangeUnaccepted, type KeyChangeSubject } from './key-change';

/**
 * Why a script cannot be run as administrator on a client. The protocol's
 * `ElevationBlockReason` list, spelled out here because this folder imports
 * nothing from either process: a reason added there and not here fails to
 * compile wherever a client's reported state is passed in. And one more that
 * this server works out for itself and no client ever reports: 'key-changed'
 * (see ./key-change).
 */
export type ElevationBlockReason =
  | 'offline'
  | 'client-too-old'
  | 'not-installed'
  | 'unencrypted'
  | 'unsupported'
  | 'start-failed'
  | 'key-changed';

/** The part of a client's reported administrator state this file reads. */
export interface ElevationReport {
  Available: boolean;
  Reason: ElevationBlockReason | null;
}

/** What is known about a client when asking whether it can run as administrator. */
export interface ElevationSubject extends KeyChangeSubject {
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
  if (Reported && Reported.Available) return null;
  // Whatever else it said, or did not say: it is not the client proven.
  if (IsKeyChangeUnaccepted(Client)) return 'key-changed';
  // A client that knows about administrator rights says so as soon as it connects.
  if (!Reported) return 'client-too-old';
  return Reported.Reason || 'unsupported';
}

/** What is asked of a client: it is named in the sentence. */
export type ElevatedTask = 'script' | 'service' | 'application';

const TASKS: Record<ElevatedTask, { Doing: string; ToDo: string }> = {
  script: { Doing: 'Running a script as administrator', ToDo: 'run a script as administrator' },
  service: { Doing: 'Controlling this service', ToDo: 'control this service' },
  application: { Doing: 'Controlling this application', ToDo: 'control this application' },
};

const BLOCK_MESSAGES: Record<ElevationBlockReason, (Task: (typeof TASKS)[ElevatedTask]) => string> =
  {
    offline: () => 'This client is offline.',
    'client-too-old': (Task) => `${Task.Doing} needs ShowTrak Client 3.32.0 or newer.`,
    'not-installed': () =>
      'The administrator helper is not installed on this client. Install it from the ShowTrak Client window on that machine.',
    unencrypted: (Task) =>
      `${Task.Doing} needs an encrypted connection to this client. Set Client Encryption to Preferred or Required in ShowTrak Preferences.`,
    unsupported: (Task) => `This client has no way to ${Task.ToDo}.`,
    'start-failed': () =>
      'The administrator helper is installed on this client, but it did not start. The client keeps trying on its own; its log says why.',
    'key-changed': (Task) =>
      `${Task.Doing} is off for this client: it connected with a different encryption key from the one on record. If the client was reset or reinstalled, accept its new key with Reset Encryption Key on its Info tab in the desktop app.`,
  };

/** A sentence for the operator. */
export function DescribeElevationBlock(
  Reason: ElevationBlockReason,
  Task: ElevatedTask = 'script'
): string {
  return (BLOCK_MESSAGES[Reason] || BLOCK_MESSAGES.unsupported)(TASKS[Task]);
}
