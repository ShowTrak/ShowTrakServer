// Live Terminal sessions and administrator (elevation) availability, as a
// client reports them. Part of the client-agent namespace validation (./index).
import { fail, isPlainObject, normalizeIdentifier } from '../Validation/primitives';
import type {
  ElevationAvailability as ElevationAvailabilityPayload,
  TerminalAvailability as TerminalAvailabilityPayload,
} from '@showtrak/protocol';
import { TERMINAL_MAX_OUTPUT_CHARS } from '../../common/terminal';

// --- Live Terminal ---------------------------------------------------------------

// A session id is chosen by this server and echoed back by the client.
export function TerminalSessionID(value: unknown): string {
  return normalizeIdentifier(value, 'SessionID');
}

const MAX_TERMINAL_SHELLS = 16;
const TERMINAL_UNAVAILABLE_REASONS = new Set(['disabled', 'unencrypted', 'unsupported']);

// What a client says it can offer. Anything unrecognised reads as "nothing".
export function TerminalAvailability(value: unknown): TerminalAvailabilityPayload {
  if (!isPlainObject(value)) fail('TerminalAvailability must be an object');
  const Shells: TerminalAvailabilityPayload['Shells'] = [];
  const Listed = Array.isArray(value.Shells) ? value.Shells.slice(0, MAX_TERMINAL_SHELLS) : [];
  for (const Shell of Listed) {
    if (!isPlainObject(Shell)) continue;
    if (typeof Shell.ID !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(Shell.ID)) {
      continue;
    }
    const Label = typeof Shell.Label === 'string' ? Shell.Label.trim().slice(0, 64) : '';
    if (Shells.some((Known) => Known.ID === Shell.ID)) continue;
    // Only ever a plain true: anything else is an ordinary shell.
    Shells.push(
      Shell.Elevated === true
        ? { ID: Shell.ID, Label: Label || Shell.ID, Elevated: true }
        : { ID: Shell.ID, Label: Label || Shell.ID }
    );
  }
  const Available = value.Available === true && Shells.length > 0;
  const Reason =
    typeof value.Reason === 'string' && TERMINAL_UNAVAILABLE_REASONS.has(value.Reason)
      ? (value.Reason as TerminalAvailabilityPayload['Reason'])
      : null;
  return {
    Available,
    Reason: Available ? null : Reason || 'unsupported',
    Shells: Available ? Shells : [],
  };
}

const ELEVATION_UNAVAILABLE_REASONS = new Set([
  'not-installed',
  'unencrypted',
  'unsupported',
  'start-failed',
]);

// Whether a client can run things as administrator. Anything unrecognised
// reads as "it cannot".
export function ElevationAvailability(value: unknown): ElevationAvailabilityPayload {
  if (!isPlainObject(value)) fail('ElevationAvailability must be an object');
  const Available = value.Available === true;
  const Reason =
    typeof value.Reason === 'string' && ELEVATION_UNAVAILABLE_REASONS.has(value.Reason)
      ? (value.Reason as ElevationAvailabilityPayload['Reason'])
      : null;
  return {
    Available,
    Reason: Available ? null : Reason || 'unsupported',
    // The client itself being an administrator is the only other way.
    Mode: Available ? (value.Mode === 'native' ? 'native' : 'helper') : null,
  };
}

// One batch of a shell's output. Rejected when oversized, never cut: this is a
// stream of terminal control sequences, and half of one corrupts the screen.
export function TerminalOutput(value: unknown): string {
  if (typeof value !== 'string') fail('Terminal output must be a string');
  if (value.length > TERMINAL_MAX_OUTPUT_CHARS) fail('Terminal output is too large');
  return value;
}

export function TerminalExit(value: unknown): {
  ExitCode: number | null;
  Signal: number | null;
  Reason: string | null;
} {
  const Info = isPlainObject(value) ? value : {};
  const Whole = (Candidate: unknown): number | null =>
    typeof Candidate === 'number' && Number.isInteger(Candidate) ? Candidate : null;
  return {
    ExitCode: Whole(Info.ExitCode),
    Signal: Whole(Info.Signal),
    Reason:
      typeof Info.Reason === 'string' && /^[a-z][a-z-]{0,39}$/.test(Info.Reason)
        ? Info.Reason
        : null,
  };
}
