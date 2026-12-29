// What a session's frames say about the link they came over: how late each one is,
// and how much the link carries.
//
// Both come from one comparison. A frame says when it was captured, by the client's
// clock; the difference with when it got here is that clock's error, plus the way
// here, plus the time its bytes took. The quickest frame seen lately stands for a
// link with nothing else on it, so what another one needed more than that is delay;
// and when that other one was larger, it is also what its extra bytes cost.
//
// Pure: it reads no clock, so a test can run any link through it.

// Lately, because the two clocks drift apart.
const BASELINE_MS = 60_000;
// Fewer bytes than this say nothing: they take no time on any link.
const TELLING_BYTES = 2 * 1024;
// Of so many frames that say something, the best one stands for the link. The
// others waited behind something, which is not the link's doing.
const TELLING_FRAMES = 16;

interface Arrival {
  /** Milliseconds from capture to here, by two clocks. */
  Way: number;
  Bytes: number;
}

export interface LinkMeter {
  /** The client said what is coming: a frame follows as soon as it has one. */
  Announced(NowMs: number): void;
  /** A frame is here. Answers how many milliseconds later than the quickest lately. */
  Arrived(TimestampUs: number, NowMs: number, Bytes: number): number;
  /** What the link carries, or null while there is nothing to tell it from. */
  Kbps(): number | null;
  /** It carries this much at the least. Known one frame sooner. */
  AtLeastKbps(): number | null;
}

export function CreateLinkMeter(): LinkMeter {
  const Nothing: Arrival = { Way: Infinity, Bytes: 0 };
  let Least = Nothing;
  let LeastBefore = Nothing;
  let Since = -Infinity;
  let Telling: Arrival[] = [];
  let AnnouncedAt: number | null = null;
  let First: number | null = null;

  const Quickest = () => (LeastBefore.Way < Least.Way ? LeastBefore : Least);

  const Kbps = (): number | null => {
    const Base = Quickest();
    const Seen = Telling.filter((Frame) => Frame.Bytes - Base.Bytes >= TELLING_BYTES).map(
      (Frame) => ((Frame.Bytes - Base.Bytes) * 8) / Math.max(1, Frame.Way - Base.Way)
    );
    return Seen.length ? Math.max(...Seen) : null;
  };

  return {
    Announced(NowMs) {
      AnnouncedAt ??= NowMs;
    },
    Arrived(TimestampUs, NowMs, Bytes) {
      const Frame = { Way: NowMs - TimestampUs / 1000, Bytes };
      // The first one was compressed and sent in the time since it was announced.
      if (First === null && AnnouncedAt !== null) {
        First = Bytes >= TELLING_BYTES ? (Bytes * 8) / Math.max(1, NowMs - AnnouncedAt) : 0;
      }
      if (NowMs - Since >= BASELINE_MS) {
        LeastBefore = Least;
        Least = Frame;
        Since = NowMs;
      } else if (Frame.Way < Least.Way) Least = Frame;
      if (Bytes >= TELLING_BYTES) Telling = [...Telling, Frame].slice(-TELLING_FRAMES);
      return Math.max(0, Frame.Way - Quickest().Way);
    },
    Kbps,
    AtLeastKbps: () => Kbps() ?? (First || null),
  };
}
