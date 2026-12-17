// The sample engine under every status timeline in ./monitoring-history: how a
// reading is folded into a series or appended to it, and how a series is read
// from a point in time and trimmed to the retention window. Pure functions over
// one series; the stores that hold them, and so all of the state, stay in
// ./monitoring-history.
import type { HistorySample } from '@showtrak/protocol';

// Readings closer together than this collapse into one: a burst of updates for
// the same event is a single observation.
const DUPLICATE_UPDATE_WINDOW_MS = 900;
// While nothing changes, keep at most one reading per this interval. A ShowTrak
// client heartbeats every second and every heartbeat re-records its status, so
// without this a healthy client stored ~43,000 identical readings over the 12h
// window. The timeline draws one-minute blocks and leaves a block with no
// reading grey, so a steady run still needs a reading in every block; this
// keeps four, while any change of state is still recorded the moment it lands.
const STEADY_STATE_SAMPLE_INTERVAL_MS = 15 * 1000;
// A latency reading only starts a new point when it moves away from the newest
// point's running mean by more than this many ms AND this fraction of it. Below
// that it is jitter: it is averaged into the newest point instead. Recording a
// point for every probe whose latency merely rounded differently grew a
// jittering check by one point per probe (~890 points an hour for a 3 s check,
// ~300 MB of heap for 300 checks over the 12 h window), when the timeline draws
// one-minute blocks that average latency anyway.
const LATENCY_CHANGE_MIN_MS = 5;
const LATENCY_CHANGE_FRACTION = 0.25;

// One entity's series. Points are in recording order, which is time order, so
// reads and the retention sweep can binary-search the window instead of walking
// 12 h of points. `LastCount` is how many readings the newest point stands for,
// so a folded-in latency can keep a running mean (see absorbRepeatSample). Only
// the newest point is ever changed in place.
interface HistorySeries {
  Points: HistorySample[];
  LastCount: number;
}

function normalizeLatency(latencyMs: unknown): number | null {
  // null and '' both coerce to a finite 0, so without this guard they would be
  // stored as "answered in 0ms" rather than "no timing". That is not academic:
  // a check sets LastLatencyMs to null on EVERY failure, so every offline
  // sample would record a zero, and the timeline averages latency per block,
  // dragging the mean toward zero for any block containing an outage, which is
  // precisely the block an operator inspects.
  if (latencyMs == null || latencyMs === '') return null;
  const parsed = Number(latencyMs);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

// Whether two latency readings say the same thing: both absent, or both present
// and within jitter of each other (see LATENCY_CHANGE_MIN_MS). `reference` is the
// newest point's running mean.
function sameLatency(reference: number | null, next: number | null): boolean {
  if (reference == null || next == null) return reference == null && next == null;
  return (
    Math.abs(next - reference) <=
    Math.max(LATENCY_CHANGE_MIN_MS, LATENCY_CHANGE_FRACTION * Math.abs(reference))
  );
}

// Whether `next` repeats what the series already says, so recording it would
// add nothing. Extends the newest reading in place when it does: a quick
// repeat is the same observation, and a steady run keeps its first reading
// fixed and drags its latest forward until the run is due another point. A
// latency that only jitters is averaged into the point it is folded into, so
// each point's latency is the mean of the readings it stands for, which is
// what the timeline's per-minute average then sees.
//
// A change of state (online, degraded, a latency reading gained or lost) always
// appends, however quickly it lands, as does a latency that really moved.
function absorbRepeatSample(series: HistorySeries, next: HistorySample): boolean {
  const samples = series.Points;
  const last = samples.length ? samples[samples.length - 1]! : null;
  if (
    !last ||
    last.online !== next.online ||
    last.degraded !== next.degraded ||
    !sameLatency(last.latencyMs, next.latencyMs)
  ) {
    return false;
  }
  if (next.ts - last.ts >= DUPLICATE_UPDATE_WINDOW_MS) {
    const previous = samples.length > 1 ? samples[samples.length - 2]! : null;
    if (
      !previous ||
      previous.online !== last.online ||
      previous.degraded !== last.degraded ||
      next.ts - previous.ts >= STEADY_STATE_SAMPLE_INTERVAL_MS
    ) {
      return false;
    }
  }
  last.ts = next.ts;
  if (last.latencyMs != null && next.latencyMs != null) {
    const count = Math.max(1, series.LastCount) + 1;
    last.latencyMs += (next.latencyMs - last.latencyMs) / count;
    series.LastCount = count;
  }
  return true;
}

// Record `next` into a series: fold it into the newest point or append it, then
// drop whatever fell out of the window.
function appendSample(series: HistorySeries, next: HistorySample, cutoff: number): void {
  if (!absorbRepeatSample(series, next)) {
    series.Points.push(next);
    series.LastCount = 1;
  }
  const samples = series.Points;
  while (samples.length && samples[0]!.ts < cutoff) samples.shift();
}

// Index of the first point at or after `fromTs`. Points are recorded in time
// order, so this is a binary search rather than a walk over the whole window.
// (A wall-clock step backwards can leave a few points out of order; the worst
// that does is draw them in the wrong minute, it never loses the series.)
function firstIndexAtOrAfter(samples: readonly HistorySample[], fromTs: number): number {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid]!.ts < fromTs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// The points from `fromTs` on, as an array of the reader's own. Only the newest
// point is ever changed in place (see absorbRepeatSample), so that one is copied
// and the rest are shared: a reader's points never move under it.
function readSince(samples: readonly HistorySample[], fromTs: number): HistorySample[] {
  const from = firstIndexAtOrAfter(samples, fromTs);
  if (from >= samples.length) return [];
  const out = samples.slice(from);
  out[out.length - 1] = { ...out[out.length - 1]! };
  return out;
}

// Drop the points that fell out of the window from the front of a series.
// Returns whether anything is left.
function trimSeries(series: HistorySeries, cutoff: number): boolean {
  const samples = series.Points;
  if (samples.length && samples[0]!.ts >= cutoff) return true;
  const from = firstIndexAtOrAfter(samples, cutoff);
  if (from >= samples.length) return false;
  samples.splice(0, from);
  return true;
}

export { normalizeLatency, appendSample, readSince, trimSeries };
export type { HistorySeries };
