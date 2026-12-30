// Remote Desktop: keys, from what the browser reports to what the client is
// sent (pure). The client replays physical keys (`KeyboardEvent.code`), so its
// own keyboard layout decides what they type.
//
// What makes this more than passing codes along is keeping track of what is
// held. A key whose release never reaches this window (the window lost the
// keyboard, the system took the key for itself) would stay down on the client,
// and a stuck Ctrl or Windows key turns the next letter typed into a command.
import type { RemoteDesktopInputEvent } from '@showtrak/protocol';

export type KeyPlatform = 'mac' | 'windows' | 'linux';

/** The part of a KeyboardEvent this file reads. */
export interface KeyReading {
  code: string;
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  repeat?: boolean;
  timeStamp?: number;
  getModifierState?: (Key: string) => boolean;
}

export function DetectKeyPlatform(UserAgent: string): KeyPlatform {
  if (/Mac/i.test(UserAgent)) return 'mac';
  return /Windows/i.test(UserAgent) ? 'windows' : 'linux';
}

/** The keys that let go of control, as the toolbar shows them. */
export function LetGoLabel(Platform: KeyPlatform): string {
  return Platform === 'mac' ? 'Ctrl+Option+Shift+X' : 'Ctrl+Alt+Shift+X';
}

/** Whether this key press is the operator letting go of control. */
export function IsLetGo(Event: KeyReading): boolean {
  if (!Event.ctrlKey || !Event.shiftKey) return false;
  if (!Event.altKey && !Event.getModifierState?.('AltGraph')) return false;
  return Event.code === 'KeyX' || Event.key.toLowerCase() === 'x';
}

const MODIFIER_CODES: ReadonlyArray<{
  Codes: readonly string[];
  Held: (Event: KeyReading) => boolean;
}> = [
  { Codes: ['ControlLeft', 'ControlRight'], Held: (Event) => Event.ctrlKey },
  { Codes: ['ShiftLeft', 'ShiftRight'], Held: (Event) => Event.shiftKey },
  {
    Codes: ['AltLeft', 'AltRight'],
    Held: (Event) => Event.altKey || !!Event.getModifierState?.('AltGraph'),
  },
  { Codes: ['MetaLeft', 'MetaRight'], Held: (Event) => Event.metaKey },
];
const MODIFIERS = new Set(MODIFIER_CODES.flatMap((Entry) => Entry.Codes));

// Keys that switch the machine itself off, or that belong to this keyboard
// rather than to any computer.
const NEVER_SENT = new Set(['Power', 'Sleep', 'WakeUp', 'Fn', 'FnLock', 'Unidentified']);

// AltGr on Windows arrives as a Ctrl that nobody pressed followed at once by
// the right Alt. A Ctrl is held back this long to see which of the two it is.
export const ALTGR_WAIT_MS = 30;

export class KeyTranslator {
  private readonly Held = new Set<string>();
  /** A Ctrl held back while it may still turn out to be half of AltGr. */
  private HeldBack: { TimeStamp: number } | null = null;

  constructor(private readonly Platform: KeyPlatform) {}

  /** Whether a Ctrl is being held back: call `Release` once ALTGR_WAIT_MS has passed. */
  get Waiting(): boolean {
    return this.HeldBack !== null;
  }

  /** The Ctrl that was held back was a Ctrl after all. */
  Release(): RemoteDesktopInputEvent[] {
    if (!this.HeldBack) return [];
    this.HeldBack = null;
    return this.Press('ControlLeft');
  }

  Down(Event: KeyReading): RemoteDesktopInputEvent[] {
    const { code: Code } = Event;
    if (NEVER_SENT.has(Code)) return [];
    // No physical key behind it (an on-screen keyboard, some input methods):
    // what it types can still be typed.
    if (!Code) return [...Event.key].length === 1 ? [{ t: 'x', s: Event.key }] : [];

    // It went down before the picture had the keyboard: Enter on a menu, say.
    // (With Command held, a Mac's keys are never counted as held.)
    const Tapped = this.Platform === 'mac' && Event.metaKey;
    if (Event.repeat && !this.Held.has(Code) && !Tapped) return [];

    if (this.Platform === 'windows' && Code === 'ControlLeft' && !this.Held.has(Code)) {
      if (!this.HeldBack) this.HeldBack = { TimeStamp: Event.timeStamp ?? 0 };
      return [];
    }
    const Before: RemoteDesktopInputEvent[] = [];
    if (this.HeldBack) {
      const Together =
        Code === 'AltRight' && (Event.timeStamp ?? 0) - this.HeldBack.TimeStamp <= ALTGR_WAIT_MS;
      if (Together) this.HeldBack = null;
      else Before.push(...this.Release());
    }
    Before.push(...this.LetGoOfStale(Event));

    if (this.Platform === 'mac') {
      // Caps Lock is reported as down when it goes on and up when it goes off:
      // each of them is one press of the key.
      if (Code === 'CapsLock') return [...Before, ...this.Tap(Code)];
      // While Command is held macOS never reports another key's release: not that of
      // one that was down before it either.
      if (Code.startsWith('Meta')) Before.push(...this.LetGoOfPlain());
      if (Event.metaKey && !MODIFIERS.has(Code)) return [...Before, ...this.Tap(Code)];
    }
    return [...Before, ...this.Press(Code)];
  }

  Up(Event: KeyReading): RemoteDesktopInputEvent[] {
    const { code: Code } = Event;
    if (!Code || NEVER_SENT.has(Code)) return [];
    if (this.Platform === 'mac' && Code === 'CapsLock') return this.Tap(Code);
    const Before = this.HeldBack ? this.Release() : [];
    if (this.Held.delete(Code)) {
      return [...Before, { t: 'k', c: Code, d: false }, ...this.LetGoOfStale(Event)];
    }
    // Windows reports Print Screen only when it is let go.
    if (Code === 'PrintScreen') return [...Before, ...this.Tap(Code)];
    return [...Before, ...this.LetGoOfStale(Event)];
  }

  /** Every key that is down goes up. */
  LetGo(): RemoteDesktopInputEvent[] {
    this.HeldBack = null;
    const Events = [...this.Held].map((c): RemoteDesktopInputEvent => ({ t: 'k', c, d: false }));
    this.Held.clear();
    return Events;
  }

  /**
   * Modifiers held here that the browser says are not down any more: their
   * release went somewhere else.
   */
  LetGoOfStale(Event: KeyReading): RemoteDesktopInputEvent[] {
    const Events: RemoteDesktopInputEvent[] = [];
    if (!this.Held.size) return Events;
    for (const { Codes, Held } of MODIFIER_CODES) {
      if (Held(Event)) continue;
      for (const Code of Codes) {
        if (Code !== Event.code && this.Held.delete(Code)) {
          Events.push({ t: 'k', c: Code, d: false });
        }
      }
    }
    return Events;
  }

  /** Every key that is down goes up, but for the modifiers. */
  private LetGoOfPlain(): RemoteDesktopInputEvent[] {
    const Plain = [...this.Held].filter((Code) => !MODIFIERS.has(Code));
    for (const Code of Plain) this.Held.delete(Code);
    return Plain.map((c) => ({ t: 'k', c, d: false }));
  }

  private Press(Code: string): RemoteDesktopInputEvent[] {
    this.Held.add(Code);
    return [{ t: 'k', c: Code, d: true }];
  }

  private Tap(Code: string): RemoteDesktopInputEvent[] {
    return [
      { t: 'k', c: Code, d: true },
      { t: 'k', c: Code, d: false },
    ];
  }
}
