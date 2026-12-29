// Remote Desktop: what the operator does with mouse and keyboard, on its way to
// the client. In order, nothing lost but in-between positions of the pointer,
// and never more than about 60 messages a second for moving and scrolling.
//
// A mouse reports up to a thousand positions a second and only the last one
// matters, so moves (and turns of the wheel) wait for the next message and
// become one. A click, a key or text never waits: it goes at once, together
// with whatever was waiting, in front of it.
import type { RemoteDesktopInputEvent } from '@showtrak/protocol';
import {
  REMOTE_DESKTOP_MAX_INPUT_EVENTS,
  REMOTE_DESKTOP_MAX_TEXT_CHARS,
} from '../../../../common/remote-desktop';
import { ShortcutEvents } from './remote-desktop-shortcuts';
import { ButtonChanges, type PicturePoint } from './remote-desktop-geometry';
import {
  ALTGR_WAIT_MS,
  KeyTranslator,
  type KeyPlatform,
  type KeyReading,
} from './remote-desktop-keys';

const MESSAGE_INTERVAL_MS = 1000 / 60;

/** The most that "Paste as Text" types: it is typed key by key on the client. */
export const PASTE_LIMIT_CHARS = 20_000;

/** The clock, so that a test can be in charge of it. */
export interface InputClock {
  Now(): number;
  /** Run something later; answers how to call it off. */
  After(Milliseconds: number, Run: () => void): () => void;
}

const REAL_CLOCK: InputClock = {
  Now: () => performance.now(),
  After: (Milliseconds, Run) => {
    const Timer = setTimeout(Run, Milliseconds);
    return () => clearTimeout(Timer);
  },
};

/** Text in pieces the client accepts, no character cut in two. */
export function SplitText(Text: string, Most = REMOTE_DESKTOP_MAX_TEXT_CHARS): string[] {
  const Parts: string[] = [];
  let From = 0;
  while (From < Text.length) {
    let To = Math.min(Text.length, From + Most);
    const Last = Text.charCodeAt(To - 1);
    if (To < Text.length && Last >= 0xd800 && Last <= 0xdbff && To - From > 1) To -= 1;
    Parts.push(Text.slice(From, To));
    From = To;
  }
  return Parts;
}

export class RemoteDesktopInput {
  private readonly Keys: KeyTranslator;
  private Waiting: RemoteDesktopInputEvent[] = [];
  private LastSent = -Infinity;
  private CancelFlush: (() => void) | null = null;
  private CancelAltGr: (() => void) | null = null;
  /** `MouseEvent.buttons` as last seen, and those of them the client was told of. */
  private Buttons = 0;
  private Sent = new Set<number>();
  private At: { X: number; Y: number } | null = null;

  constructor(
    private readonly Send: (Events: RemoteDesktopInputEvent[]) => void,
    Platform: KeyPlatform,
    private readonly Clock: InputClock = REAL_CLOCK
  ) {
    this.Keys = new KeyTranslator(Platform);
  }

  /**
   * The pointer, from any pointer event: where it is and which buttons are
   * down. A press beside the picture is not a click on the client, but what
   * was pressed on the picture is let go wherever the pointer is by then.
   */
  Pointer(Point: PicturePoint, Buttons: number, Event?: KeyReading): void {
    if (Event) {
      const Stale = this.Keys.LetGoOfStale(Event);
      if (Stale.length) this.Now(Stale);
    }
    const Moved = !this.At || this.At.X !== Point.X || this.At.Y !== Point.Y;
    this.At = { X: Point.X, Y: Point.Y };
    const Changes: RemoteDesktopInputEvent[] = [];
    for (const { Button, Down } of ButtonChanges(this.Buttons, Buttons)) {
      if (Down ? !Point.Inside : !this.Sent.has(Button)) continue;
      if (Down) this.Sent.add(Button);
      else this.Sent.delete(Button);
      Changes.push({ t: 'b', b: Button, d: Down, x: Point.X, y: Point.Y });
    }
    this.Buttons = Buttons;
    if (Changes.length) {
      this.SendHeldBack();
      // The click says where it is: a move to the same place in front of it
      // would say nothing.
      if (this.Waiting[this.Waiting.length - 1]?.t === 'm') this.Waiting.pop();
      this.Now(Changes);
    } else if (Moved) {
      const Last = this.Waiting[this.Waiting.length - 1];
      if (Last?.t === 'm') this.Waiting.pop();
      this.Later({ t: 'm', x: Point.X, y: Point.Y });
    }
  }

  Wheel(DX: number, DY: number): void {
    if (!DX && !DY) return;
    this.SendHeldBack();
    const Last = this.Waiting[this.Waiting.length - 1];
    if (Last?.t === 'w') {
      Last.dx += DX;
      Last.dy += DY;
      return;
    }
    this.Later({ t: 'w', dx: DX, dy: DY });
  }

  KeyDown(Event: KeyReading): void {
    this.AfterKeys(this.Keys.Down(Event));
  }

  KeyUp(Event: KeyReading): void {
    this.AfterKeys(this.Keys.Up(Event));
  }

  /** Text typed as text, whatever the keyboard layouts on either side. */
  Text(Text: string): void {
    const Plain = Text.replace(/\r\n?/g, '\n');
    this.Now(SplitText(Plain).map((s): RemoteDesktopInputEvent => ({ t: 'x', s })));
  }

  /** A combination from the menu, by itself: whatever is held here goes up first. */
  Shortcut(Codes: string): void {
    this.LetGo();
    this.Now(ShortcutEvents(Codes));
  }

  /** Everything held down is let go: the keyboard, the window or control was lost. */
  LetGo(): void {
    this.StopAltGr();
    const Events = this.Keys.LetGo();
    const { X, Y } = this.At ?? { X: 0, Y: 0 };
    for (const Button of this.Sent) Events.push({ t: 'b', b: Button, d: false, x: X, y: Y });
    this.Sent.clear();
    this.Buttons = 0;
    if (Events.length) this.Now(Events);
  }

  /** Nothing is sent after this, and no timer is left. */
  Dispose(): void {
    this.StopAltGr();
    this.CancelFlush?.();
    this.CancelFlush = null;
    this.Waiting = [];
  }

  private AfterKeys(Events: RemoteDesktopInputEvent[]): void {
    this.StopAltGr();
    if (this.Keys.Waiting) {
      this.CancelAltGr = this.Clock.After(ALTGR_WAIT_MS, () => {
        this.CancelAltGr = null;
        this.Now(this.Keys.Release());
      });
    }
    this.Now(Events);
  }

  /** A click or a turn of the wheel says that a Ctrl held back is not half of AltGr. */
  private SendHeldBack(): void {
    if (!this.Keys.Waiting) return;
    this.StopAltGr();
    this.Now(this.Keys.Release());
  }

  private StopAltGr(): void {
    this.CancelAltGr?.();
    this.CancelAltGr = null;
  }

  private Later(Event: RemoteDesktopInputEvent): void {
    this.Waiting.push(Event);
    if (this.CancelFlush) return;
    const Wait = this.LastSent + MESSAGE_INTERVAL_MS - this.Clock.Now();
    if (Wait <= 0) {
      this.Flush();
      return;
    }
    this.CancelFlush = this.Clock.After(Wait, () => {
      this.CancelFlush = null;
      this.Flush();
    });
  }

  private Now(Events: RemoteDesktopInputEvent[]): void {
    if (!Events.length) return;
    this.Waiting.push(...Events);
    this.Flush();
  }

  private Flush(): void {
    this.CancelFlush?.();
    this.CancelFlush = null;
    const Events = this.Waiting;
    if (!Events.length) return;
    this.Waiting = [];
    this.LastSent = this.Clock.Now();
    for (let From = 0; From < Events.length; From += REMOTE_DESKTOP_MAX_INPUT_EVENTS) {
      this.Send(Events.slice(From, From + REMOTE_DESKTOP_MAX_INPUT_EVENTS));
    }
  }
}
