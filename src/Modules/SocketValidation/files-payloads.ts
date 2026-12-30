// The files of a client, as it reports them (file-browser.d.ts in the shared protocol).
// Part of the client-agent namespace validation (./index).
import type {
  FileDrive,
  FileDriveKind,
  FileEntry,
  FileFailure,
  FileJobProgress as FileJobProgressPayload,
  FileJobStartResult as FileJobStartResultPayload,
  FilePlace,
  FilePlaceKind,
  FilePlatform,
  FileRefusal,
  FileReply as FileReplyPayload,
  FileRequest,
} from '@showtrak/protocol';
import { fail, isPlainObject } from '../Validation/primitives';
import { Count, Problems, Text } from './file-transfer-payloads';

const MAX_PATH = 32_768;
const MAX_NAME = 1024;
const MAX_PLACES = 200;
const MAX_NAMES = 10_000;

const FAILURES: readonly FileFailure[] = ['denied', 'missing', 'exists', 'failed'];
const PLATFORMS: readonly FilePlatform[] = ['windows', 'macos', 'linux'];
const DRIVES: readonly FileDriveKind[] = ['fixed', 'removable', 'network', 'optical'];
const PLACES: readonly FilePlaceKind[] = [
  'home',
  'desktop',
  'documents',
  'downloads',
  'pictures',
  'music',
  'videos',
];

const List = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const IsText = (value: unknown, MaxLength: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MaxLength;
const Size = (value: unknown): number | null => (typeof value === 'number' ? Count(value) : null);

function PathOf(value: unknown): string {
  return IsText(value, MAX_PATH) ? value : fail('A path is missing');
}

function Refusal(value: Record<string, unknown>): FileRefusal {
  return {
    Ok: false,
    Code: FAILURES.find((Known) => Known === value.Code) ?? 'failed',
    Error: Text(value.Error, 300, 'The client refused'),
  };
}

// There can be thousands, so each is only looked at and not made again. One that is not
// an entry is left out.
function IsEntry(value: unknown): value is FileEntry {
  return (
    Array.isArray(value) &&
    IsText(value[0], MAX_NAME) &&
    (value[1] === 'd' || value[1] === 'f') &&
    typeof value[2] === 'number' &&
    typeof value[3] === 'number' &&
    typeof value[4] === 'string' &&
    value[4].length <= 16
  );
}

function Drive(value: unknown): FileDrive[] {
  if (!isPlainObject(value) || !IsText(value.Path, MAX_PATH)) return [];
  return [
    {
      Kind: DRIVES.find((Known) => Known === value.Kind) ?? 'fixed',
      Name: Text(value.Name, 200, value.Path),
      Path: value.Path,
      Total: Size(value.Total),
      Free: Size(value.Free),
    },
  ];
}

function Place(value: unknown): FilePlace[] {
  if (!isPlainObject(value) || !IsText(value.Path, MAX_PATH)) return [];
  const Kind = PLACES.find((Known) => Known === value.Kind);
  return Kind ? [{ Kind, Name: Text(value.Name, 200, Kind), Path: value.Path }] : [];
}

/** The answer to a request, which has to be one to what was asked. */
export function FileReply(Request: FileRequest, value: unknown): FileReplyPayload {
  if (!isPlainObject(value)) fail('That is not an answer');
  if (value.Ok !== true) return Refusal(value);
  switch (Request.Op) {
    case 'places':
      return {
        Ok: true,
        Platform: PLATFORMS.find((Known) => Known === value.Platform) ?? 'linux',
        Folders: List(value.Folders).slice(0, MAX_PLACES).flatMap(Place),
        Drives: List(value.Drives).slice(0, MAX_PLACES).flatMap(Drive),
      };
    case 'list':
      return {
        Ok: true,
        Path: PathOf(value.Path),
        Separator: value.Separator === '\\' ? '\\' : '/',
        Stamp: IsText(value.Stamp, 64) ? value.Stamp : '',
        ...(value.Same === true ? { Same: true as const } : null),
        Entries: List(value.Entries).filter(IsEntry),
        Next: Count(value.Next) || null,
        Writable: value.Writable === true,
        Free: Size(value.Free),
      };
    case 'exists':
      return {
        Ok: true,
        Names: List(value.Names)
          .slice(0, MAX_NAMES)
          .filter((Name) => IsText(Name, MAX_NAME)),
      };
    default:
      return { Ok: true, Path: PathOf(value.Path) };
  }
}

export function FileJobStartResult(value: unknown): FileJobStartResultPayload {
  if (!isPlainObject(value)) return Refusal({});
  return value.Ok === true ? { Ok: true } : Refusal(value);
}

export function FileJobProgress(value: unknown): FileJobProgressPayload {
  if (!isPlainObject(value) || !IsText(value.JobID, 64)) fail('That is not a job');
  const Total = isPlainObject(value.Total) ? value.Total : {};
  const State = value.State === 'done' || value.State === 'failed' ? value.State : 'running';
  const NotBinned = List(value.NotBinned)
    .slice(0, MAX_NAMES)
    .filter((Path) => IsText(Path, MAX_PATH));
  return {
    JobID: value.JobID,
    State,
    Total: {
      Files: Count(Total.Files),
      Folders: Count(Total.Folders),
      Bytes: Count(Total.Bytes),
    },
    DoneBytes: Count(value.DoneBytes),
    DoneFiles: Count(value.DoneFiles),
    Failed: Count(value.Failed),
    Problems: Problems(value.Problems),
    ...(NotBinned.length ? { NotBinned } : null),
    ...(value.Cancelled === true ? { Cancelled: true as const } : null),
    Error: State === 'failed' ? Text(value.Error, 300, 'It could not be done') : null,
  };
}
