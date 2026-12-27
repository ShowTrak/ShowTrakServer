// The key and lifetime a probe result is cached under in the MonitoringMethods
// registry's (./index) run cache.
import type { MonitoringMethod, MonitoringResult, MonitoringTargetLike } from './types';

// Results handed out by the registry's run cache. Each is a fresh object per
// probe, so two callers holding the same one were answered by the same probe.
const ProbeResults = new WeakSet<object>();

export function MarkProbeResult(Result: MonitoringResult): MonitoringResult {
  if (!Result || typeof Result !== 'object') return Result;
  const Own = { ...Result };
  ProbeResults.add(Own);
  return Own;
}

export function IsSharedProbe(Result: unknown): boolean {
  return !!Result && typeof Result === 'object' && ProbeResults.has(Result);
}

export function stableStringify(Value: unknown): string {
  if (Value == null) return 'null';
  if (typeof Value !== 'object') return JSON.stringify(Value);
  if (Array.isArray(Value)) {
    return `[${Value.map((Item) => stableStringify(Item)).join(',')}]`;
  }
  const Obj = Value as Record<string, unknown>;
  const Keys = Object.keys(Obj).sort();
  return `{${Keys.map((Key) => `${JSON.stringify(Key)}:${stableStringify(Obj[Key])}`).join(',')}}`;
}

export function getMethodRunCacheKey(
  ID: string,
  Method: MonitoringMethod,
  Target: MonitoringTargetLike
): string {
  // The key MUST be a pure function of exactly what Method.Run() receives, so a
  // cache hit only ever replays a probe computed from identical inputs. Run()
  // reads Address and Settings straight off the target (raw), so we key on those
  // raw values, NOT a normalized/clamped view. Keying on a normalized view was
  // unsound: two targets that merely normalize alike (a timeout past the same
  // clamp bound, or an address differing only in case) would collide onto one
  // cached result even though Run() would probe them differently.
  const Address = String((Target && Target.Address) != null ? Target.Address : '');
  const Settings = (Target && Target.Settings) || {};

  // Allow methods to contribute additional key parts when they use extra
  // target properties beyond Address/Settings.
  const Extra =
    Method && typeof Method.GetRunCacheKeyExtra === 'function'
      ? Method.GetRunCacheKeyExtra(Target, Settings)
      : null;

  return stableStringify({ ID, Address, Settings, Extra });
}

export function getMethodRunCacheTtlMs(
  Method: MonitoringMethod,
  Target: MonitoringTargetLike
): number {
  const DefaultTtl = 1000;
  if (!Method) return DefaultTtl;
  if (typeof Method.GetRunCacheTtlMs === 'function') {
    const Value = Number(Method.GetRunCacheTtlMs(Target));
    return Number.isFinite(Value) ? Math.max(0, Value | 0) : DefaultTtl;
  }
  if (Number.isFinite(Method.RunCacheTtlMs)) {
    return Math.max(0, (Method.RunCacheTtlMs as number) | 0);
  }
  return DefaultTtl;
}
