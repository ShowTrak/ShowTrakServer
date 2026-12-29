// Asking a client to start or stop something on its machine, and writing down who
// asked and how it ended: what ./service-control and ./application-control have
// in common.
import { RecordAction } from '../AuditLog/edits';
import { Entity, Line, Value } from '../AuditLog/message';
import { ClientDisplayName } from '../AuditLog/status';
import { AuditStep } from '../Shared/audit-names';

/** The room broadcast with an acknowledgement timeout: see AudioControlIO. */
export interface ControlIO<Event extends string, Request, Reply> {
  to(room: string): {
    timeout(ms: number): {
      emit(
        event: Event,
        request: Request,
        callback: (error: unknown, responses: Reply[]) => void
      ): unknown;
    };
  };
}

interface ControlReply {
  Success: boolean;
  Error: string | null;
}

/** Send a request to a client's room and wait for how it went. Never rejects. */
export async function AskClient<
  Event extends string,
  Request,
  Reply extends ControlReply,
>(Options: {
  io: ControlIO<Event, Request, Reply>;
  Room: string;
  Event: Event;
  Request: Request;
  TimeoutMs: number;
}): Promise<Reply | ControlReply> {
  const Replies = await new Promise<Reply[]>((resolve) => {
    try {
      Options.io
        .to(Options.Room)
        .timeout(Options.TimeoutMs)
        .emit(
          Options.Event,
          Options.Request,
          // One machine can briefly hold two sockets across a reconnect: what the
          // one that is there answered counts, although the other ran out.
          (_Error, Answers) => resolve(Array.isArray(Answers) ? Answers : [])
        );
    } catch {
      resolve([]);
    }
  });
  const Worked = Replies.find((Reply) => Reply && Reply.Success === true);
  if (Worked) return { ...Worked, Error: null };
  if (!Replies.length) return { Success: false, Error: 'The client did not answer in time' };
  const Told = Replies.find((Reply) => Reply && typeof Reply.Error === 'string' && Reply.Error);
  return Told
    ? { ...Told, Success: false }
    : { Success: false, Error: 'The client did not say why' };
}

export type ControlVerb = 'start' | 'stop' | 'force stop' | 'restart';

// "Tried to" for the rest: the client may only have stopped waiting for it.
const DONE: Record<ControlVerb, string> = {
  start: 'Started ',
  stop: 'Stopped ',
  'force stop': 'Force stopped ',
  restart: 'Restarted ',
};

/** One line in the audit log for a request and how it ended: `Failure` is null once it worked. */
export function RecordControl(
  Client: { UUID: string; Nickname: string | null; Hostname: string | null },
  Verb: ControlVerb,
  Name: string,
  Failure: string | null
): Promise<void> {
  return AuditStep(() => {
    const ClientName = ClientDisplayName(Client);
    RecordAction({
      EntityType: 'client',
      EntityID: Client.UUID,
      EntityName: ClientName,
      Summary: Line(
        Failure ? `Tried to ${Verb} ` : DONE[Verb],
        Value(Name),
        ' on ',
        Entity(ClientName)
      ),
      Severity: Failure ? 'error' : 'info',
      Details: Failure ? [Failure] : [],
    });
  });
}
