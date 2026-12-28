// Which clients are about to get, or are getting, a newer copy of the scripts.
//
// A client runs a script from the copy it holds, so a run sent before a
// deployment that is due has reached it would use the old settings. The queue
// (./index) asks here before it sends one. main/deployment says what is due; the
// queue says what was sent and what was answered.
import { CompareLooseVersions } from '@showtrak/protocol/common';
import { DEPLOYMENT_ANSWER_MAX_LENGTH, EXECUTION_ERROR_MAX_LENGTH } from '../Config/constants';

/** The name a script deployment has in the execution list. */
export const DEPLOY_TASK_NAME = 'Deploying Scripts';

/** A deployment that has been decided on, or may be, for these clients. */
export interface ExpectedDeployment {
  /** Only these clients are getting it after all. */
  Narrow(UUIDs: string[]): void;
  /** It is no longer to come. What was sent by then counts as sent. */
  Release(): void;
}

interface Expectation {
  // null: every client. The scripts changed, and who gets them is not decided yet.
  Clients: Set<string> | null;
}

interface SentDeployment {
  RequestID: string;
  SentAt: number;
}

const Expected = new Set<Expectation>();
// The last one sent to each client, until that client answers it. A task that ran
// into its time limit is still here: the client may well be downloading.
const Sent = new Map<string, SentDeployment>();

interface FailedDeployment {
  /** What the client answered. */
  Text: string;
  /** The scripts it did not bring, each with what was said of it. Null: any of them. */
  Scripts: Map<string, string> | null;
}
// The clients whose last deployment failed, and why. They may hold an old version of
// the scripts it did not bring, so none of those runs there until one succeeds. In
// memory only: a client is deployed to when it connects after a restart, if it needs it.
const Failed = new Map<string, FailedDeployment>();

// A client's answer is read for the scripts it names at up to this length
// (SocketValidation.DeploymentAnswer). One that reaches it was cut off there, and what
// was cut off may have named more scripts.
const ANSWER_CUT_AT = DEPLOYMENT_ANSWER_MAX_LENGTH;
// How much of what was said of one script goes into the sentence that refuses its
// run. A script with many files in use is named once for each of them.
const REASON_MAX_LENGTH = 600;
// How ShowTrak Client (3.32.1-beta05 and later) begins what it says of each file or
// script it could not deploy. It goes on to the next file after any of these, joins
// them with "; " and leaves every script it names none of complete and current.
const FAILURE_BEGINS = [
  'Failed to download ',
  'Failed to deploy ',
  'Refusing to deploy ',
  'Not deploying ',
  'Failed to create folder ',
  'Invalid command JSON (Script.json) for ',
];
// Where those name the script. A script ID is a folder name of letters, digits, "_"
// and "-" (ScriptManager), and each of these says where it ends, so "Cues" is never
// read out of "Cues_2".
const SCRIPT_NAMED = new RegExp(
  [
    // "... deploy <ID>/<file>: ...", "Not deploying <ID>/<file>: ..." and "Refusing to
    // deploy <ID>: script ID escapes the scripts directory"
    '(?<=deploy(?:ing)? )[\\w-]+(?=/|: script ID escapes)',
    // "Failed to create folder <folder> for <ID>: ..."
    '(?<= for )[\\w-]+(?=: )',
    // "Failed to download <file> from http://<server>/<ID>/<file>: ..."
    '(?<=://[^/\\s]+/)[\\w-]+(?=/)',
    // "Invalid command JSON (Script.json) for <ID>", with or without " (<why>)"
    '(?<=\\(Script\\.json\\) for )[\\w-]+(?=$| \\()',
  ].join('|'),
  'g'
);

/**
 * The scripts a failed deployment did not bring, read from the client's answer, each
 * with what the client said of it. Null when the text does not tell: it then counts
 * for every script. That is so for anything but a list of the failures above (a lost
 * connection, an error that ended the whole deployment, a text that was cut off, one
 * a later client words differently), and for a file name with "; " in it.
 *
 * A file name may hold anything else, also what reads like another failure, so every
 * part is searched for every way of naming a script: one script too many is then held
 * back, never one too few.
 */
export function ScriptsNotDeployed(Text: string): Map<string, string> | null {
  if (Text.length >= ANSWER_CUT_AT) return null;
  const Said = new Map<string, string[]>();
  for (const Part of Text.split('; ')) {
    const Named = new Set(Part.match(SCRIPT_NAMED));
    if (Named.size === 0 || !FAILURE_BEGINS.some((Start) => Part.startsWith(Start))) return null;
    for (const ID of Named) {
      const Parts = Said.get(ID);
      if (Parts) Parts.push(Part);
      else Said.set(ID, [Part]);
    }
  }
  return new Map(Array.from(Said, ([ID, Parts]) => [ID, Summarise(Parts)]));
}

// What was said of one script, at a length that fits the sentence refusing its run:
// the first of it as it came, and how many more failures there were.
function Summarise(Parts: string[]): string {
  const [First = '', ...More] = Parts;
  let Text = First.length > REASON_MAX_LENGTH ? `${First.slice(0, REASON_MAX_LENGTH)}…` : First;
  let Left = More.length;
  for (const Part of More) {
    if (Text.length + 2 + Part.length > REASON_MAX_LENGTH) break;
    Text += `; ${Part}`;
    Left -= 1;
  }
  return Left > 0 ? `${Text}; and ${Left} more` : Text;
}

// ShowTrak Client before this version cannot fetch a file with "#" or "%" in its name,
// so one such file fails every deployment to it. Its runs go ahead whatever became
// of the deployment, as they did with Server 3.37.0. A version that cannot be read
// counts as older.
const FAILURES_COUNT_FROM = '3.32.1-beta05';

/** The part of a client that says whether its failed deployments count. */
interface DeployedClient {
  UUID: string;
  Version?: string | null;
}

let OnNoLongerDue: () => void = () => {};
let Deploy: (UUID: string) => void = () => {};

export function SetDeploymentHoldListener(Listener: () => void): void {
  OnNoLongerDue = Listener;
}

/** Who sends a deployment that a run asks for (main/deployment). */
export function SetDeploymentRequester(Requester: (UUID: string) => void): void {
  Deploy = Requester;
}

/** Why this client's last deployment failed, or null when it did not. */
export function GetDeploymentFailure(UUID: string): string | null {
  return Failed.get(UUID)?.Text ?? null;
}

/**
 * Why a run of this script may not start on this client: its last deployment failed
 * and did not bring this script. Null when it brought it, or did not fail.
 */
export function DescribeFailedDeployment(Client: DeployedClient, ScriptID: string): string | null {
  const Failure = Failed.get(Client.UUID);
  if (!Failure) return null;
  if (CompareLooseVersions(String(Client.Version || ''), FAILURES_COUNT_FROM) < 0) return null;
  if (!Failure.Scripts)
    return `the latest version of the scripts could not be deployed to this client (${Failure.Text})`;
  const Reason = Failure.Scripts.get(ScriptID);
  return Reason === undefined
    ? null
    : `the latest version of this script could not be deployed to this client (${Reason})`;
}

// A run was asked for. After a failed deployment that did not bring its script, that is
// reason to try once more, unless one is on its way already. Nothing else tries again
// by itself, so a client that keeps failing gets no more of them than there are runs.
export function RetryFailedDeployment(Client: DeployedClient, ScriptID: string): void {
  if (DescribeFailedDeployment(Client, ScriptID) !== null && !IsDeploymentDue(Client.UUID)) {
    Deploy(Client.UUID);
  }
}

export function ExpectDeployment(UUIDs: string[] | null): ExpectedDeployment {
  const Entry: Expectation = { Clients: UUIDs ? new Set(UUIDs) : null };
  Expected.add(Entry);
  return {
    Narrow(Remaining) {
      Entry.Clients = new Set(Remaining);
      OnNoLongerDue();
    },
    Release() {
      if (Expected.delete(Entry)) OnNoLongerDue();
    },
  };
}

export function IsDeploymentDue(UUID: string): boolean {
  if (Sent.has(UUID)) return true;
  for (const { Clients } of Expected) if (!Clients || Clients.has(UUID)) return true;
  return false;
}

// The client asks for the catalog when it gets the request, so one that is sent
// now brings everything that was still to come for this client.
export function NoteDeploymentSent(UUID: string, RequestID: string): void {
  for (const { Clients } of Expected) Clients?.delete(UUID);
  Sent.set(UUID, { RequestID, SentAt: Date.now() });
}

/**
 * The client whose latest deployment this answers, or null if it is none. `Whole` is
 * the answer at the length the scripts are read from: `Err` is what is kept and shown
 * of it, and a text as long as that may have been cut off, which counts for every
 * script when the whole of it is not there to read.
 */
export function NoteDeploymentAnswered(
  RequestID: string,
  Err: unknown,
  Whole?: string | null
): string | null {
  for (const [UUID, Deployment] of Sent) {
    if (Deployment.RequestID !== RequestID) continue;
    Sent.delete(UUID);
    if (Err) {
      const Text = String((Err as Error).message || Err);
      const Read = Whole || (Text.length < EXECUTION_ERROR_MAX_LENGTH ? Text : null);
      Failed.set(UUID, { Text, Scripts: Read === null ? null : ScriptsNotDeployed(Read) });
    } else Failed.delete(UUID);
    return UUID;
  }
  return null;
}

/** The unanswered deployment sent to this client before `Before`, if there is one. */
export function GetSentDeployment(UUID: string, Before: number): string | null {
  const Deployment = Sent.get(UUID);
  return Deployment && Deployment.SentAt < Before ? Deployment.RequestID : null;
}
