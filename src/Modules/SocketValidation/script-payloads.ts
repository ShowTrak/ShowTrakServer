// Integrated actions and script execution: action catalogs, integrated event
// states and feedback, acks, request ids, console output, errors and progress.
// Part of the client-agent namespace validation (./index).
import type { LaunchScriptFailedPayload } from '@showtrak/protocol';
import {
  fail,
  isPlainObject,
  normalizeBoundedArray,
  normalizeFiniteNumber,
  normalizeIdentifier,
  normalizeNonEmptyString,
  normalizeOptionalString,
} from '../Validation/primitives';
import {
  DEPLOYMENT_ANSWER_MAX_LENGTH,
  EXECUTION_ERROR_MAX_LENGTH,
  INTEGRATED_EVENT_MAX_FEEDBACK_LENGTH,
} from '../Config/constants';

const MAX_INTEGRATED_ACTIONS = 256;

// Integrated action catalogs are normalized again by
// ClientManager.SetIntegratedActions; here we only enforce the container
// shape and cap so a hostile payload cannot blow up memory first.
export function RegisterActions(value: unknown): unknown[] {
  return normalizeBoundedArray(value, 'RegisterActions', { maxItems: MAX_INTEGRATED_ACTIONS });
}

export function IntegratedState(state: unknown, message: unknown): [string, string | null] {
  if (typeof state !== 'string') fail('State must be a string');
  return [
    state.trim().slice(0, 32),
    normalizeOptionalString(message, 'Message', { maxLength: 512 }),
  ];
}

// Progress line for an in-flight integrated event. Over-long messages are
// trimmed to the cap rather than rejected: a chatty handler should not have its
// event torn down over a status string.
export function IntegratedEventFeedback(value: unknown): string {
  if (typeof value !== 'string') fail('Message must be a string');
  const Trimmed = value.trim();
  if (!Trimmed) fail('Message cannot be empty');
  return Trimmed.slice(0, INTEGRATED_EVENT_MAX_FEEDBACK_LENGTH);
}

// The acknowledgement function a client passed with a request. Its payload type
// is whatever the server replies with, so the caller names it.
export function Ack<Payload = unknown>(
  value: unknown,
  eventName: string
): (payload: Payload) => void {
  if (typeof value !== 'function') fail(`${eventName} requires an ack callback`);
  return value as (payload: Payload) => void;
}

// Execution request ids are server-generated UUIDs echoed back by the client.
export function RequestID(value: unknown): string {
  return normalizeIdentifier(value, 'RequestID');
}

// A batch of console output from a running script. Bounded on both axes: the
// number of chunks and each chunk's text. A chunk that is too long is cut, not
// rejected, so a script that prints one enormous line still shows its start.
const MAX_OUTPUT_CHUNKS = 256;
const MAX_OUTPUT_CHUNK_LENGTH = 32 * 1024;
export function ExecutionOutput(
  chunks: unknown,
  truncated: unknown
): [Array<{ Stream: 'stdout' | 'stderr'; Text: string }>, boolean] {
  if (!Array.isArray(chunks)) fail('Output chunks must be an array');
  if (chunks.length > MAX_OUTPUT_CHUNKS) fail(`Too many output chunks (max ${MAX_OUTPUT_CHUNKS})`);
  const out: Array<{ Stream: 'stdout' | 'stderr'; Text: string }> = [];
  for (const chunk of chunks) {
    if (!isPlainObject(chunk)) fail('Output chunk must be an object');
    const Stream =
      chunk.Stream === 'stderr' ? 'stderr' : chunk.Stream === 'stdout' ? 'stdout' : null;
    if (!Stream) fail('Output chunk Stream must be stdout or stderr');
    if (typeof chunk.Text !== 'string') fail('Output chunk Text must be a string');
    if (!chunk.Text) continue;
    out.push({ Stream, Text: chunk.Text.slice(0, MAX_OUTPUT_CHUNK_LENGTH) });
  }
  return [out, truncated === true];
}

function ErrorText(value: unknown, MaxLength: number): string | null {
  if (value === null || value === undefined || value === false) return null;
  if (typeof value === 'string') return value.slice(0, MaxLength);
  if (value instanceof Error) return String(value.message || value).slice(0, MaxLength);
  fail('Error must be a string or null');
}

/** What a client says of a task that failed, as it is kept and shown. */
export function ExecutionError(value: unknown): string | null {
  return ErrorText(value, EXECUTION_ERROR_MAX_LENGTH);
}

/**
 * The same answer at the length the scripts a deployment did not bring are read from
 * (ScriptExecutionManager/deployment-hold). Not for keeping or showing.
 */
export function DeploymentAnswer(value: unknown): string | null {
  return ErrorText(value, DEPLOYMENT_ANSWER_MAX_LENGTH);
}

// A client's run-on-launch script that could not be started.
export function LaunchScriptFailed(value: unknown): LaunchScriptFailedPayload {
  if (!isPlainObject(value)) fail('LaunchScriptFailed must be an object');
  return {
    ScriptID: normalizeNonEmptyString(value.ScriptID, 'ScriptID', { maxLength: 128 }),
    Error: ExecutionError(value.Error) || 'The script could not be started.',
  };
}

export function ExecutionProgress(progress: unknown, statusText: unknown): [number, string | null] {
  const n = normalizeFiniteNumber(progress, 'Progress');
  return [
    Math.max(0, Math.min(100, n)),
    normalizeOptionalString(statusText, 'StatusText', { maxLength: 512 }),
  ];
}
