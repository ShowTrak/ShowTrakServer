// File transfers: what a window asks for.
import path from 'path';
import type { FileTransferPurpose, FileTransferWhenDone } from '@showtrak/protocol';
import { fail } from './primitives';
import type { IPCValidationManager } from './index';

const PURPOSES: readonly FileTransferPurpose[] = ['remote-desktop'];
const WHEN_DONE: readonly FileTransferWhenDone[] = ['reveal', 'open', 'nothing'];
/** What is dropped at once. What is in the folders among it is not counted here. */
const MAX_PATHS = 10_000;

const OneOf = <T>(value: unknown, Known: readonly T[], What: string): T =>
  Known.find((Item) => Item === value) ?? fail(`${What} is not known`);

export default function register(Manager: IPCValidationManager): void {
  Manager.FileTransferID = (value) =>
    typeof value === 'string' && /^f[0-9a-f]{32}$/.test(value)
      ? value
      : fail('That is not a file transfer');

  Manager.FileTransferPurpose = (value) => OneOf(value, PURPOSES, 'Purpose');

  Manager.FileTransferWhenDone = (value) => OneOf(value, WHEN_DONE, 'WhenDone');

  Manager.FileTransferPaths = (value) => {
    const Paths: unknown[] = Array.isArray(value) ? value : [];
    if (!Paths.length) fail('Only files and folders can be sent');
    if (Paths.length > MAX_PATHS) fail('Put that many files in a folder first');
    return Paths.map((Path) =>
      typeof Path === 'string' && path.isAbsolute(Path) && !Path.includes('\0')
        ? Path
        : fail('Only files and folders can be sent')
    );
  };
}
