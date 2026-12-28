// At most this many requests to other machines are in flight at once; the rest wait
// their turn, first come first served. Alerts do not wait on one another (see
// AlertsManager), so a burst (the settle sweep raising every client that was
// already offline at start-up) would otherwise open a connection per alert per
// webhook at the same moment.
const MAX_OUTBOUND_IN_FLIGHT = 16;
let OutboundInFlight = 0;
const OutboundQueue: Array<() => void> = [];

function AcquireOutboundSlot(): Promise<void> {
  if (OutboundInFlight < MAX_OUTBOUND_IN_FLIGHT) {
    OutboundInFlight += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => OutboundQueue.push(resolve));
}

// Hand the slot straight to the next waiter, so a new arrival can never slip in
// between and push the count over the limit.
function ReleaseOutboundSlot(): void {
  const Next = OutboundQueue.shift();
  if (Next) Next();
  else OutboundInFlight -= 1;
}

export async function InOutboundSlot<T>(Work: () => Promise<T> | T): Promise<T> {
  await AcquireOutboundSlot();
  try {
    return await Work();
  } finally {
    ReleaseOutboundSlot();
  }
}
