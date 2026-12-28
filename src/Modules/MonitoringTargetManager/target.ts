// MonitoringTarget + MonitoringCheck
// A MonitoringTarget is a user-facing "monitored thing" that owns one or more
// independent checks (e.g. two DNS probes plus a QLab workspace check). The
// target owns the single shared check loop + interval; each check runs its own
// probe against its own Address/Settings and tracks its own online/degraded
// state. The target's overall status is aggregated from its checks:
//   - OFFLINE  only when every check is failing
//   - DEGRADED when any check is failing or degraded (but not all failing)
//   - ONLINE   when every check is healthy
// Checks that have not reached a verdict yet (see MonitoringCheck.Run's failure
// threshold) are left out of the aggregate: unknown is not the same as down.
import { CreateLogger } from '../Logger';
import {
  MONITORING_LAST_SUCCESS_PERSIST_MS,
  MONITORING_START_SPREAD_MS,
  MONITORING_TICK_INTERVAL_MS,
} from '../Config/constants';
import { Manager as DB } from '../DB';
import { CreateMonitoringChecksRepository } from '../DB/repositories/monitoring-checks';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as MonitoringMethods } from '../MonitoringMethods';
import { IsSharedProbe } from '../MonitoringMethods/_registry-run-cache';
import type {
  MonitoringActionOptions,
  MonitoringSettingOptions,
  MonitoringCheckView,
  MonitoringTargetView,
  MonitoringTileWidgetView,
} from '@showtrak/protocol';

import type { MonitoringResult } from '../MonitoringMethods/types';

import {
  ParseSettings,
  ClampInterval,
  ClampThreshold,
  ClampFailureThreshold,
  GetDefaultFailureThreshold,
} from './normalize';

const Logger = CreateLogger('MonitoringTargetManager');

const ChecksRepo = CreateMonitoringChecksRepository(DB);

// Row/record consumed by the MonitoringCheck constructor. Rows arrive either
// from the MonitoringChecks table or from the manager's insert/migrate helpers;
// the JSON/loose fields are re-normalized defensively, so they are accepted
// loosely here.
interface MonitoringCheckInput {
  CheckID: number;
  TargetID: number;
  Name?: string | null;
  Address?: string | null;
  Method?: string | null;
  Settings?: unknown;
  DegradedThresholdMs?: unknown;
  FailureThreshold?: unknown;
  Weight?: number;
  LastSuccessAt?: number | null;
  Timestamp: number;
}

// Row/record consumed by the MonitoringTarget constructor.
interface MonitoringTargetInput {
  TargetID: number;
  Nickname?: string | null;
  Interval?: unknown;
  GroupID?: number | null;
  Weight?: unknown;
  Slug?: string | null;
  FailureThreshold?: unknown;
  Timestamp: number;
}

// A check's own judgement, as the monitor's aggregate reads it.
interface CheckVerdict {
  Online: boolean;
  Degraded: boolean;
  LastChecked: number;
  LastLatencyMs: number | null;
  LastError: string | null;
}

// A single probe within a target. Owns its own address/settings/threshold and
// its own runtime state. Does not own timing; the parent target ticks it.
class MonitoringCheck {
  CheckID: number;
  TargetID: number;
  Name: string;
  Address: string;
  Method: string;
  Settings: Record<string, unknown>;
  DegradedThresholdMs: number;
  // Consecutive failed probes before this check reads offline; null inherits
  // the parent target's value (see MonitoringTarget.InheritedFailureThreshold).
  FailureThreshold: number | null;
  Weight: number;
  LastSuccessAt: number | null;
  // The LastSuccessAt value last written to the database (see Run).
  PersistedLastSuccessAt: number | null;
  Timestamp: number;
  ConsecutiveFailures: number;
  Online: boolean;
  Degraded: boolean;
  LastChecked: number | null;
  LastLatencyMs: number | null;
  LastError: string | null;
  LastDebugAt: number | null;
  // What the last probe ran with, so its debug panel is rendered against the
  // configuration that produced LastResult even if the check was edited since.
  LastRunMethod: string | null;
  LastRunTarget: { Address: string; Settings: Record<string, unknown> } | null;
  // Counts finished probes; the rendered panel belongs to probe _debugHtmlRun.
  _runCount: number;
  // Bumped when an edit changes what is probed (see ResetRuntimeState).
  _probeGen: number;
  // The verdict held before an edit changed what is probed, until the first new
  // one. The monitor as a whole goes on being judged by it (RecomputeAggregate),
  // so the gap an edit leaves is not announced as an outage or a recovery.
  PriorVerdict: CheckVerdict | null;
  // The probe result last counted (see Run).
  _countedResult: MonitoringResult | null;
  _debugHtmlRun: number;
  _debugHtml: string | null;
  LastActionOptions: MonitoringActionOptions;
  LastSettingOptions: MonitoringSettingOptions;
  // The last probe result (RAM-only), for result-driven tile widgets.
  LastResult: MonitoringResult | null;

  constructor(Row: MonitoringCheckInput) {
    this.CheckID = Row.CheckID;
    this.TargetID = Row.TargetID;
    this.Name = Row.Name || '';
    this.Address = Row.Address || '';
    let Method = Row.Method || 'ping';
    let Settings = ParseSettings(Row.Settings);

    // Migrate old 'https' method to unified 'http' method with Protocol='https'
    if (Method === 'https') {
      Method = 'http';
      Settings = Settings || {};
      Settings.Protocol = 'https';
    }
    // Migrate old 'http' method to explicitly use Protocol='http'
    else if (Method === 'http' && (!Settings || !Settings.Protocol)) {
      Settings = Settings || {};
      Settings.Protocol = 'http';
    }

    this.Method = Method;
    this.Settings = Settings;
    this.DegradedThresholdMs = ClampThreshold(Row.DegradedThresholdMs);
    this.FailureThreshold = ClampFailureThreshold(Row.FailureThreshold);
    this.Weight = typeof Row.Weight === 'number' ? Row.Weight : 100;
    this.LastSuccessAt = Row.LastSuccessAt || null;
    this.PersistedLastSuccessAt = this.LastSuccessAt;
    this.Timestamp = Row.Timestamp;

    // RAM-only runtime state
    this.ConsecutiveFailures = 0;
    this.Online = false;
    this.Degraded = false;
    this.LastChecked = null;
    this.LastLatencyMs = null;
    this.LastError = null;
    // The last probe's debug panel is rendered on demand from LastResult (see
    // DebugHtml), only when the check editor asks for it. RAM-only.
    this.LastDebugAt = null;
    this.LastRunMethod = null;
    this.LastRunTarget = null;
    this._runCount = 0;
    this._probeGen = 0;
    this._countedResult = null;
    this.PriorVerdict = null;
    this._debugHtmlRun = 0;
    this._debugHtml = null;
    // Dynamic choices for this check's action parameters, refreshed on every
    // run (see MonitoringMethods.GetActionOptions). RAM-only.
    this.LastActionOptions = {};
    // What the device reported for FromDevice settings (a UniFi site's devices),
    // offered as checkboxes in the check editor. RAM-only, like the above.
    this.LastSettingOptions = {};
    this.LastResult = null;
  }

  EffectiveFailureThreshold(Inherited: number = GetDefaultFailureThreshold()): number {
    return this.FailureThreshold ?? Inherited;
  }

  // Forget the verdict and any run of misses when what the check probes changes
  // and they no longer describe it, and disown a probe already under way.
  ResetRuntimeState() {
    this._probeGen++;
    this._countedResult = null;
    this.PriorVerdict = this.Verdict();
    this.ConsecutiveFailures = 0;
    this.Online = false;
    this.Degraded = false;
    this.LastLatencyMs = null;
    this.LastError = null;
    this.LastChecked = null;
  }

  // What the monitor counts this check as; null when it never had a verdict.
  Verdict(): CheckVerdict | null {
    if (this.LastChecked == null) return this.PriorVerdict;
    const { Online, Degraded, LastChecked, LastLatencyMs, LastError } = this;
    return { Online, Degraded, LastChecked, LastLatencyMs, LastError };
  }

  ToJSON(InheritedFailureThreshold: number = GetDefaultFailureThreshold()): MonitoringCheckView {
    return {
      CheckID: this.CheckID,
      TargetID: this.TargetID,
      Name: this.Name,
      Address: this.Address,
      Method: this.Method,
      Settings: this.Settings,
      DegradedThresholdMs: this.DegradedThresholdMs,
      FailureThreshold: this.FailureThreshold,
      EffectiveFailureThreshold: this.EffectiveFailureThreshold(InheritedFailureThreshold),
      ConsecutiveFailures: this.ConsecutiveFailures,
      Weight: this.Weight,
      LastSuccessAt: this.LastSuccessAt,
      Online: this.Online,
      Degraded: this.Degraded,
      LastChecked: this.LastChecked,
      LastLatencyMs: this.LastLatencyMs,
      LastError: this.LastError,
      ActionOptions: this.LastActionOptions,
    };
  }

  // Run this check's probe once and update its own runtime state. The method
  // implementations read `.Address` and `.Settings` off the passed object, so
  // the check instance itself is a valid "target-like" argument.
  //
  // A failed probe only marks the check offline once it has failed
  // `EffectiveFailureThreshold` times in a row. Below that the previous verdict
  // stands: an online check stays online, and a check that has never answered
  // stays "not checked yet" rather than being called down on a single dropped
  // packet. Any success resets the run.
  async Run(InheritedFailureThreshold: number = GetDefaultFailureThreshold()) {
    // Settings is replaced, never edited in place, when the check is edited, so
    // holding the references is enough to keep what this probe ran with.
    const Method = this.Method;
    const Previous = this.LastRunTarget;
    const RunTarget =
      Previous && Previous.Address === this.Address && Previous.Settings === this.Settings
        ? Previous
        : { Address: this.Address, Settings: this.Settings };
    const Gen = this._probeGen;
    const Result = await MonitoringMethods.Run(Method, this);
    // Edited meanwhile: this answers for the old address or settings.
    if (Gen !== this._probeGen) return;
    // A tick and a Run Now close together share one probe (the registry's run
    // cache), which must count as one miss, not two.
    if (Result === this._countedResult && IsSharedProbe(Result)) return;
    this._countedResult = Result;
    const Now = Date.now();
    if (Result && Result.Success) {
      // Recovering (or never confirmed up): its LastSuccessAt is written at once.
      const WasFailing = this.ConsecutiveFailures > 0 || !this.Online;
      this.ConsecutiveFailures = 0;
      this.LastChecked = Now;
      this.Online = true;
      this.LastLatencyMs = typeof Result.LatencyMs === 'number' ? Result.LatencyMs : null;
      if (Result.Degraded) {
        // A method can report an explicit degraded state (e.g. reachable but
        // wrong QLab workspace) with a human-readable reason.
        this.Degraded = true;
        this.LastError = Result.DegradedReason || 'Degraded';
      } else {
        this.LastError = null;
        this.Degraded =
          this.DegradedThresholdMs > 0 &&
          typeof this.LastLatencyMs === 'number' &&
          this.LastLatencyMs > this.DegradedThresholdMs;
      }
      this.LastSuccessAt = Now;
      if (
        WasFailing ||
        this.PersistedLastSuccessAt == null ||
        Now - this.PersistedLastSuccessAt >= MONITORING_LAST_SUCCESS_PERSIST_MS
      ) {
        await this.PersistLastSuccessAt();
      }
    } else {
      // The first failure after a run of successes writes the latest
      // LastSuccessAt still held only in memory, so a crash or power loss during
      // the outage cannot leave "offline since" up to the throttle window stale.
      if (this.ConsecutiveFailures === 0) await this.PersistLastSuccessAt();
      this.ConsecutiveFailures++;
      const AlreadyDown = this.LastChecked != null && !this.Online;
      const Confirmed =
        AlreadyDown ||
        this.ConsecutiveFailures >= this.EffectiveFailureThreshold(InheritedFailureThreshold);
      if (Confirmed) {
        this.LastChecked = Now;
        this.Online = false;
        this.Degraded = false;
        this.LastLatencyMs = null;
        this.LastError = (Result && (Result.Error || Result.DegradedReason)) || 'Check failed';
      } else if (this.LastChecked != null) {
        // Held: keep the last verdict but record that a probe did run.
        this.LastChecked = Now;
      }
    }
    // Keep the raw result (RAM-only); the debug panel is rendered from it only
    // when the check editor asks (DebugHtml). Rendering it here, after every
    // probe of every check, re-parsed and pretty-printed whole response bodies
    // for a panel almost never on screen.
    this.LastResult = Result || null;
    this.LastDebugAt = Now;
    this._runCount++;
    this._debugHtml = null;
    this.LastRunMethod = Method;
    this.LastRunTarget = RunTarget;
    // Refresh the action parameter choices this device reports (e.g. the input
    // sources a projector lists). A failed probe keeps the last known set rather
    // than emptying the picker the moment the device blips.
    if (Result && Result.Success) {
      this.LastActionOptions = MonitoringMethods.GetActionOptions(this.Method, Result);
      this.LastSettingOptions = MonitoringMethods.GetSettingOptions(this.Method, Result);
    }
  }

  // The last probe's debug panel (HTML), rendered from its raw result on first
  // ask and kept until the next probe. Null before the first probe, or when the
  // method has no panel.
  DebugHtml(): string | null {
    if (this.LastDebugAt == null || !this.LastRunMethod) return null;
    if (this._debugHtmlRun !== this._runCount) {
      this._debugHtml = MonitoringMethods.BuildDebug(
        this.LastRunMethod,
        this.LastResult as MonitoringResult,
        this.LastRunTarget || this
      );
      this._debugHtmlRun = this._runCount;
    }
    return this._debugHtml;
  }

  async SetLastSuccessAt(Ts: number) {
    this.LastSuccessAt = Ts;
    await this.PersistLastSuccessAt();
  }

  // Write LastSuccessAt to the database if it has moved since the last write.
  // Called from Run (throttled) and for every check at shutdown.
  async PersistLastSuccessAt() {
    const Ts = this.LastSuccessAt;
    if (Ts == null || Ts === this.PersistedLastSuccessAt) return;
    const [Err] = await ChecksRepo.SetLastSuccessAt(Ts, this.CheckID);
    if (Err) {
      Logger.error('Failed to persist check LastSuccessAt');
      return;
    }
    // Only advance: a slower earlier write must not mask a newer one.
    if (this.PersistedLastSuccessAt == null || Ts > this.PersistedLastSuccessAt) {
      this.PersistedLastSuccessAt = Ts;
    }
  }
}

class MonitoringTarget {
  TargetID: number;
  Nickname: string;
  Interval: number;
  GroupID: number | null;
  Weight: number;
  // Stable, human-friendly OSC/API identifier; unique across the shared client
  // namespace. Back-filled non-null on boot.
  Slug: string | null;
  // Target-wide failure threshold; null inherits the global setting. Checks
  // that set their own override this.
  FailureThreshold: number | null;
  Timestamp: number;
  Checks: MonitoringCheck[];
  Online: boolean;
  Degraded: boolean;
  LastChecked: number | null;
  LastLatencyMs: number | null;
  LastError: string | null;
  _timer: ReturnType<typeof setTimeout> | null;
  _running: boolean;
  _stopped: boolean;
  _gen: number;

  constructor(Row: MonitoringTargetInput, Checks: MonitoringCheckInput[] = []) {
    this.TargetID = Row.TargetID;
    this.Nickname = Row.Nickname || '';
    this.Interval = ClampInterval(Row.Interval);
    this.GroupID = Row.GroupID == null ? null : Row.GroupID;
    this.Weight = typeof Row.Weight === 'number' ? Row.Weight : 100;
    this.Slug = Row.Slug || null;
    this.FailureThreshold = ClampFailureThreshold(Row.FailureThreshold);
    this.Timestamp = Row.Timestamp;

    this.Checks = Array.isArray(Checks) ? Checks.map((C) => new MonitoringCheck(C)) : [];

    // Aggregated RAM-only runtime state
    this.Online = false;
    this.Degraded = false;
    this.LastChecked = null;
    this.LastLatencyMs = null;
    this.LastError = null;
    this._timer = null;
    this._running = false;
    this._stopped = false;
    this._gen = 0;

    // A target with no checks is idle; it has nothing to probe, so it
    // should not appear online, degraded, or offline.
    // (Online/Degraded already default to false above.)
  }

  // The tile UI still references a single Address/Method for the subtitle; we
  // surface the first check's values for backwards compatibility.
  get PrimaryCheck(): MonitoringCheck | null {
    return this.Checks.length ? this.Checks[0]! : null;
  }

  // The threshold a check without its own override uses: this target's, or the
  // global default. Resolved on demand so a settings change applies live.
  InheritedFailureThreshold(): number {
    return this.FailureThreshold ?? GetDefaultFailureThreshold();
  }

  // Probe the given checks (all of them by default) and refresh the aggregate.
  // Does not broadcast; callers decide whether the result is still wanted.
  async RunChecks(Checks: MonitoringCheck[] = this.Checks) {
    const Inherited = this.InheritedFailureThreshold();
    await Promise.all(Checks.map((Check) => Check.Run(Inherited)));
    this.RecomputeAggregate();
  }

  // Snapshot used for IPC + broadcast payloads.
  ToJSON(): MonitoringTargetView {
    const Primary = this.PrimaryCheck;
    const Inherited = this.InheritedFailureThreshold();
    return {
      TargetID: this.TargetID,
      Nickname: this.Nickname,
      Interval: this.Interval,
      GroupID: this.GroupID,
      Weight: this.Weight,
      Slug: this.Slug,
      FailureThreshold: this.FailureThreshold,
      Timestamp: this.Timestamp,
      // Legacy single-check fields (derived) so existing tiles / WebUI / alerts
      // that read Address/Method keep working.
      Address: Primary ? Primary.Address : '',
      Method: Primary ? Primary.Method : '',
      DegradedThresholdMs: Primary ? Primary.DegradedThresholdMs : 0,
      LastSuccessAt: this._aggregateLastSuccessAt(),
      // Aggregated runtime status
      Online: this.Online,
      Degraded: this.Degraded,
      LastChecked: this.LastChecked,
      LastLatencyMs: this.LastLatencyMs,
      LastError: this.LastError,
      CheckCount: this.Checks.length,
      Checks: this.Checks.map((C) => C.ToJSON(Inherited)),
      TileWidget: this.TileWidget(),
      Type: 'monitor',
    };
  }

  // A tile widget is drawn only when its check is the monitor's only one: the
  // tile has room for one, and with several checks whose would it be?
  TileWidget(): MonitoringTileWidgetView | null {
    if (this.Checks.length !== 1) return null;
    const Only = this.Checks[0]!;
    const Widget = MonitoringMethods.GetTileWidget(Only.Method, Only, Only.LastResult);
    return Widget ? { ...Widget, CheckID: Number(Only.CheckID) } : null;
  }

  _aggregateLastSuccessAt(): number | null {
    let latest: number | null = null;
    for (const Check of this.Checks) {
      const Ts = Number(Check.LastSuccessAt);
      if (Number.isFinite(Ts) && (latest == null || Ts > latest)) latest = Ts;
    }
    return latest;
  }

  // Recompute the aggregated Online/Degraded/Latency/Error/LastChecked from the
  // checks that have reached a verdict.
  RecomputeAggregate() {
    const Checks = this.Checks.map((C) => C.Verdict()).filter((V) => V !== null);
    this.LastChecked = Checks.length ? Math.max(...Checks.map((C) => C.LastChecked)) : null;
    if (!Checks.length) {
      // No checks (idle) or none answered yet; either way, no verdict.
      this.Online = false;
      this.Degraded = false;
      this.LastLatencyMs = null;
      this.LastError = null;
      return;
    }

    const OnlineChecks = Checks.filter((C) => C.Online);
    const DownChecks = Checks.filter((C) => !C.Online);
    const DegradedChecks = Checks.filter((C) => C.Online && C.Degraded);
    const FaultCount = DownChecks.length + DegradedChecks.length;
    const AllOffline = OnlineChecks.length === 0;

    this.Online = !AllOffline;
    this.Degraded = this.Online && (DownChecks.length > 0 || DegradedChecks.length > 0);

    this.LastLatencyMs = OnlineChecks.length
      ? Math.max(...OnlineChecks.map((C) => Number(C.LastLatencyMs) || 0))
      : null;

    if (!this.Online) {
      // Fully offline: preserve a single check's classifiable error when there
      // is only one check, otherwise a concise summary.
      this.LastError =
        Checks.length === 1
          ? Checks[0]!.LastError || 'Check failed'
          : `Multiple faults (${Checks.length} checks down)`;
    } else if (this.Degraded) {
      if (FaultCount > 1) {
        if (DownChecks.length > 0 && DegradedChecks.length > 0) {
          this.LastError = `Multiple faults (${DownChecks.length} down, ${DegradedChecks.length} degraded)`;
        } else if (DownChecks.length > 0) {
          this.LastError = `Multiple faults (${DownChecks.length} checks down)`;
        } else {
          this.LastError = `Multiple faults (${DegradedChecks.length} degraded checks)`;
        }
      } else if (DownChecks.length > 0) {
        this.LastError = 'Check down';
      } else {
        const First = DegradedChecks[0];
        this.LastError = (First && First.LastError) || 'Degraded';
      }
    } else {
      this.LastError = null;
    }
  }

  // `Spread` staggers the first check (see StartOffsetMs); used when the whole
  // list starts together. A single monitor restarted after an edit checks
  // straight away.
  StartLoop({ Spread = false }: { Spread?: boolean } = {}) {
    this.StopLoop();
    this._stopped = false;
    // Run an initial check shortly after boot so the UI doesn't sit "Unknown"
    // for a full interval.
    const Gen = this._gen;
    const Delay = MONITORING_TICK_INTERVAL_MS + (Spread ? this.StartOffsetMs() : 0);
    this._timer = setTimeout(() => this.Tick(Gen), Delay);
  }

  // A stable offset within MONITORING_START_SPREAD_MS (capped at this monitor's
  // interval) so monitors that start together do not probe together. Derived
  // from the TargetID by Fibonacci hashing, which spreads consecutive ids
  // evenly, and the same on every boot.
  StartOffsetMs(): number {
    const Window = Math.min(MONITORING_START_SPREAD_MS, this.Interval);
    if (!(Window > 0)) return 0;
    const Fraction = ((Math.imul(Number(this.TargetID) | 0, 0x9e3779b1) >>> 0) / 2 ** 32) % 1;
    return Math.floor(Fraction * Window);
  }

  StopLoop() {
    // `_stopped` outlives the timer handle on purpose: a Tick already awaiting
    // its checks cannot be cancelled, so it has to observe the flag to know it
    // must not broadcast or re-arm once it lands.
    this._stopped = true;
    // Bumping the generation retires every timer and in-flight tick belonging to
    // the previous loop. Without it, a StartLoop() landing while a tick is still
    // awaiting its checks leaves two live chains: the new timer StartLoop armed,
    // plus the one the in-flight tick re-arms from its `finally`.
    this._gen++;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  async Tick(Gen: number = this._gen) {
    if (this._stopped || Gen !== this._gen) return;
    if (this._running) {
      // The previous loop's checks are still running (an edit restarted this
      // one): look again shortly, not a whole interval later.
      this._timer = setTimeout(() => this.Tick(Gen), MONITORING_TICK_INTERVAL_MS);
      return;
    }
    this._running = true;
    try {
      await this.RunChecks();
      if (this._stopped || Gen !== this._gen) return;
      BroadcastManager.emit('MonitoringTargetUpdated', this.ToJSON());
    } catch (Err) {
      Logger.error(`Tick failed for target ${this.TargetID}:`, Err);
    } finally {
      this._running = false;
      if (!this._stopped && Gen === this._gen) {
        this._timer = setTimeout(() => this.Tick(Gen), this.Interval);
      }
    }
  }
}

export { MonitoringTarget, MonitoringCheck };
export type { MonitoringCheckInput, MonitoringTargetInput };
