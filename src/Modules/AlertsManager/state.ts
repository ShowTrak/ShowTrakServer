// The AlertsManager's in-memory state: the loaded rules, the alert-actions
// switch, the last state seen per entity and the faults held while the server
// settles. It lives in this one module so every file reads the current value,
// never a copy taken before an await.
import type { AlertRuleView } from '@showtrak/protocol';
import type { AlertContext } from './evaluation';

export let RuleList: AlertRuleView[] = [];
// Last known online/degraded state per entity. Alerts fire on TRANSITIONS
// between two observed states, so the absence of a key is meaningful: it means
// this process has never seen the entity, and the first snapshot establishes
// the baseline instead of firing.
//
// That is what keeps a server restart quiet. A rig that is still coming up has
// monitors failing and half its machines absent, and every one of those is a
// state that predates us rather than something that just happened; announcing
// them as fresh outages buries the one alert that matters. Anything that
// changes after that first observation is a real transition and alerts
// immediately, so an outage seconds into a show is still caught.
export const EntityOnlineState = new Map<string, boolean>();
export const EntityDegradedState = new Map<string, boolean>();
// Entities whose degraded alert was actually raised (on the transition, or by
// the settle sweep). CLIENT_RECOVERED only follows one of these: "recovered"
// from a fault nobody was told about is noise.
export const EntityDegradedAnnounced = new Set<string>();
// Clients that went offline because a script restarts or shuts down their computer. No
// alert was raised for that; one is if a restart takes too long.
export const ExpectedOffline = new Set<string>();
export let AlertActionsEnabled = true;

// A fault that was already true the first time we looked at an entity.
//
// It is not announced as it is found (at server start that would fire for
// every monitor whose device is mid-boot), but it is not thrown away either,
// because a device that is genuinely dead would then only ever be discoverable
// by looking at the screen. Each one is held here and announced ONCE if it is
// still true when the settle period has passed (see FlushSettledBaselineFaults,
// driven by the main process). A fault that fixes itself while the rig comes up
// is dropped and never heard of.
interface BaselineFault {
  FirstSeenAt: number;
  // Refreshed on every snapshot that still shows the fault, so the alert
  // reports the current error/latency rather than the first one seen.
  Context: AlertContext;
}
export const PendingBaselineFaults = new Map<string, BaselineFault>();
export let StartedAt = Date.now();

// Init, Update, Delete and Reload replace the rule list, SetActionsEnabled
// flips the switch, and Init and Reload restart the settle period.
export function SetRuleList(Next: AlertRuleView[]): void {
  RuleList = Next;
}

export function SetAlertActionsEnabled(Enabled: boolean): void {
  AlertActionsEnabled = Enabled;
}

export function SetStartedAt(Timestamp: number): void {
  StartedAt = Timestamp;
}

// Whether the settle period that began at StartedAt is still running. A clock
// set back since then starts it again: measured against a start that now lies in
// the future, it would hold alerts for as long as the clock was set back.
export function IsSettling(PeriodMs: number, Now = Date.now()): boolean {
  if (Now < StartedAt) StartedAt = Now;
  return Now - StartedAt < PeriodMs;
}

export function noteBaselineFault(FaultKey: string, Context: AlertContext) {
  const Existing = PendingBaselineFaults.get(FaultKey);
  if (Existing) {
    Existing.Context = Context;
    return;
  }
  PendingBaselineFaults.set(FaultKey, { FirstSeenAt: Date.now(), Context });
}

// Update a held fault's details without creating one. A fault that persists
// between snapshots must not become "pending" if it was announced the moment it
// happened; that would announce the same outage a second time when the settle
// sweep runs.
export function refreshBaselineFault(FaultKey: string, Context: AlertContext) {
  const Existing = PendingBaselineFaults.get(FaultKey);
  if (Existing) Existing.Context = Context;
}

// As refreshBaselineFault, with the context built only when a fault is actually
// held. Every heartbeat of a degraded client lands here, and almost never with
// anything pending, so building its context each time was pure garbage.
export function refreshHeldBaselineFault(FaultKey: string, BuildContext: () => AlertContext) {
  const Existing = PendingBaselineFaults.get(FaultKey);
  if (Existing) Existing.Context = BuildContext();
}

// A monitor was deleted, and its checks with it.
export function forgetMonitor(TargetID: number, CheckIDs: number[]) {
  forgetEntity(`monitor:${TargetID}`);
  for (const CheckID of CheckIDs) forgetEntity(`check:${CheckID}`);
}

// Drop the conditions (an application hung, a CPU over its threshold) still held
// for a client. What it last said describes a session that is over.
export function clearHeldConditions(UUID: string) {
  const Prefix = `condition:${UUID}:`;
  for (const FaultKey of Array.from(PendingBaselineFaults.keys())) {
    if (FaultKey.startsWith(Prefix)) PendingBaselineFaults.delete(FaultKey);
  }
}

function forgetEntity(Key: string) {
  EntityOnlineState.delete(Key);
  EntityDegradedState.delete(Key);
  EntityDegradedAnnounced.delete(Key);
  ExpectedOffline.delete(Key);
  PendingBaselineFaults.delete(`offline:${Key}`);
  PendingBaselineFaults.delete(`degraded:${Key}`);
}

// Forget everything seen of a client (or of what is alerted on as one, a dummy
// client or a FreeKiosk terminal): it was deleted, or its entry was read from the
// database again and says nothing yet about the connection it has. The next
// snapshot is a baseline, not a transition.
export function forgetClient(UUID: string) {
  forgetEntity(`client:${UUID}`);
  clearHeldConditions(UUID);
  for (const FaultKey of Array.from(PendingBaselineFaults.keys())) {
    if (FaultKey.startsWith(`metric:fk:${UUID}:`)) PendingBaselineFaults.delete(FaultKey);
  }
}

export function clearBaselineFault(FaultKey: string) {
  PendingBaselineFaults.delete(FaultKey);
}
