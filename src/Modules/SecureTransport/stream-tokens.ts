// One-time tokens for the connections a client makes beside its main one: Remote
// Desktop's picture, and file transfers.
//
// The server hands one to a client over its proven main connection; whoever
// presents it on a new connection is that client, for that one session or
// transfer. It is good for one connection and for a short while, is held here only
// as a hash, and never leaves this module otherwise: not in a log, not in the
// audit log, not in an error.
import { createHash, randomBytes, timingSafeEqual } from 'crypto';

/** How long a client has to use one (docs/remote-desktop.md, docs/file-transfer.md). */
export const TOKEN_LIFETIME_MS = 20_000;

const Hash = (Token: string): Buffer => createHash('sha256').update(Token).digest();

export interface TokenStore {
  /** A new token for this session, in place of any it had. */
  Issue(SessionID: string): string;
  /** The session this token is for, once: it is spent by asking. */
  Claim(Token: unknown): string | null;
  Revoke(SessionID: string): void;
  Clear(): void;
}

export function CreateTokenStore(Now: () => number = Date.now): TokenStore {
  const Held = new Map<string, { Hash: Buffer; Expires: number }>();
  return {
    Issue(SessionID) {
      const Token = randomBytes(32).toString('hex');
      Held.set(SessionID, { Hash: Hash(Token), Expires: Now() + TOKEN_LIFETIME_MS });
      return Token;
    },
    Claim(Token) {
      if (typeof Token !== 'string' || !/^[0-9a-f]{64}$/.test(Token)) return null;
      const Presented = Hash(Token);
      let Found: string | null = null;
      // Every one is compared, whole, whether or not one was found already: how
      // long this takes says nothing about how close a guess was.
      for (const [SessionID, Entry] of Held) {
        if (timingSafeEqual(Entry.Hash, Presented)) Found = SessionID;
      }
      if (Found === null) return null;
      const Expired = Now() >= (Held.get(Found)?.Expires ?? 0);
      Held.delete(Found);
      return Expired ? null : Found;
    },
    Revoke(SessionID) {
      Held.delete(SessionID);
    },
    Clear() {
      Held.clear();
    },
  };
}
