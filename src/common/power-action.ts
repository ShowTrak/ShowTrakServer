// A script that restarts or shuts down the computer it runs on, and a client that is
// offline because of one: what both processes need to agree on. Compiled into both
// programs: no Node and no DOM here.
//
// The server cannot see what a script does, so its author says it (PowerAction in
// Script.json). Like ./key-change, this is not part of the shared protocol, and nothing
// outside this server has to read it.

/** What a script does to the computer. One that leaves it on has no PowerAction at all. */
export type PowerAction = 'Restart' | 'Shutdown';

/** The PowerAction a Script.json or an editor names, or null for one that is not known. */
export function ReadPowerAction(Value: unknown): PowerAction | null {
  return Value === 'Restart' || Value === 'Shutdown' ? Value : null;
}

/** What the script editor shows and saves beside the shared protocol's ScriptEditable. */
export interface PowerActionField {
  powerAction: PowerAction | 'None';
}

/** What this script of the catalog does to the computer, or null when it leaves it on. */
export function PowerActionOf(Script: { Config?: unknown } | null | undefined): PowerAction | null {
  const Config = Script ? (Script.Config as { PowerAction?: unknown } | null | undefined) : null;
  return Config ? ReadPowerAction(Config.PowerAction) : null;
}

/** Set on a client that went offline because of a script, until it is back. */
export interface ExpectedOfflineView {
  Action: PowerAction;
  /** The name of the script. */
  Script: string;
  /** When it went offline. */
  Since: number;
  /** It should have restarted by now, and is not back. Never true of a shutdown. */
  Overdue: boolean;
}

/** The part of a client this file reads. */
export interface ExpectedOfflineSubject {
  Online?: unknown;
  ExpectedOffline?: ExpectedOfflineView | null;
}

/** Whether this client is offline and that is as it should be. */
export function IsExpectedOffline(Client: ExpectedOfflineSubject | null | undefined): boolean {
  return !!Client && !Client.Online && !!Client.ExpectedOffline && !Client.ExpectedOffline.Overdue;
}

/** The word for a client that is offline as expected, or null for any other. */
export function ExpectedOfflineWord(
  Client: ExpectedOfflineSubject | null | undefined
): string | null {
  if (!Client || !IsExpectedOffline(Client)) return null;
  return Client.ExpectedOffline!.Action === 'Restart' ? 'Restarting' : 'Shut Down';
}
