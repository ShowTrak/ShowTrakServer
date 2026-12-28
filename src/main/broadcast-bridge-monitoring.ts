// Broadcast bridge: the monitoring fan-out. The target and starred-action
// lists, and the per-tick MonitoringTargetUpdated push with the de-duplication
// that keeps a tick that would paint the same off the renderers. Wired by
// RegisterBroadcastBridge in ./broadcast-bridge.

import type { MonitoringTargetView } from '@showtrak/protocol';
import { CreateLogger } from '../Modules/Logger';
import { Manager as MonitoringTargetManager } from '../Modules/MonitoringTargetManager';
import { Manager as MonitoringActionFavourites } from '../Modules/MonitoringActionFavourites';
import { Manager as AlertsManager } from '../Modules/AlertsManager';
import { PushToRenderers } from './renderer-bus';
import { hasMainWindow } from './app-window';
import { recordMonitoringHistorySample, syncMonitoringHistoryStore } from './monitoring-history';

const Logger = CreateLogger('Main');

// Loose payload shape of a target as the monitoring events carry it: they are
// delivered via EventEmitter (untyped at emit), so this describes only what is
// read here.
interface BroadcastMonitoringTarget {
  TargetID?: number;
  Checks?: unknown;
  [key: string]: unknown;
}

// Monitoring target fan-out
async function UpdateMonitoringTargetList(): Promise<void> {
  if (!hasMainWindow()) return;
  const [Err, List] = await MonitoringTargetManager.GetAll();
  if (Err) return Logger.error('Failed to fetch monitoring targets:', Err);
  const SafeList = List || [];
  syncMonitoringHistoryStore(SafeList);
  RememberPushedMonitors(SafeList);
  PushToRenderers('SetFullMonitoringTargetList', SafeList);
}

// Starred check actions fan-out. The list changes only when the operator stars
// or unstars one, so there is nothing to de-duplicate here.
async function UpdateMonitoringActionFavouriteList(): Promise<void> {
  if (!hasMainWindow()) return;
  await MonitoringActionFavourites.Init();
  PushToRenderers('SetFullMonitoringActionFavouriteList', MonitoringActionFavourites.GetAll());
}

// --- Monitoring push de-duplication ----------------------------------------
//
// Every target ticks on its own interval and emits MonitoringTargetUpdated each
// time, whether or not anything changed. Three things consume that event, and
// they do NOT want the same cadence:
//
//   - history sampling  - wants every tick; the latency/uptime timeline is
//                         literally a per-tick series, so it must never be
//                         skipped.
//   - alert evaluation  - transition-driven (it compares against the previous
//                         online/degraded state), so an unchanged tick costs a
//                         Map get/set and nothing else. Also cheap to keep.
//   - the renderer push - the expensive one: an IPC send to the desktop window
//                         plus a socket emit to every authed Web UI client,
//                         each followed by a tile re-render.
//
// So only the push is gated, and only when the payload would paint identically
// (or, for latency, near enough; see below). The signature below is the
// renderer-visible projection, less latency, and drops the three fields that
// advance every tick without ever being rendered:
//
//   Timestamp      - no consumer reads it.
//   LastChecked    - read only as a null/non-null "has this ever run" test
//                    (LiveCheckState), so it is folded to a boolean.
//   LastSuccessAt  - only feeds the offline-since counter, which is hidden
//                    while a target is online; the moment one goes offline,
//                    Online flips and that alone forces a push.
//
// Latency (the target's and each check's) is judged apart from the rest. The
// tile shows it rounded to the millisecond ("<1ms" below one), so a reading
// that draws the same is no change at all. One that draws differently but only
// jitters (within MONITORING_LATENCY_JITTER_MS / _FRACTION of what was last
// pushed) waits until MONITORING_LATENCY_REFRESH_MS has passed since the last
// push; a real move, or a reading appearing or going away, pushes at once. A
// raw-value comparison let jitter defeat the gate: nearly every tick of every
// check that reports a latency went to every surface.
//
// The win lands on the targets that were pure waste: anything sitting offline
// (unchanged payload forever), the presence-style checks (sACN, Art-Net, NDI,
// Millumin, MQTT) that report no latency at all, and every healthy check whose
// latency merely jitters.
//
// The SDK's ToPublicMonitor projection is a strict subset of these fields, and
// carries no latency at all, so a suppressed push can never leave an SDK
// consumer stale either.
const MONITORING_LATENCY_REFRESH_MS = 10_000;
const MONITORING_LATENCY_JITTER_MS = 5;
const MONITORING_LATENCY_JITTER_FRACTION = 0.25;

interface PushedMonitoringState {
  // Everything renderable except latency.
  Signature: string;
  // The target's latency, then each check's, as last pushed.
  Latency: unknown[];
  At: number;
}

const LastPushedMonitoringSignature = new Map<number, PushedMonitoringState>();

// Loose shape of the per-check entries read when building the signature.
interface MonitoringCheckSnapshot {
  CheckID?: unknown;
  Name?: unknown;
  Address?: unknown;
  Method?: unknown;
  Settings?: unknown;
  DegradedThresholdMs?: unknown;
  FailureThreshold?: unknown;
  EffectiveFailureThreshold?: unknown;
  ConsecutiveFailures?: unknown;
  Weight?: unknown;
  Online?: unknown;
  Degraded?: unknown;
  LastChecked?: unknown;
  LastLatencyMs?: unknown;
  LastError?: unknown;
}

function BuildMonitoringSignature(Target: BroadcastMonitoringTarget): string {
  const Checks = Array.isArray(Target.Checks) ? (Target.Checks as MonitoringCheckSnapshot[]) : [];
  return JSON.stringify([
    Target.Nickname,
    Target.Interval,
    Target.GroupID,
    Target.Weight,
    Target.Slug,
    Target.FailureThreshold,
    Target.Address,
    Target.Method,
    Target.DegradedThresholdMs,
    Target.Online,
    Target.Degraded,
    Target.LastError,
    Target.CheckCount,
    Target.LastChecked != null,
    // A result-driven widget changes with its data, not only with settings.
    Target.TileWidget,
    Checks.map((Check) => [
      Check && Check.CheckID,
      Check && Check.Name,
      Check && Check.Address,
      Check && Check.Method,
      Check && Check.Settings,
      Check && Check.DegradedThresholdMs,
      Check && Check.FailureThreshold,
      Check && Check.EffectiveFailureThreshold,
      Check && Check.ConsecutiveFailures,
      Check && Check.Weight,
      Check && Check.Online,
      Check && Check.Degraded,
      Check && Check.LastError,
      !!(Check && Check.LastChecked != null),
    ]),
  ]);
}

// The target's latency, then each check's.
function MonitoringLatencies(Target: BroadcastMonitoringTarget): unknown[] {
  const Checks = Array.isArray(Target.Checks) ? (Target.Checks as MonitoringCheckSnapshot[]) : [];
  const Out: unknown[] = [Target.LastLatencyMs];
  for (const Check of Checks) Out.push(Check ? Check.LastLatencyMs : undefined);
  return Out;
}

function PushedStateOf(Target: BroadcastMonitoringTarget): PushedMonitoringState {
  return {
    Signature: BuildMonitoringSignature(Target),
    Latency: MonitoringLatencies(Target),
    At: Date.now(),
  };
}

// A latency as the surfaces draw it: whole milliseconds, "<1ms" below one (the
// tile, list and history modal), "0 ms"/"1 ms" there in the check editor.
function DisplayedLatency(Value: unknown): string {
  if (Value == null) return '';
  const N = Number(Value);
  if (!Number.isFinite(N)) return `?${String(Value)}`;
  return `${N < 1 ? '<' : ''}${Math.round(N)}`;
}

// Whether a latency moved beyond jitter since it was last pushed: a reading
// gained or lost, or a change past MONITORING_LATENCY_JITTER_MS and _FRACTION.
function LatencyMoved(Before: unknown, After: unknown): boolean {
  const A = Before == null ? null : Number(Before);
  const B = After == null ? null : Number(After);
  if (A == null || B == null || !Number.isFinite(A) || !Number.isFinite(B)) {
    return DisplayedLatency(Before) !== DisplayedLatency(After);
  }
  return (
    Math.abs(B - A) >
    Math.max(MONITORING_LATENCY_JITTER_MS, MONITORING_LATENCY_JITTER_FRACTION * Math.abs(A))
  );
}

// Whether this tick must reach the renderers (see the block comment above).
function ShouldPushMonitoringTarget(
  Previous: PushedMonitoringState | undefined,
  Next: PushedMonitoringState
): boolean {
  if (!Previous || Previous.Signature !== Next.Signature) return true;
  if (Previous.Latency.length !== Next.Latency.length) return true;
  let Redrawn = false;
  for (let I = 0; I < Next.Latency.length; I++) {
    const Before = Previous.Latency[I];
    const After = Next.Latency[I];
    if (DisplayedLatency(Before) === DisplayedLatency(After)) continue;
    if (LatencyMoved(Before, After)) return true;
    Redrawn = true;
  }
  // Absolute, so a wall clock stepped backwards cannot hold the refresh off.
  return Redrawn && Math.abs(Next.At - Previous.At) >= MONITORING_LATENCY_REFRESH_MS;
}

// The full list was pushed: what every surface shows now is this list, not what was
// last pushed for each target. In another version of the same show the numbers are the
// same, and a healthy target would otherwise look as if it had been pushed already.
function RememberPushedMonitors(List: readonly MonitoringTargetView[]): void {
  LastPushedMonitoringSignature.clear();
  for (const Target of List) {
    const ID = Number(Target && Target.TargetID);
    if (Number.isFinite(ID)) LastPushedMonitoringSignature.set(ID, PushedStateOf({ ...Target }));
  }
}

async function MonitoringTargetUpdated(Target: BroadcastMonitoringTarget): Promise<void> {
  if (!hasMainWindow()) return;
  recordMonitoringHistorySample(Target);

  const TargetID = Number(Target && Target.TargetID);
  if (Number.isFinite(TargetID)) {
    const Next = PushedStateOf(Target);
    if (ShouldPushMonitoringTarget(LastPushedMonitoringSignature.get(TargetID), Next)) {
      LastPushedMonitoringSignature.set(TargetID, Next);
      PushToRenderers('MonitoringTargetUpdated', Target);
    }
  } else {
    // No usable TargetID to key on; push unconditionally rather than drop it.
    PushToRenderers('MonitoringTargetUpdated', Target);
  }

  AlertsManager.HandleMonitoringTargetUpdated(Target).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleMonitoringTargetUpdated failed', Err)
  );
}

export { UpdateMonitoringTargetList, UpdateMonitoringActionFavouriteList, MonitoringTargetUpdated };
