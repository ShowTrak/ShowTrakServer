// A connection that is here as a client with a different encryption key from
// the one on record: what both processes need to agree on. The server keeps the
// record and gives such a connection no Live Terminal and no administrator runs
// until the operator accepts the key (Reset Encryption Key); the renderer says
// so, and why. Compiled into both programs: no Node and no DOM here.
//
// This server adds it to what it shows of a client. It is not part of the
// shared protocol's ClientView, and nothing outside this server has to read it.

/** Set on a client while such a connection is here, null otherwise. */
export interface ClientKeyChangeView {
  /** Where the connections with the different key are connected from. */
  Addresses: string[];
  /**
   * Nothing else is here as this client: no connection whose key is the one on
   * record. False while one is, which is then the client, and the connection
   * with the different key another machine using its ID.
   */
  Alone: boolean;
}

/** The part of a client this file reads. */
export interface KeyChangeSubject {
  EncryptionKeyChange?: { Alone?: boolean | null } | null;
}

/**
 * Whether everything that is here of a client presented a different key from
 * the one on record, so that nothing of it counts for the Live Terminal or for
 * running as administrator until the operator has accepted the new key.
 */
export function IsKeyChangeUnaccepted(Client: KeyChangeSubject | null | undefined): boolean {
  return !!Client && !!Client.EncryptionKeyChange && Client.EncryptionKeyChange.Alone === true;
}
