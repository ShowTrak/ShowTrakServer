// Remote Desktop, as a client reports it: what it offers, its answers and the
// end of a session on its main connection, and everything its picture source
// says on the stream connection (docs/remote-desktop.md in the shared
// protocol). Part of the client-agent namespace validation (./index).
//
// The pictures themselves are never looked into. They are decoded by the
// operator's window, in Chromium's sandbox.
import { IsRecord } from '@showtrak/protocol/common';
import { fail, isPlainObject, normalizeIdentifier } from '../Validation/primitives';
import type {
  RemoteDesktopAvailability as RemoteDesktopAvailabilityPayload,
  RemoteDesktopControlBlock,
  RemoteDesktopOpenResult as RemoteDesktopOpenResultPayload,
  RemoteDesktopSecureDesktop,
  RemoteDesktopSourceMessage as RemoteDesktopSourceMessagePayload,
  RemoteDesktopStillResult as RemoteDesktopStillResultPayload,
  RemoteDesktopStreamConfig,
  RemoteDesktopUnavailableReason,
} from '@showtrak/protocol';

/** The most one frame may be, header included. */
export const REMOTE_DESKTOP_MAX_FRAME_BYTES = 8 * 1024 * 1024 + 16;
/** The most one text message on the stream connection may be. */
export const REMOTE_DESKTOP_MAX_TEXT_BYTES = 256 * 1024;
/** The most one still may be: a tile is a few kilobytes, a full-size JPEG a few hundred. */
export const REMOTE_DESKTOP_MAX_STILL_BYTES = 2 * 1024 * 1024;

const FRAME_HEADER_BYTES = 16;
const FRAME_KIND_VIDEO = 1;
const FRAME_FLAG_KEY = 1;

const UNAVAILABLE_REASONS = new Set<RemoteDesktopUnavailableReason>([
  'disabled',
  'unencrypted',
  'permission',
  'wayland',
  'unsupported',
]);
const CONTROL_BLOCKS = new Set<RemoteDesktopControlBlock>([
  'view-only',
  'permission',
  'unsupported',
]);
const SECURE_DESKTOP_STATES = new Set<RemoteDesktopSecureDesktop>([
  'available',
  'not-installed',
  'update-needed',
]);

function OneOf<T extends string>(value: unknown, Known: ReadonlySet<T>): T | null {
  return Known.has(value as T) ? (value as T) : null;
}

// A line somebody at the client's end wrote, for the operator to read: no
// control characters in it, and not long.
function ShortText(value: unknown, MaxLength: number): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const Clean = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return Clean ? Clean.slice(0, MaxLength) : null;
}

function Whole(value: unknown, fieldName: string, Min: number, Max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < Min || value > Max) {
    fail(`${fieldName} must be a whole number from ${Min} to ${Max}`);
  }
  return value;
}

// A session id is chosen by this server and echoed back by the client.
export function RemoteDesktopSessionID(value: unknown): string {
  return normalizeIdentifier(value, 'SessionID');
}

// What a client says it can offer. Anything unrecognised reads as "nothing".
export function RemoteDesktopAvailability(value: unknown): RemoteDesktopAvailabilityPayload {
  if (!isPlainObject(value)) fail('RemoteDesktopAvailability must be an object');
  const Available = value.Available === true;
  const Control = Available && value.Control === true;
  return {
    Available,
    Reason: Available ? null : OneOf(value.Reason, UNAVAILABLE_REASONS) || 'unsupported',
    Control,
    ControlReason:
      Available && !Control ? OneOf(value.ControlReason, CONTROL_BLOCKS) || 'unsupported' : null,
    SecureDesktop: OneOf(value.SecureDesktop, SECURE_DESKTOP_STATES),
  };
}

/** How a session ended, as the client told it. */
export function RemoteDesktopExit(value: unknown): { Reason: string; Error: string | null } {
  const Info = isPlainObject(value) ? value : {};
  return {
    Reason:
      typeof Info.Reason === 'string' && /^[a-z][a-z-]{0,39}$/.test(Info.Reason)
        ? Info.Reason
        : 'failed',
    Error: ShortText(Info.Error, 300),
  };
}

/** The answer to `RemoteDesktopOpen`. Never throws: an answer that is none reads as a refusal. */
export function RemoteDesktopOpenResult(value: unknown): RemoteDesktopOpenResultPayload {
  if (isPlainObject(value) && value.Ok === true) return { Ok: true };
  const Error = isPlainObject(value) ? ShortText(value.Error, 300) : null;
  return { Ok: false, Error: Error || 'The client gave no usable answer.' };
}

/** The answer to `RemoteDesktopStill`. Never throws, for the same reason. */
export function RemoteDesktopStillResult(value: unknown): RemoteDesktopStillResultPayload {
  const Unusable = { Ok: false as const, Error: 'The client sent a picture that cannot be used.' };
  if (!isPlainObject(value)) return Unusable;
  if (value.Ok !== true) {
    return { Ok: false, Error: ShortText(value.Error, 300) || 'The client gave no usable answer.' };
  }
  const { Hash, Image, Width, Height } = value;
  if (typeof Hash !== 'string' || !/^[A-Za-z0-9+/=_:.-]{1,128}$/.test(Hash)) return Unusable;
  if (Image === null || Image === undefined) {
    return { Ok: true, Hash, Image: null, Width: 0, Height: 0 };
  }
  if (
    !(Image instanceof Uint8Array) ||
    Image.byteLength > REMOTE_DESKTOP_MAX_STILL_BYTES ||
    // A JPEG, and not something else for the window to make sense of.
    !(Image[0] === 0xff && Image[1] === 0xd8 && Image[2] === 0xff)
  ) {
    return Unusable;
  }
  for (const Size of [Width, Height]) {
    if (typeof Size !== 'number' || !Number.isInteger(Size) || Size < 1 || Size > 8192) {
      return Unusable;
    }
  }
  // A copy of exactly these bytes: what arrived is a view of a larger buffer,
  // and sending that to a window would send all of it.
  return {
    Ok: true,
    Hash,
    Image: new Uint8Array(Image),
    Width: Width as number,
    Height: Height as number,
  };
}

// --- The stream connection ----------------------------------------------------------

function StreamConfig(Message: Record<string, unknown>): RemoteDesktopStreamConfig {
  const { codec } = Message;
  // H.264 and nothing else: this string is handed to the window's decoder.
  if (typeof codec !== 'string' || !/^avc[13]\.[0-9A-Fa-f]{6}$/.test(codec)) {
    fail('config.codec must name an H.264 profile');
  }
  return {
    type: 'config',
    codec,
    width: Whole(Message.width, 'config.width', 2, 8192),
    height: Whole(Message.height, 'config.height', 2, 8192),
    screenWidth: Whole(Message.screenWidth, 'config.screenWidth', 1, 65536),
    screenHeight: Whole(Message.screenHeight, 'config.screenHeight', 1, 65536),
    encoder: ShortText(Message.encoder, 128),
    hardware: typeof Message.hardware === 'boolean' ? Message.hardware : null,
  };
}

function Count(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(`${fieldName} must be a number of at least 0`);
  }
  return Math.min(value, 1_000_000);
}

/**
 * One text message from a client's picture source. Null for a type this server
 * does not know, which is ignored; throws for one that is not what it says.
 */
export function RemoteDesktopSourceMessage(Text: string): RemoteDesktopSourceMessagePayload | null {
  const Message: unknown = JSON.parse(Text);
  if (!IsRecord(Message)) return fail('A stream message must be an object');
  switch (Message.type) {
    case 'config':
      return StreamConfig(Message);
    case 'state':
      if (Message.desktop !== 'normal' && Message.desktop !== 'secure') {
        return fail('state.desktop must be normal or secure');
      }
      return {
        type: 'state',
        desktop: Message.desktop,
        visible: Message.visible === true,
        ...(Message.elevated === true ? { elevated: true } : {}),
      };
    case 'control': {
      const On = Message.on === true;
      return {
        type: 'control',
        on: On,
        reason: On ? null : OneOf(Message.reason, CONTROL_BLOCKS),
      };
    }
    case 'stats':
      return {
        type: 'stats',
        sent: Count(Message.sent, 'stats.sent'),
        skipped: Count(Message.skipped, 'stats.skipped'),
        encodeMs: Count(Message.encodeMs, 'stats.encodeMs'),
      };
    case 'bye': {
      const Exit = RemoteDesktopExit({ Reason: Message.reason, Error: Message.error });
      return { type: 'bye', reason: Exit.Reason, error: Exit.Error };
    }
    default:
      return null;
  }
}

export interface RemoteDesktopFrame {
  Seq: number;
  Key: boolean;
  /** Microseconds, on the client's clock. */
  Timestamp: number;
  Data: Uint8Array<ArrayBuffer>;
}

/**
 * One binary message from a client's picture source. Null for a kind this
 * server does not know, which is ignored; throws for one that is not a frame.
 */
export function RemoteDesktopFrame(Message: Buffer): RemoteDesktopFrame | null {
  if (Message.length > REMOTE_DESKTOP_MAX_FRAME_BYTES) fail('A frame is too large');
  if (Message.length < 1) fail('A frame must have a header');
  if (Message[0] !== FRAME_KIND_VIDEO) return null;
  if (Message.length <= FRAME_HEADER_BYTES) fail('A frame must carry a picture');
  const Micros = Message.readBigUInt64BE(8);
  if (Micros > BigInt(Number.MAX_SAFE_INTEGER)) fail('A frame has an impossible time');
  return {
    Seq: Message.readUInt32BE(4),
    Key: ((Message[1] as number) & FRAME_FLAG_KEY) !== 0,
    Timestamp: Number(Micros),
    // A copy of the picture alone. What arrived can be a view of a buffer that
    // holds other things as well, and all of that would go to the window with it.
    Data: new Uint8Array(Message.subarray(FRAME_HEADER_BYTES)),
  };
}
