// File transfers, as a client reports them: what it takes part in, its answer when it is
// asked, and what it says came of one (docs/file-transfer.md in the shared protocol).
// Part of the client-agent namespace validation (./index).
import { fail, isPlainObject } from '../Validation/primitives';
import type {
  FileTransferAvailability as FileTransferAvailabilityPayload,
  FileTransferDirection,
  FileTransferFailure,
  FileTransferProblem,
  FileTransferPurpose,
  FileTransferResult as FileTransferResultPayload,
  FileTransferStartResult as FileTransferStartResultPayload,
} from '@showtrak/protocol';

const PURPOSES: readonly FileTransferPurpose[] = ['remote-desktop', 'files'];
const DIRECTIONS: readonly FileTransferDirection[] = ['to-client', 'to-server'];
const FAILURES: readonly FileTransferFailure[] = [
  'space',
  'cancelled',
  'lost',
  'refused',
  'failed',
];
const MAX_PROBLEMS = 20;

// Written at the client's end, for the operator to read: on one line, and not long.
export function Text(value: unknown, MaxLength: number, Otherwise: string): string {
  if (typeof value !== 'string') return Otherwise;
  return (
    value
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, MaxLength) || Otherwise
  );
}

export const Count = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

// Anything unrecognised is left out: a newer client may offer more than this server knows.
export function FileTransferAvailability(value: unknown): FileTransferAvailabilityPayload {
  if (!isPlainObject(value)) fail('FileTransferAvailability must be an object');
  const Said: unknown[] = Array.isArray(value.Offers) ? value.Offers : [];
  const Offers: FileTransferAvailabilityPayload['Offers'] = [];
  for (const Purpose of PURPOSES) {
    const Offer = Said.find((Entry) => isPlainObject(Entry) && Entry.Purpose === Purpose);
    if (!isPlainObject(Offer) || !Array.isArray(Offer.Directions)) continue;
    const Given: unknown[] = Offer.Directions;
    Offers.push({
      Purpose,
      Directions: DIRECTIONS.filter((Direction) => Given.includes(Direction)),
    });
  }
  return {
    ...(value.Disabled === true ? { Disabled: true as const } : null),
    ...(value.Browse === true ? { Browse: true as const } : null),
    Offers,
  };
}

export function FileTransferStartResult(value: unknown): FileTransferStartResultPayload {
  if (isPlainObject(value) && value.Ok === true) return { Ok: true };
  const Refusal = isPlainObject(value) ? value : {};
  return {
    Ok: false,
    Error: Text(Refusal.Error, 300, 'The client refused.'),
    Final: Refusal.Final === true,
  };
}

export function Problems(value: unknown): FileTransferProblem[] {
  const Said: unknown[] = Array.isArray(value) ? value : [];
  return Said.slice(0, MAX_PROBLEMS)
    .filter(isPlainObject)
    .map(({ Path, Error }) => ({
      Path: Text(Path, 500, '?'),
      Error: Text(Error, 300, 'It could not be transferred'),
    }));
}

export function FileTransferResult(value: unknown): FileTransferResultPayload {
  const Said = isPlainObject(value) ? value : {};
  return {
    Files: Count(Said.Files),
    Folders: Count(Said.Folders),
    Bytes: Count(Said.Bytes),
    Failed: Count(Said.Failed),
    Problems: Problems(Said.Problems),
  };
}

export function FileTransferEnd(
  Code: unknown,
  Error: unknown
): { Code: FileTransferFailure; Error: string } {
  return {
    Code: FAILURES.find((Known) => Known === Code) ?? 'failed',
    Error: Text(Error, 300, 'The transfer failed'),
  };
}
