// Remote Desktop: which frames of a session have been dealt with (pure).
//
// The client sends only so many frames ahead of what this window says it has
// drawn or thrown away, so every frame that arrives has to be accounted for:
// one that is forgotten makes the picture slower for good, and enough of them
// stop it. One acknowledgement covers every frame up to its number.

export class FrameLedger {
  private Waiting: { Seq: number; Done: boolean }[] = [];
  private Acknowledged = 0;
  private Dropped = 0;

  /** A frame has arrived. */
  Arrived(Seq: number): void {
    if (Seq <= this.Acknowledged) return;
    this.Waiting.push({ Seq, Done: false });
  }

  /**
   * A frame has been drawn or thrown away. Answers the number to acknowledge and how
   * many were thrown away since the last one, or null when there is nothing new to say:
   * an earlier frame is still being worked on, or this one was accounted for before.
   */
  Settled(Seq: number, Drawn: boolean): { Seq: number; Dropped: number } | null {
    const Entry = this.Waiting.find((Each) => Each.Seq === Seq);
    if (!Entry || Entry.Done) return null;
    Entry.Done = true;
    if (!Drawn) this.Dropped += 1;
    let Reached: number | null = null;
    while (this.Waiting.length && this.Waiting[0]!.Done) Reached = this.Waiting.shift()!.Seq;
    if (Reached === null) return null;
    const { Dropped } = this;
    this.Acknowledged = Reached;
    this.Dropped = 0;
    return { Seq: Reached, Dropped };
  }

  /** The frames that have arrived and are not accounted for yet, oldest first. */
  Unsettled(): number[] {
    return this.Waiting.filter((Entry) => !Entry.Done).map((Entry) => Entry.Seq);
  }
}

/**
 * Decides what happens when the decoder fails: which kind of decoder is tried
 * next, and when to stop trying.
 *
 * The graphics card's decoder is asked for first. One that fails before it has
 * shown anything does not manage this stream on this machine, so the next kind
 * is tried; one that fails later is started again as it was.
 */
export type DecoderKind = 'prefer-hardware' | 'no-preference' | 'prefer-software';

const DECODER_KINDS: readonly DecoderKind[] = [
  'prefer-hardware',
  'no-preference',
  'prefer-software',
];
const FAILURES_ALLOWED = 3;
const FAILURE_WINDOW_MS = 20_000;

export class DecoderChoice {
  private Index = 0;
  private Failures: number[] = [];

  /** The kind to use now, or null once every kind has failed. */
  get Kind(): DecoderKind | null {
    return DECODER_KINDS[this.Index] ?? null;
  }

  Failed(ShownSomething: boolean, Now: number): void {
    this.Failures = this.Failures.filter((At) => Now - At < FAILURE_WINDOW_MS);
    this.Failures.push(Now);
    if (ShownSomething && this.Failures.length < FAILURES_ALLOWED) return;
    this.Failures = [];
    this.Index += 1;
  }
}
