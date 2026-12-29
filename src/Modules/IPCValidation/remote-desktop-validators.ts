// Remote Desktop: what a window asks for and what it sends on to a client's
// mouse and keyboard.
//
// Input events are rebuilt field by field. One that is not what it says is left out
// and the rest go on: refusing the lot would lose the release of a key that is
// already down.
import type {
  RemoteDesktopInputEvent,
  RemoteDesktopQuality,
  RemoteDesktopWallRequest,
} from '@showtrak/protocol';
import {
  REMOTE_DESKTOP_MAX_INPUT_EVENTS,
  REMOTE_DESKTOP_MAX_INTERVAL_SECONDS,
  REMOTE_DESKTOP_MAX_TEXT_CHARS,
  REMOTE_DESKTOP_MAX_TILES,
  REMOTE_DESKTOP_MIN_INTERVAL_SECONDS,
} from '../../common/remote-desktop';
import { fail, isPlainObject } from './primitives';
import type { IPCValidationManager } from './index';

const QUALITIES = new Set<string>([
  'auto',
  'sharp',
  'balanced',
  'low',
  'minimal',
] satisfies RemoteDesktopQuality[]);

// Notches in one event. A flick of a trackpad stays far below this.
const MAX_WHEEL = 100;

function IsQuality(value: unknown): value is RemoteDesktopQuality {
  return typeof value === 'string' && QUALITIES.has(value);
}

function Fraction(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(1, Math.max(0, value));
}

function Notches(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(MAX_WHEEL, Math.max(-MAX_WHEEL, value));
}

function ScreenNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 64) {
    fail('ScreenNumber must be a whole number from 1 to 64');
  }
  return value;
}

function InputEvent(value: unknown): RemoteDesktopInputEvent | null {
  if (!isPlainObject(value)) return null;
  switch (value.t) {
    case 'm':
    case 'b': {
      const x = Fraction(value.x);
      const y = Fraction(value.y);
      if (x === null || y === null) return null;
      if (value.t === 'm') return { t: 'm', x, y };
      const { b, d } = value;
      if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b > 4) return null;
      return typeof d === 'boolean' ? { t: 'b', b, d, x, y } : null;
    }
    case 'w': {
      const dx = Notches(value.dx);
      const dy = Notches(value.dy);
      return dx === null || dy === null || (!dx && !dy) ? null : { t: 'w', dx, dy };
    }
    case 'k': {
      const { c, d } = value;
      if (typeof c !== 'string' || !/^[A-Z][A-Za-z0-9]{0,31}$/.test(c)) return null;
      return typeof d === 'boolean' ? { t: 'k', c, d } : null;
    }
    case 'x': {
      const { s } = value;
      if (typeof s !== 'string' || s.length > REMOTE_DESKTOP_MAX_TEXT_CHARS) return null;
      // Half of a character pair cannot be written as text at the other end, and
      // would cost it the whole message; a zero byte ends a string there.
      const Text = s
        .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
        .replaceAll('\0', '');
      return Text ? { t: 'x', s: Text } : null;
    }
    default:
      return null;
  }
}

export = function registerRemoteDesktopValidators(Manager: IPCValidationManager): void {
  Manager.RemoteDesktopOpenOptions = (value: unknown) => {
    if (value === null || value === undefined) return { ScreenNumber: null, Quality: null };
    if (!isPlainObject(value)) fail('Remote Desktop options must be an object');
    const { Quality } = value;
    if (Quality !== null && Quality !== undefined && !IsQuality(Quality)) {
      fail('Quality is not one of the presets');
    }
    return { ScreenNumber: ScreenNumberOrNull(value.ScreenNumber), Quality: Quality ?? null };
  };

  Manager.RemoteDesktopQuality = (value: unknown) => (IsQuality(value) ? value : null);

  Manager.RemoteDesktopInput = (value: unknown) => {
    if (!Array.isArray(value)) return [];
    const Events: RemoteDesktopInputEvent[] = [];
    const Count = Math.min(value.length, REMOTE_DESKTOP_MAX_INPUT_EVENTS);
    for (let Index = 0; Index < Count; Index++) {
      const Event = InputEvent((value as unknown[])[Index]);
      if (Event) Events.push(Event);
    }
    return Events;
  };

  Manager.RemoteDesktopWall = (value: unknown) => {
    if (value === null || value === undefined) return null;
    if (!isPlainObject(value)) fail('The wall must be an object');
    const Wanted: Record<keyof RemoteDesktopWallRequest, unknown> = {
      Tiles: value.Tiles,
      IntervalSeconds: value.IntervalSeconds,
      MaxWidth: value.MaxWidth,
      MaxHeight: value.MaxHeight,
    };
    if (!Array.isArray(Wanted.Tiles)) fail('Tiles must be a list');
    if (Wanted.Tiles.length > REMOTE_DESKTOP_MAX_TILES) {
      fail(`The wall shows at most ${REMOTE_DESKTOP_MAX_TILES} screens`);
    }
    const Tiles = (Wanted.Tiles as unknown[]).map((Tile) => {
      if (!isPlainObject(Tile)) fail('Each tile must be an object');
      return { UUID: Manager.UUID(Tile.UUID), ScreenNumber: ScreenNumberOrNull(Tile.ScreenNumber) };
    });
    const Seconds = Number(Wanted.IntervalSeconds);
    if (!Number.isFinite(Seconds)) fail('IntervalSeconds must be a number');
    const Pixels = (Side: unknown, fieldName: string) => {
      const Size = Math.round(Number(Side));
      if (!Number.isFinite(Size) || Size < 1) fail(`${fieldName} must be a number of pixels`);
      // A tile, not a screen: the live session is there for that.
      return Math.min(1280, Math.max(64, Size));
    };
    return {
      Tiles,
      IntervalMs: Math.round(
        1000 *
          Math.min(
            REMOTE_DESKTOP_MAX_INTERVAL_SECONDS,
            Math.max(REMOTE_DESKTOP_MIN_INTERVAL_SECONDS, Seconds)
          )
      ),
      MaxWidth: Pixels(Wanted.MaxWidth, 'MaxWidth'),
      MaxHeight: Pixels(Wanted.MaxHeight, 'MaxHeight'),
    };
  };
};
