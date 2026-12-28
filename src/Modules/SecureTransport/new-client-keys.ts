// Clients that proved themselves with a first encryption key nobody was waiting for:
// adopted earlier, and with no key on record, while encryption is required. The key
// is taken on trust, and the client shown as having a new one, so that an operator
// can tell whether it is the machine they think it is.
//
// A first key is waited for after an adoption, a replacement or Reset Encryption Key:
// all of them drop the key on record first. Kept until dismissed or until the server
// is closed, whichever show is open; the audit log keeps it for good. Shown on
// the client's entry (NewEncryptionKey).
import type { ClientNewKeyView } from '../../common/key-change';

const Expected = new Set<string>();
const Unseen = new Map<string, ClientNewKeyView>();

export const NewClientKeys = {
  /** The key on record was dropped on purpose: the next first key is no news. */
  Expect(UUID: string): void {
    Expected.add(UUID);
    Unseen.delete(UUID);
  },
  /** A first key was put on record. Whether it was waited for. */
  WasExpected(UUID: string): boolean {
    return Expected.delete(UUID);
  },
  Mark(UUID: string, Key: ClientNewKeyView): void {
    Unseen.set(UUID, Key);
  },
  Get(UUID: string): ClientNewKeyView | null {
    return Unseen.get(UUID) ?? null;
  },
  /** Stop showing it for one client, or for all of them. Returns whose it was. */
  Dismiss(UUID: string | null): string[] {
    const Dismissed = UUID === null ? Array.from(Unseen.keys()) : Unseen.has(UUID) ? [UUID] : [];
    for (const Key of Dismissed) Unseen.delete(Key);
    return Dismissed;
  },
};
