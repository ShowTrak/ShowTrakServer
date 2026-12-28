// Sending alerts to a chat channel (Discord, Slack, Teams, Telegram).
//
// A chat service refuses messages (HTTP 429) when too many come in a short time: a
// switch that dies takes thirty clients with it, and most of those alerts would be
// lost. So the alerts for one channel that come within WindowMs go out as one message,
// or as few as the service's limits allow, and a message that is refused is sent again
// after the time the service asks for. One channel has one message on its way at a
// time; what comes meanwhile goes into the next.
import type { AlertActionResult } from './types';
import type { RequestJsonResult } from './_http-shared';
import { InOutboundSlot } from './_outbound-slots';

/** An object, so that a test need not wait as long. */
export const Timing = {
  WindowMs: 2000,
  // When the service does not say how long to wait.
  RetryMs: 5000,
};
const MAX_SENDS = 4;
// A service that asks for more than this is not waited for.
const MAX_RETRY_WAIT_MS = 2 * 60 * 1000;

/** What one message of a service can hold. */
export interface MessageLimits<Part> {
  MaxParts: number;
  MaxSize: number;
  SizeOf(Part: Part): number;
}

interface Waiting {
  Part: unknown;
  Settle(Result: AlertActionResult): void;
}
const Channels = new Map<string, Waiting[]>();

/**
 * Send one alert, as `Part`, with whatever else is for the same `Channel`. `Post` sends
 * a message made of the parts it is given; one key always comes with the same `Post`
 * and `Limits`. Answers how the message this alert was in fared.
 */
export function SendToChannel<Part>(
  Channel: string,
  Part: Part,
  Limits: MessageLimits<Part>,
  Post: (Parts: Part[]) => Promise<RequestJsonResult>
): Promise<AlertActionResult> {
  return new Promise((Settle) => {
    const Queue = Channels.get(Channel);
    if (Queue) {
      Queue.push({ Part, Settle });
      return;
    }
    Channels.set(Channel, [{ Part, Settle }]);
    void SendAll(Channel, Limits, Post);
  });
}

async function SendAll<Part>(
  Channel: string,
  Limits: MessageLimits<Part>,
  Post: (Parts: Part[]) => Promise<RequestJsonResult>
): Promise<void> {
  const Queue = Channels.get(Channel) || [];
  while (Queue.length > 0) {
    await Wait(Timing.WindowMs);
    for (const Message of SplitIntoMessages(Queue.splice(0), Limits)) {
      const Result = await PostUntilAccepted(() => Post(Message.map((W) => W.Part as Part)));
      for (const { Settle } of Message) Settle(Result);
    }
  }
  Channels.delete(Channel);
}

function SplitIntoMessages<Part>(All: Waiting[], Limits: MessageLimits<Part>): Waiting[][] {
  const Messages: Waiting[][] = [];
  let Size = 0;
  for (const Entry of All) {
    const Added = Limits.SizeOf(Entry.Part as Part);
    const Last = Messages[Messages.length - 1];
    if (Last && Last.length < Limits.MaxParts && Size + Added <= Limits.MaxSize) {
      Last.push(Entry);
      Size += Added;
    } else {
      Messages.push([Entry]);
      Size = Added;
    }
  }
  return Messages;
}

async function PostUntilAccepted(
  Post: () => Promise<RequestJsonResult>
): Promise<AlertActionResult> {
  try {
    for (let Sends = 1; ; Sends += 1) {
      const Response = await InOutboundSlot(Post);
      const { Success, StatusCode } = Response;
      if (Success) return { Success, StatusCode };
      if (StatusCode !== 429) {
        return { Success, Error: Response.Error || `Request failed (${StatusCode})` };
      }
      const Asked = RetryAfterMs(Response) ?? Timing.RetryMs;
      if (Sends >= MAX_SENDS || Asked > MAX_RETRY_WAIT_MS) {
        return { Success, Error: 'The service refused the message: too many messages (HTTP 429)' };
      }
      await Wait(Asked);
    }
  } catch (Err) {
    return { Success: false, Error: (Err as Error).message || String(Err) };
  }
}

// How long the service asks to wait: in the body (Discord `retry_after`, Telegram
// `parameters.retry_after`) or in the Retry-After header (all of them), in seconds.
function RetryAfterMs({ BodyText, RetryAfter }: RequestJsonResult): number | null {
  let Seconds: unknown;
  try {
    const Body = JSON.parse(BodyText || '') as {
      retry_after?: unknown;
      parameters?: { retry_after?: unknown };
    } | null;
    Seconds = Body?.retry_after ?? Body?.parameters?.retry_after;
  } catch {
    /* intentional: not every service answers in JSON */
  }
  const Asked = Number(Seconds ?? (RetryAfter || NaN));
  return Number.isFinite(Asked) && Asked >= 0 ? Math.ceil(Asked * 1000) : null;
}

function Wait(Ms: number): Promise<void> {
  return new Promise((Resolve) => setTimeout(Resolve, Ms));
}
