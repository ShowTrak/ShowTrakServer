// Noticing a client that refuses this server's certificate.
//
// A client that has pinned a server's certificate never talks to anything
// else at that address, in TLS or in plain HTTP: it starts a TLS connection,
// sees a certificate that is not the one it trusts, and hangs up. It cannot
// tell the server why, so from here it only looks offline. That happens when
// a server machine is replaced without its identity being brought across, or
// when this server sits at an address another server's clients were adopted
// on.
//
// What the server can see is the hanging up (see ./listener). One abandoned
// connection means little: a browser pointed at the port does the same. The
// same address doing it again and again, while a client known to live at that
// address is not connected, is that client refusing this server, and the
// operator is told so on the client itself.
//
// Pure: the clock is passed in, and nothing here knows what a client is.

/** How many abandoned connections from one address make a refusal... */
export const REFUSAL_THRESHOLD = 2;
/** ...when they come within this long of each other. */
export const REFUSAL_WINDOW_MS = 2 * 60 * 1000;
/**
 * How long after the last one the address still counts as refusing. A client
 * that is turned off, or that was reset and now connects, stops being shown as
 * refusing by itself.
 */
export const REFUSAL_HOLD_MS = 2 * 60 * 1000;
// Addresses remembered at once. Only ones clients are known at are asked
// about, so the rest is whatever else pokes at the port: the oldest go first.
const MAX_ADDRESSES = 512;

/** An address as clients are recorded under: IPv4 without the `::ffff:` mapping. */
export function NormaliseAddress(Address: unknown): string {
  const Text = typeof Address === 'string' ? Address.trim().toLowerCase() : '';
  return Text.startsWith('::ffff:') && Text.includes('.') ? Text.slice(7) : Text;
}

export function CreateRefusalTracker() {
  const Seen = new Map<string, { Count: number; First: number; Last: number }>();

  return {
    /**
     * An abandoned connection from this address. True when that makes it
     * (or keeps it) an address that is refusing this server.
     */
    Note(Address: string, Now: number): boolean {
      const Key = NormaliseAddress(Address);
      if (!Key) return false;
      const Before = Seen.get(Key);
      const Entry =
        Before && Now - Before.Last <= REFUSAL_WINDOW_MS
          ? { Count: Before.Count + 1, First: Before.First, Last: Now }
          : { Count: 1, First: Now, Last: Now };
      // Re-inserted, so the map stays in order of last use.
      Seen.delete(Key);
      Seen.set(Key, Entry);
      if (Seen.size > MAX_ADDRESSES) {
        const Oldest = Seen.keys().next().value;
        if (Oldest !== undefined) Seen.delete(Oldest);
      }
      return Entry.Count >= REFUSAL_THRESHOLD;
    },

    /** Whether the address is refusing this server as of now. */
    IsRefusing(Address: string, Now: number): boolean {
      const Entry = Seen.get(NormaliseAddress(Address));
      return !!Entry && Entry.Count >= REFUSAL_THRESHOLD && Now - Entry.Last <= REFUSAL_HOLD_MS;
    },

    /** The address has connected properly: whatever it did before is over. */
    Forget(Address: string): void {
      Seen.delete(NormaliseAddress(Address));
    },
  };
}
