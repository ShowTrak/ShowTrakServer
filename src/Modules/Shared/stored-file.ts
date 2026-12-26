// Reading the files this installation keeps beside the show database: who this
// server is, its certificate, its clients' keys, its settings.
//
// None of them can be made again. A file that is there and cannot be read just
// now (a virus scanner or a backup has it open) must never be taken for one that
// is not there, because a missing file is answered by writing a new one, and
// every client that knew this server by the old one is then turned away.
import fs from 'fs';

const READ_ATTEMPTS = 5;
const READ_RETRY_MS = 40;
const UNREADABLE_HOLD_MS = 10_000;

/**
 * Makes a reader for one file. The reader returns the text, or null when there is
 * no such file. A file that cannot be read is tried again for a moment; then the
 * reader throws, and goes on throwing for ten seconds without looking, so that a
 * rush of connections is not held up by each of them trying.
 *
 * OnUnreadable is called once each time that begins.
 */
export function CreateStoredFileReader(
  GetFilePath: () => string,
  OnUnreadable: (FilePath: string, Err: unknown) => void
): () => string | null {
  let UnreadableUntil = 0;
  let Cause: unknown = null;

  return () => {
    const FilePath = GetFilePath();
    if (Date.now() < UnreadableUntil) throw Unreadable(FilePath, Cause);
    for (let Attempt = 1; ; Attempt += 1) {
      try {
        return fs.readFileSync(FilePath, 'utf8');
      } catch (Err) {
        if ((Err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        if (Attempt < READ_ATTEMPTS) {
          // The callers cannot wait for a promise (a certificate is asked for in
          // the middle of accepting a connection), and this is rare and short.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, READ_RETRY_MS);
          continue;
        }
        UnreadableUntil = Date.now() + UNREADABLE_HOLD_MS;
        Cause = Err;
        OnUnreadable(FilePath, Err);
        throw Unreadable(FilePath, Err);
      }
    }
  };
}

function Unreadable(FilePath: string, Cause: unknown): Error {
  return new Error(`This file cannot be read just now: ${FilePath}`, { cause: Cause });
}
