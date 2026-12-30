// Remote Desktop: the viewer's side of control - asked for, granted or not, and given
// back. The view (remote-desktop-view.ts) decides when and says what became of it; this
// keeps what belongs to it together, so that leaving control leaves nothing behind.
import type { RemoteDesktopControlBlock, RemoteDesktopInputEvent } from '@showtrak/protocol';
import { CaptureInput } from './remote-desktop-capture';
import { RemoteDesktopInput } from './remote-desktop-input';
import type { KeyPlatform } from './remote-desktop-keys';
import type { ViewerParts } from './remote-desktop-markup';
import type { RemoteDesktopControlState } from './remote-desktop-model';
import { KeepSystemKeys } from './remote-desktop-page';

const ANSWER_MS = 6000;

export interface ControlHooks {
  Send(Events: RemoteDesktopInputEvent[]): void;
  /** The operator pressed the keys for it. */
  OnLetGo(): void;
  OnNoAnswer(): void;
}

export class RemoteDesktopControl {
  State: RemoteDesktopControlState = 'off';
  /** Kept from the monitor shown before, and asked for again once this one is there. */
  Carried = false;
  /** Why it was refused when it was asked for. */
  Refused: RemoteDesktopControlBlock | null = null;
  /** Mouse and keyboard on their way to the client; null while they are not. */
  Input: RemoteDesktopInput | null = null;
  private Release: (() => void) | null = null;
  private Timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly Parts: ViewerParts,
    private readonly Platform: KeyPlatform,
    private readonly Hooks: ControlHooks
  ) {}

  /** The next session is another monitor of the same client: control goes on there. */
  Carry(): void {
    this.State = 'asked';
    this.Carried = true;
  }

  /** The client has been asked, or is about to be. */
  Await(): void {
    this.State = 'asked';
    this.Timer = setTimeout(() => this.Hooks.OnNoAnswer(), ANSWER_MS);
  }

  /** The client answered yes: mouse and keyboard are its own from here on. */
  Take(): void {
    this.StopTimer();
    this.State = 'on';
    this.Refused = null;
    this.Input = new RemoteDesktopInput((Events) => this.Hooks.Send(Events), this.Platform);
    this.Release = CaptureInput({
      Stage: this.Parts.Stage,
      Overlay: this.Parts.Overlay,
      PictureBox: () => {
        const { left, top, width, height } = this.Parts.Frame.getBoundingClientRect();
        return { X: left, Y: top, Width: width, Height: height };
      },
      Input: this.Input,
      OnLetGo: this.Hooks.OnLetGo,
    });
    // An arrow key that chose the monitor may be followed by another.
    if (!this.Parts.Screens.contains(document.activeElement)) {
      this.Parts.Stage.focus({ preventScroll: true });
    }
    this.KeepSystemKeys();
  }

  /** Hand back mouse and keyboard, everything held down let go first. */
  Leave(): void {
    this.StopTimer();
    this.State = 'off';
    this.Carried = false;
    this.Detach();
    this.KeepSystemKeys();
  }

  /** The same, while control itself goes on (in another window). */
  Detach(): void {
    this.Release?.();
    this.Release = null;
    this.Input = null;
  }

  KeepSystemKeys(): void {
    KeepSystemKeys(this.State === 'on' && document.fullscreenElement === this.Parts.Root);
  }

  private StopTimer(): void {
    if (this.Timer) clearTimeout(this.Timer);
    this.Timer = null;
  }
}
