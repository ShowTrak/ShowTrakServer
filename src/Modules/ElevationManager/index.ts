// ElevationManager
// - Keeps what each client's live connection said about running things as
//   administrator (its administrator helper, or the client itself being one),
//   and shows it on the client.
//
// The script queue reads it when a script set to run as administrator is about
// to be sent (ScriptExecutionManager): a client that cannot is never sent the
// run, and the operator is told why.
//
// Like the Live Terminal, nothing is asked of a client over a connection that
// is not encrypted, or not proven to be the client's (the key it presented is
// the one on record for it), whatever the client itself says.
import type { ClientElevationView, ElevationAvailability } from '@showtrak/protocol';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ClientManager } from '../ClientManager';
import { CreateLogger } from '../Logger';

const Logger = CreateLogger('ElevationManager');

/** The part of a client's socket this module uses. */
export interface ElevationSocket {
  UUID: string;
  /** Encrypted, with the key on record for this client (see Server/client-namespace-context). */
  Proven: boolean;
  Blocked: boolean;
}

interface Offer {
  Socket: ElevationSocket;
  Availability: ElevationAvailability;
}

// What each client's live connection last said: a proven one, which is what
// counts.
const Offers = new Map<string, Offer>();
// And what a connection that is not proven said (a plain one, or one with a
// different key from the one on record). Kept apart, so that it can neither
// take over what a proven connection said nor withdraw it; it is only shown, as
// not available, while no proven connection has spoken.
const UnprovenOffers = new Map<string, Offer>();

function ToView(UUID: string): ClientElevationView | null {
  const Offer = Offers.get(UUID) || UnprovenOffers.get(UUID);
  if (!Offer) return null;
  const { Availability } = Offer;
  // Whatever the client says, nothing runs as administrator over a connection
  // that is not encrypted, or not proven to be the client's. Clients and the
  // other apps know that as 'unencrypted'; this server's own wording tells the
  // two apart (see common/key-change).
  const Proven = Offer.Socket.Proven && !Offer.Socket.Blocked;
  const Available = Availability.Available === true && Proven;
  return {
    Available,
    Reason: Available ? null : !Proven ? 'unencrypted' : Availability.Reason || 'unsupported',
    Mode: Available ? Availability.Mode || 'helper' : null,
  };
}

function PublishView(UUID: string): void {
  ClientManager.SetElevation(UUID, ToView(UUID)).catch((Err: unknown) =>
    Logger.error('Failed to record administrator availability:', Err)
  );
}

// The client list was loaded again: its entries have not heard what the clients
// already connected said. Sent once each client is shown as online again, or this would
// announce it as gone.
BroadcastManager.on('ClientConnectionsRestored', () => {
  for (const UUID of new Set([...Offers.keys(), ...UnprovenOffers.keys()])) PublishView(UUID);
});

const Manager = {
  /** A client said whether it can run things as administrator on this connection. */
  SetAvailability(Socket: ElevationSocket, Availability: ElevationAvailability): void {
    (Socket.Proven ? Offers : UnprovenOffers).set(Socket.UUID, { Socket, Availability });
    PublishView(Socket.UUID);
  },

  /** A client's connection closed: what it said goes with it. */
  HandleDisconnect(Socket: ElevationSocket): void {
    let Said = false;
    for (const Held of [Offers, UnprovenOffers]) {
      if (Held.get(Socket.UUID)?.Socket !== Socket) continue;
      Held.delete(Socket.UUID);
      Said = true;
    }
    if (Said) PublishView(Socket.UUID);
  },

  /** What a client's live connection offers, or null when it never said. */
  ViewOf(UUID: string): ClientElevationView | null {
    return ToView(UUID);
  },

  /** For tests. */
  Reset(): void {
    Offers.clear();
    UnprovenOffers.clear();
  },
};

export { Manager };
