// Which clients are about to get, or are getting, a newer copy of the scripts.
//
// A client runs a script from the copy it holds, so a run sent before a
// deployment that is due has reached it would use the old settings. The queue
// (./index) asks here before it sends one. main/deployment says what is due; the
// queue says what was sent and what was answered.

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

let OnNoLongerDue: () => void = () => {};

export function SetDeploymentHoldListener(Listener: () => void): void {
  OnNoLongerDue = Listener;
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

/** The client whose latest deployment this answers, or null if it is none. */
export function NoteDeploymentAnswered(RequestID: string): string | null {
  for (const [UUID, Deployment] of Sent) {
    if (Deployment.RequestID !== RequestID) continue;
    Sent.delete(UUID);
    return UUID;
  }
  return null;
}

/** The unanswered deployment sent to this client before `Before`, if there is one. */
export function GetSentDeployment(UUID: string, Before: number): string | null {
  const Deployment = Sent.get(UUID);
  return Deployment && Deployment.SentAt < Before ? Deployment.RequestID : null;
}
