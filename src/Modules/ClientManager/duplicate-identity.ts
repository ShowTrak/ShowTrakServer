// Two machines connected as the same client.
//
// A client's identity is worked out from the machine it runs on, and a copy of
// that machine (a cloned disk, a cloned virtual machine) can come up with the
// same one. Both then connect as one client: the server sees one tile, takes
// whichever reported last as its state, and sends every command to both.
//
// What tells that apart from one machine reconnecting is that BOTH connections
// keep reporting. A client has one connection at a time and reports on it
// every second; when it reconnects the old connection falls silent, at most
// with a report or two still on its way. So: two connections for the same
// client that have each gone on reporting while the other did, for longer than
// anything in flight could account for.
//
// Nothing here knows about sockets or clients, so it can be tested on its own.

/** How long two connections must both have been reporting before it counts. */
export const DUPLICATE_OVERLAP_MS = 5000;
/** A connection that has said nothing for this long is not counted any more. */
export const DUPLICATE_SILENCE_MS = 10000;
/** How long a client goes on being shown as duplicated after the last sign of it. */
export const DUPLICATE_HOLD_MS = 30000;

interface Source {
  Address: string;
  FirstAt: number;
  LastAt: number;
}

export interface DuplicateTracker {
  /**
   * A report arrived for `UUID` on connection `ConnectionID` from `Address`.
   * Answers the addresses of the machines connected as that client when there
   * is more than one of them, null otherwise.
   */
  Note(UUID: string, ConnectionID: string, Address: string, Now: number): string[] | null;
  /** A connection closed. */
  Forget(UUID: string, ConnectionID: string): void;
}

export function CreateDuplicateTracker(): DuplicateTracker {
  const Clients = new Map<string, Map<string, Source>>();

  return {
    Note(UUID, ConnectionID, Address, Now) {
      let Sources = Clients.get(UUID);
      if (!Sources) {
        Sources = new Map();
        Clients.set(UUID, Sources);
      }
      const Known = Sources.get(ConnectionID);
      if (Known) {
        Known.LastAt = Now;
        Known.Address = Address;
      } else {
        Sources.set(ConnectionID, { Address, FirstAt: Now, LastAt: Now });
      }
      // The usual case, every second for every client: one connection.
      if (Sources.size < 2) return null;

      for (const [ID, Source] of Sources) {
        if (Now - Source.LastAt > DUPLICATE_SILENCE_MS) Sources.delete(ID);
      }
      const Live = Array.from(Sources.values());
      const Addresses = new Set<string>();
      for (let First = 0; First < Live.length; First += 1) {
        for (let Second = First + 1; Second < Live.length; Second += 1) {
          const A = Live[First]!;
          const B = Live[Second]!;
          // How long both were reporting at once.
          const Overlap = Math.min(A.LastAt, B.LastAt) - Math.max(A.FirstAt, B.FirstAt);
          if (Overlap >= DUPLICATE_OVERLAP_MS) {
            Addresses.add(A.Address);
            Addresses.add(B.Address);
          }
        }
      }
      return Addresses.size > 0 ? Array.from(Addresses).sort() : null;
    },

    Forget(UUID, ConnectionID) {
      const Sources = Clients.get(UUID);
      if (!Sources) return;
      Sources.delete(ConnectionID);
      if (Sources.size === 0) Clients.delete(UUID);
    },
  };
}
