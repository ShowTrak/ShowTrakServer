// Dropped-frame deltas for the OBS Studio check (see obs-studio.ts): the
// per-check baseline memory and the window a verdict needs.
import type { MonitoringTargetLike } from './types';
import type { ObsConfig } from './_obs-studio-session';
import type { ObsCounters, ObsSnapshot } from './_obs-studio-snapshot';

// Previous-sample memory for dropped-frame deltas. Bounded so a server that
// probes many short-lived targets cannot grow it without limit.
const MAX_REMEMBERED_TARGETS = 256;

// Each counter keeps its own baseline sample. A verdict needs a real window:
// at least MIN_DROP_WINDOW_MS since the baseline AND at least MIN_DROP_FRAMES
// new frames. Until both hold the OLD baseline is kept and no verdict is given,
// so a short window, two probes moments apart (a manual run just before a
// tick), can never turn 1 skipped frame in 2 into "50%".
//
// Baselines are keyed per CHECK (the check instance passed to Run carries its
// CheckID), so two checks on the same OBS with different settings, which the
// target runs together, never measure against each other's sample. A probe
// with no check id (the editor's test run) falls back to address:port.

export const MIN_DROP_WINDOW_MS = 5000;
export const MIN_DROP_FRAMES = 60;

interface DropSample {
  Skipped: number;
  Total: number;
  At: number;
}

export interface DropBaseline {
  Network: DropSample | null;
  Encoding: DropSample | null;
  Rendering: DropSample | null;
}

export const Baselines = new Map<string, DropBaseline>();

// Swappable clock so tests can step past the minimum window without waiting.
let Clock: () => number = () => Date.now();
export function SetClock(Fn: (() => number) | null): void {
  Clock = Fn || (() => Date.now());
}

export function CountersOf(Snapshot: ObsSnapshot): ObsCounters {
  return {
    StreamActive: Snapshot.Stream ? Snapshot.Stream.Active : null,
    StreamSkipped: Snapshot.Stream ? Snapshot.Stream.SkippedFrames : null,
    StreamTotal: Snapshot.Stream ? Snapshot.Stream.TotalFrames : null,
    EncodeSkipped: Snapshot.Stats ? Snapshot.Stats.OutputSkippedFrames : null,
    EncodeTotal: Snapshot.Stats ? Snapshot.Stats.OutputTotalFrames : null,
    RenderSkipped: Snapshot.Stats ? Snapshot.Stats.RenderSkippedFrames : null,
    RenderTotal: Snapshot.Stats ? Snapshot.Stats.RenderTotalFrames : null,
  };
}

export interface DropDelta {
  Skipped: number;
  Total: number;
  Percent: number;
  WindowMs: number;
}

export interface DropDeltas {
  Network: DropDelta | null;
  Encoding: DropDelta | null;
  Rendering: DropDelta | null;
}

// One counter's step: the delta (if the window qualifies) and the baseline to
// keep for next time.
function StepCounter(
  Prev: DropSample | null,
  Skipped: number | null,
  Total: number | null,
  Now: number
): { Delta: DropDelta | null; Next: DropSample | null } {
  if (Skipped == null || Total == null) return { Delta: null, Next: null };
  const Fresh: DropSample = { Skipped, Total, At: Now };
  // First sample, or a counter going backwards (OBS / the output restarted):
  // start a new baseline here.
  if (!Prev || Total < Prev.Total || Skipped < Prev.Skipped) return { Delta: null, Next: Fresh };
  const Frames = Total - Prev.Total;
  const WindowMs = Now - Prev.At;
  if (WindowMs < MIN_DROP_WINDOW_MS || Frames < MIN_DROP_FRAMES) return { Delta: null, Next: Prev };
  const Dropped = Skipped - Prev.Skipped;
  return {
    Delta: { Skipped: Dropped, Total: Frames, Percent: (Dropped / Frames) * 100, WindowMs },
    Next: Fresh,
  };
}

// Advance a check's baseline with a new sample. Pure; exported for tests.
export function AdvanceDropBaseline(
  Prev: DropBaseline | null,
  Cur: ObsCounters,
  Now: number
): { Deltas: DropDeltas; Next: DropBaseline } {
  // The stream counters belong to one stream session; while no stream is live
  // there is nothing to compare and the baseline is dropped.
  const Network =
    Cur.StreamActive === true
      ? StepCounter(Prev ? Prev.Network : null, Cur.StreamSkipped, Cur.StreamTotal, Now)
      : { Delta: null, Next: null };
  const Encoding = StepCounter(
    Prev ? Prev.Encoding : null,
    Cur.EncodeSkipped,
    Cur.EncodeTotal,
    Now
  );
  const Rendering = StepCounter(
    Prev ? Prev.Rendering : null,
    Cur.RenderSkipped,
    Cur.RenderTotal,
    Now
  );
  return {
    Deltas: { Network: Network.Delta, Encoding: Encoding.Delta, Rendering: Rendering.Delta },
    Next: { Network: Network.Next, Encoding: Encoding.Next, Rendering: Rendering.Next },
  };
}

function CheckIdOf(Target: MonitoringTargetLike): number | null {
  const Raw = Target ? (Target as { CheckID?: unknown }).CheckID : null;
  return typeof Raw === 'number' && Number.isInteger(Raw) && Raw > 0 ? Raw : null;
}

export function BaselineKey(Target: MonitoringTargetLike, Config: ObsConfig): string {
  const CheckID = CheckIdOf(Target);
  return CheckID != null ? `check:${CheckID}` : `addr:${Config.Address}:${Config.Port}`;
}

function RememberBaseline(Key: string, Baseline: DropBaseline): void {
  Baselines.delete(Key); // re-insert so the Map's order is least-recent first
  Baselines.set(Key, Baseline);
  while (Baselines.size > MAX_REMEMBERED_TARGETS) {
    const Oldest = Baselines.keys().next();
    if (Oldest.done) break;
    Baselines.delete(Oldest.value);
  }
}

export function ResetBaselines(): void {
  Baselines.clear();
}

// The registry caches a probe result by Address + Settings. Run's result now
// also depends on the check's own baseline, so the check id joins the key and
// two identical checks each keep their own window.
export function GetRunCacheKeyExtra(Target: MonitoringTargetLike): unknown {
  return CheckIdOf(Target);
}

// Step a check's baseline with one probe's counters and remember the result;
// returns the deltas to judge.
export function StepDropBaseline(Key: string, Snap: ObsSnapshot): DropDeltas {
  const Step = AdvanceDropBaseline(Baselines.get(Key) || null, CountersOf(Snap), Clock());
  RememberBaseline(Key, Step.Next);
  return Step.Deltas;
}
