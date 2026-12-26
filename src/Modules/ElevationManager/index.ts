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
// is not encrypted, whatever the client itself says.
import type { ClientElevationView, ElevationAvailability } from '@showtrak/protocol';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ClientManager } from '../ClientManager';
import { CreateLogger } from '../Logger';

const Logger = CreateLogger('ElevationManager');

/** The part of a client's socket this module uses. */
export interface ElevationSocket {
  UUID: string;
  Encrypted: boolean;
  Blocked: boolean;
}

// What each client's live connection last said.
const Offers = new Map<string, { Socket: ElevationSocket; Availability: ElevationAvailability }>();

function ToView(UUID: string): ClientElevationView | null {
  const Offer = Offers.get(UUID);
  if (!Offer) return null;
  const { Availability } = Offer;
  // Whatever the client says, nothing runs as administrator over a connection
  // that is not encrypted.
  const Encrypted = Offer.Socket.Encrypted && !Offer.Socket.Blocked;
  const Available = Availability.Available === true && Encrypted;
  return {
    Available,
    Reason: Available ? null : !Encrypted ? 'unencrypted' : Availability.Reason || 'unsupported',
    Mode: Available ? Availability.Mode || 'helper' : null,
  };
}

function PublishView(UUID: string): void {
  ClientManager.SetElevation(UUID, ToView(UUID)).catch((Err: unknown) =>
    Logger.error('Failed to record administrator availability:', Err)
  );
}

// The client list was loaded again: its entries have not heard what the clients
// already connected said.
BroadcastManager.on('ClientListLoaded', () => {
  for (const UUID of Offers.keys()) PublishView(UUID);
});

const Manager = {
  /** A client said whether it can run things as administrator on this connection. */
  SetAvailability(Socket: ElevationSocket, Availability: ElevationAvailability): void {
    Offers.set(Socket.UUID, { Socket, Availability });
    PublishView(Socket.UUID);
  },

  /** A client's connection closed: what it said goes with it. */
  HandleDisconnect(Socket: ElevationSocket): void {
    const Offer = Offers.get(Socket.UUID);
    if (Offer && Offer.Socket === Socket) {
      Offers.delete(Socket.UUID);
      PublishView(Socket.UUID);
    }
  },

  /** What a client's live connection offers, or null when it never said. */
  ViewOf(UUID: string): ClientElevationView | null {
    return ToView(UUID);
  },

  /** For tests. */
  Reset(): void {
    Offers.clear();
  },
};

export { Manager };
