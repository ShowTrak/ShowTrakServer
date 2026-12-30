// The files of a client: what a window asks for. The paths are the client's, whose system
// may be another one: it looks at them itself.
import type { FileCarryWish, FileConflicts, FileJobWish, FileRequest } from '@showtrak/protocol';
import { fail } from './primitives';
import type { IPCValidationManager } from './index';

const MAX_PATH = 32_768;
const MAX_NAME = 1024;
const MAX_ITEMS = 10_000;

function Text(value: unknown, MaxLength: number, What: string): string {
  return typeof value === 'string' && value && value.length <= MaxLength && !value.includes('\0')
    ? value
    : fail(`${What} is required`);
}

const Path = (value: unknown) => Text(value, MAX_PATH, 'A path');
const Name = (value: unknown) => Text(value, MAX_NAME, 'A name');

function Some(value: unknown, Each: (Item: unknown) => string): string[] {
  const Items: unknown[] = Array.isArray(value) ? value : [];
  if (!Items.length) fail('Nothing was picked');
  if (Items.length > MAX_ITEMS) fail('That is too much at once');
  return Items.map(Each);
}

const Conflicts = (value: unknown): FileConflicts =>
  value === 'replace' ? 'replace' : 'keep-both';

export default function register(Manager: IPCValidationManager): void {
  Manager.ClientFilePaths = (value) => Some(value, Path);
  Manager.ClientFolder = Path;
  Manager.FileConflicts = Conflicts;

  Manager.FileJobID = (value) =>
    typeof value === 'string' && /^j[0-9a-f]{32}$/.test(value) ? value : fail('That is not a job');

  Manager.FileRequest = (value): FileRequest => {
    const Asked = (value ?? {}) as Record<string, unknown>;
    switch (Asked.Op) {
      case 'places':
        return { Op: 'places' };
      case 'list':
        return {
          Op: 'list',
          Path: Path(Asked.Path),
          ...(typeof Asked.Unless === 'string' ? { Unless: Asked.Unless.slice(0, 64) } : null),
        };
      case 'exists':
        return { Op: 'exists', Folder: Path(Asked.Folder), Names: Some(Asked.Names, Name) };
      case 'make':
        return { Op: 'make', Folder: Path(Asked.Folder), Name: Name(Asked.Name) };
      case 'rename':
        return { Op: 'rename', Path: Path(Asked.Path), Name: Name(Asked.Name) };
      case 'open':
      case 'show':
        return { Op: Asked.Op, Path: Path(Asked.Path) };
      default:
        return fail('That is not a request');
    }
  };

  Manager.FileCarryWish = (value): FileCarryWish => {
    const { From, Paths, Folder, ...Wish } = (value ?? {}) as Record<string, unknown>;
    return {
      From: Manager.UUID(From),
      Paths: Some(Paths, Path),
      Folder: Path(Folder),
      Conflicts: Conflicts(Wish.Conflicts),
      Move: Wish.Move === true,
    };
  };

  Manager.FileJobWish = (value): FileJobWish => {
    const { Action, Paths, Folder, ...Wish } = (value ?? {}) as Record<string, unknown>;
    if (Action === 'delete') {
      return { Action, Paths: Some(Paths, Path), Forever: Wish.Forever === true };
    }
    if (Action !== 'copy' && Action !== 'move') fail('That cannot be done');
    return {
      Action,
      Paths: Some(Paths, Path),
      Folder: Path(Folder),
      Conflicts: Conflicts(Wish.Conflicts),
    };
  };
}
