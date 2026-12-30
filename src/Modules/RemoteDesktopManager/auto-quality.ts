// Automatic quality for a Remote Desktop session: which preset the client's
// picture source should use on the link it turns out to have.
//
// It is told once a second what the last second was like, and answers with the
// preset to be in force. Down is quick and up is slow, because being wrong costs
// different things: too much for the link is a picture that lags and a pointer
// that is hard to use, too little is only softer text. What keeps it from going
// back and forth is that a step up which did not hold makes the next try wait
// twice as long.
//
// A picture that hardly changes is no strain on any link, and so proves nothing
// about one. A step up therefore also needs to have seen that the link would bring a
// whole new picture of that preset in reasonable time (KEY_FRAME_BYTES).
//
// A session on a link nobody knows starts with the lightest preset, because its first
// picture is there soonest, and moves on as soon as that picture has shown what the
// link carries: at once on a local network.
//
// Pure: it owns no timer and reads no clock, so a test can run an hour of it.
import type { RemoteDesktopPreset } from '@showtrak/protocol';
import type { LinkMeter } from './link-meter';

/** From the lightest to the best. */
export const PRESET_LADDER = [
  'minimal',
  'low',
  'balanced',
  'sharp',
] as const satisfies readonly RemoteDesktopPreset[];

/**
 * What a whole new picture of a full screen comes to, at the high end: a step to
 * another preset costs one, and so does everything on the screen changing.
 */
const KEY_FRAME_BYTES: Record<RemoteDesktopPreset, number> = {
  minimal: 100_000,
  low: 150_000,
  balanced: 300_000,
  sharp: 500_000,
};
/** The longest such a picture may take for a preset to be moved up to. */
const KEY_FRAME_MS = 3000;
/** The most each preset sends when everything moves (docs/remote-desktop.md), kbit/s. */
const CEILING_KBPS: Record<RemoteDesktopPreset, number> = {
  minimal: 300,
  low: 800,
  balanced: 3000,
  sharp: 8000,
};
/** Where a session starts on a link that is good for it. */
const START_AT_MOST: RemoteDesktopPreset = 'balanced';

function Brings(Preset: RemoteDesktopPreset, Kbps: number): boolean {
  return (KEY_FRAME_BYTES[Preset] * 8) / Kbps <= KEY_FRAME_MS;
}

/** The best preset a test passes, or the lightest when none does. */
function BestThat(Passes: (Preset: RemoteDesktopPreset) => boolean): RemoteDesktopPreset {
  return [...PRESET_LADDER].reverse().find(Passes) ?? 'minimal';
}

/** What to start a session with, by what its link carried last time (null: unknown). */
export function StartPreset(Kbps: number | null): RemoteDesktopPreset {
  if (Kbps === null) return 'minimal';
  if (Brings(START_AT_MOST, Kbps)) return START_AT_MOST;
  return BestThat((Preset) => Brings(Preset, Kbps));
}

/** What one second of a session was like. */
export interface QualitySample {
  /** Milliseconds, on any clock that only goes forward. */
  At: number;
  /** Frames sent, and left out because the link was behind (the source's own count). */
  Sent: number;
  Skipped: number;
  /** How far behind the picture runs: waiting on the way here, and then to be drawn. */
  DelayMs: number;
  /** What arrived, kbit/s. */
  ReceivedKbps: number;
  /** What the link has been seen to carry; null while nothing has shown it. */
  Kbps: number | null;
}

// Behind: this share of the frames left out, or the picture this late.
const BEHIND_SKIPPED = 0.25;
const BEHIND_DELAY_MS = 350;
// Far behind: no second opinion needed.
const FAR_BEHIND_SKIPPED = 0.6;
const FAR_BEHIND_DELAY_MS = 1200;
// Frames are also left out to stay under the preset's own ceiling, which happens
// when much moves. That is what this looks like: the ceiling is reached, and the link
// carries so many times more. A lighter preset would be no help; a better one is.
const CEILING_REACHED = 0.8;
const CEILING_TO_SPARE = 2;
// Seconds in a row that have to be behind before a step down.
const BEHIND_SAMPLES = 2;
// Clear: well under what counts as behind, so that the two do not touch.
const CLEAR_SKIPPED = 0.05;
const CLEAR_DELAY_MS = 150;
// After a change the frames of the old preset are still on their way.
const SETTLE_MS = 2000;
// How long it has to have been clear before a step up, and the most that grows to.
const CLIMB_AFTER_MS = 10_000;
const CLIMB_AFTER_MAX_MS = 160_000;
// And how many seconds in which frames were sent: a picture that stood still says
// nothing about the link.
const CLIMB_SAMPLES = 3;
// How long a session goes on finding out what its link carries. The first picture was
// also waiting for the client's compressor to start, so a small one makes a fast link
// look slow; the first of the next preset does not.
const START_FOR_MS = 5000;
// A step up that has held this long was right, and the next needs no extra wait.
const HELD_MS = 60_000;

export interface AutoQuality {
  Preset(): RemoteDesktopPreset;
  /** The last second. Returns the preset to use from now on. */
  Sample(Sample: QualitySample): RemoteDesktopPreset;
  /** A frame arrived. Only until the link is known does this change anything. */
  Start(Link: Pick<LinkMeter, 'Kbps' | 'AtLeastKbps'>, At: number): RemoteDesktopPreset;
}

export function CreateAutoQuality(
  From: RemoteDesktopPreset,
  At: number,
  Options: { Starting?: boolean } = {}
): AutoQuality {
  let Level = PRESET_LADDER.indexOf(From);
  let Starting = Options.Starting === true && Level < PRESET_LADDER.indexOf(START_AT_MOST);
  let ChangedAt = At;
  let Climbed = false;
  let ClimbAfter = CLIMB_AFTER_MS;
  let Behind = 0;
  let ClearSince: number | null = null;
  let Clear = 0;

  const Move = (To: number, Now: number) => {
    Climbed = To > Level;
    Level = To;
    ChangedAt = Now;
    Behind = 0;
    Clear = 0;
    ClearSince = null;
    Starting = false;
  };
  // The best preset the link carries however much moves. Each step down costs a new
  // picture, so on a link that is far too slow the ones between are left out.
  const Carried = (Kbps: number) =>
    PRESET_LADDER.indexOf(BestThat((Preset) => CEILING_KBPS[Preset] <= Kbps));
  const Current = () => PRESET_LADDER[Level] as RemoteDesktopPreset;

  return {
    Preset: Current,
    Start(Link, Now) {
      if (!Starting) return Current();
      // The first picture may have been quick enough to leave no doubt. Otherwise
      // it takes the next, small one to tell the link from the client's own work,
      // and with an empty screen, until there is something on it.
      const Sure = Link.Kbps();
      const Preset = StartPreset(Sure ?? Link.AtLeastKbps());
      if (Sure === null && Preset !== START_AT_MOST) return Current();
      const To = PRESET_LADDER.indexOf(Preset);
      if (To > Level) {
        Move(To, Now);
        // Not a try that has to prove itself: it was measured.
        Climbed = false;
      }
      Starting = Preset !== START_AT_MOST && Now - At < START_FOR_MS;
      return Current();
    },
    Sample({ At: Now, Sent, Skipped, DelayMs, ReceivedKbps, Kbps }) {
      if (Climbed && Now - ChangedAt >= HELD_MS) {
        Climbed = false;
        ClimbAfter = CLIMB_AFTER_MS;
      }
      // Nothing was sent and nothing left out: the picture stood still.
      const Wanted = Sent + Skipped;
      if (Wanted <= 0) return Current();
      if (Now - ChangedAt < SETTLE_MS) return Current();

      const Ceiling = CEILING_KBPS[Current()];
      const HeldByCeiling =
        ReceivedKbps >= Ceiling * CEILING_REACHED &&
        Kbps !== null &&
        Kbps >= Ceiling * CEILING_TO_SPARE;
      const Share = HeldByCeiling ? 0 : Skipped / Wanted;
      const FarBehind = Share >= FAR_BEHIND_SKIPPED || DelayMs >= FAR_BEHIND_DELAY_MS;
      if (FarBehind || Share >= BEHIND_SKIPPED || DelayMs >= BEHIND_DELAY_MS) {
        Behind += 1;
        Clear = 0;
        ClearSince = null;
        if ((FarBehind || Behind >= BEHIND_SAMPLES) && Level > 0) {
          // It was the last step up that the link could not carry.
          if (Climbed) ClimbAfter = Math.min(CLIMB_AFTER_MAX_MS, ClimbAfter * 2);
          Move(FarBehind && Kbps !== null ? Math.min(Level - 1, Carried(Kbps)) : Level - 1, Now);
        }
        return Current();
      }
      Behind = 0;

      if (Share > CLEAR_SKIPPED || DelayMs > CLEAR_DELAY_MS) {
        // Neither: it is coping, and has nothing to spare.
        Clear = 0;
        ClearSince = null;
        return Current();
      }
      Clear += 1;
      if (ClearSince === null) ClearSince = Now;
      if (
        Level < PRESET_LADDER.length - 1 &&
        Clear >= CLIMB_SAMPLES &&
        Kbps !== null &&
        Brings(PRESET_LADDER[Level + 1] as RemoteDesktopPreset, Kbps) &&
        Now - Math.max(ClearSince, ChangedAt) >= ClimbAfter
      ) {
        Move(Level + 1, Now);
      }
      return Current();
    },
  };
}
