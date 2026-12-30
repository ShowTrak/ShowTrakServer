// What one Remote Desktop session was like, in one line of the log when it ends: how
// soon there was a picture, in which quality, how smooth, how late, and who ended it.
// For the day somebody says that it was slow. Nothing of what was on the screen or
// typed, and nothing for the audit log, which has its own entries (./audit).
//
// It is told a few numbers for every frame, so it only counts: no list grows with the
// length of a session.
import type {
  RemoteDesktopExitPush,
  RemoteDesktopPreset,
  RemoteDesktopQuality,
} from '@showtrak/protocol';
import { REMOTE_DESKTOP_QUALITY_NAMES as NAMES } from '../../common/remote-desktop';
import { FormatDuration } from './audit';

// A delay is counted by its size: to the millisecond up to this many, and everything
// slower in one, which leaves a median right as long as it is below that.
const DELAYS = 2000;

// Who it is that a reason speaks of. The rest is the client's word for it.
const ENDED_BY: Record<string, string> = {
  closed: 'by the operator',
  replaced: 'by the operator, opening it again or another screen',
  'window-closed': 'by the operator, closing the window',
  'client-disconnected': 'because the client disconnected',
  'client-removed': 'by this server, the client was removed',
  'feature-disabled': 'by this server, Remote Desktop was switched off',
  'server-closed': 'by this server, closing',
  disabled: 'by the client, switched off there',
  'ended-on-client': 'by somebody at the client',
  'display-changed': 'by the client, its monitors changed',
  permission: 'by the client, macOS stopped allowing it',
};

export interface Reported {
  UUID: string;
  ClientName: string;
  ScreenNumber: number;
}

export class SessionReport {
  private FirstPictureMs: number | null = null;
  /** How long each quality was in use, in the order they came. */
  private readonly Used = new Map<RemoteDesktopQuality, Map<RemoteDesktopPreset, number>>();
  private Using: { Quality: RemoteDesktopQuality; Preset: RemoteDesktopPreset } | null = null;
  private UsingSince = 0;
  private readonly Delays = new Uint32Array(DELAYS + 1);
  private WorstDelayMs = 0;
  private Frames = 0;
  /** Seconds in which there were any: a picture that stands still has no frame rate. */
  private MovingSeconds = 0;
  private NotSent = 0;
  private NotDrawn = 0;

  /** `AskedAt`: when the operator asked for it, by the clock of every other time here. */
  constructor(private readonly AskedAt: number) {}

  Quality(Quality: RemoteDesktopQuality, Preset: RemoteDesktopPreset, Now: number): void {
    this.CloseQuality(Now);
    this.Using = { Quality, Preset };
    if (!this.Used.has(Quality)) this.Used.set(Quality, new Map());
  }

  /** A frame that the window has dealt with, and how late it was then. */
  Delay(Ms: number): void {
    const At = Math.min(DELAYS, Math.max(0, Math.round(Ms)));
    this.Delays[At] = (this.Delays[At] as number) + 1;
    if (Ms > this.WorstDelayMs) this.WorstDelayMs = Ms;
  }

  /** The window has dealt with so many frames, and thrown some of them away. */
  Settled(Frames: number, Dropped: number, Now: number): void {
    this.NotDrawn += Dropped;
    if (this.FirstPictureMs === null && Frames > Dropped) this.FirstPictureMs = Now - this.AskedAt;
  }

  Second(Frames: number, NotSent: number): void {
    this.Frames += Frames;
    this.NotSent += NotSent;
    if (Frames) this.MovingSeconds += 1;
  }

  /** The line. `Now` is when it ended. */
  Line(Of: Reported, Exit: RemoteDesktopExitPush, Now: number): string {
    this.CloseQuality(Now);
    this.Using = null;
    const Parts = [
      `${Of.ClientName} (${Of.UUID}), screen ${Of.ScreenNumber}`,
      `lasted ${FormatDuration(Now - this.AskedAt)}`,
    ];
    if (this.FirstPictureMs === null) Parts.push('no picture was shown');
    else {
      Parts.push(
        `first picture after ${Math.round(this.FirstPictureMs)} ms`,
        `quality ${this.Qualities()}`,
        this.FrameRate(),
        `delay ${this.Median()} ms median and ${Math.round(this.WorstDelayMs)} ms worst`,
        `${this.NotSent} frames left out by the client and ${this.NotDrawn} by the window`
      );
    }
    const By =
      (Object.hasOwn(ENDED_BY, Exit.Reason) && ENDED_BY[Exit.Reason]) || `(${Exit.Reason})`;
    return `${Parts.join(', ')}. Ended ${By}${Exit.Error ? `: ${Exit.Error}` : ''}`;
  }

  private CloseQuality(Now: number): void {
    if (this.Using) {
      const Presets = this.Used.get(this.Using.Quality);
      const Before = Presets?.get(this.Using.Preset) ?? 0;
      Presets?.set(this.Using.Preset, Before + Now - this.UsingSince);
    }
    this.UsingSince = Now;
  }

  /** "High for 12s, Auto (Very Low for 1s, Medium for 3m 5s)" */
  private Qualities(): string {
    const Parts: string[] = [];
    for (const [Quality, Presets] of this.Used) {
      const Each = [...Presets].map(([Preset, Ms]) => `${NAMES[Preset]} for ${FormatDuration(Ms)}`);
      Parts.push(Quality === 'auto' ? `Auto (${Each.join(', ')})` : Each.join(', '));
    }
    return Parts.join(', ');
  }

  private FrameRate(): string {
    if (!this.MovingSeconds) return 'a picture that stood still';
    return `${(this.Frames / this.MovingSeconds).toFixed(1)} fps while it moved`;
  }

  private Median(): string {
    let Half = this.Delays.reduce((Sum, Count) => Sum + Count, 0) / 2;
    const At = this.Delays.findIndex((Count) => (Half -= Count) <= 0);
    return At >= DELAYS ? `over ${DELAYS}` : String(At);
  }
}
