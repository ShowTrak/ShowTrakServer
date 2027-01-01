// Status snapshots: the online, offline and degraded transitions of clients,
// monitors and their checks, and the metric alarms of FreeKiosk terminals.
import type { MonitoringCheckView } from '@showtrak/protocol';
import { IsArray } from '@showtrak/protocol/common';
import { IsExpectedOffline } from '../../common/power-action';
import { Manager as MonitoringMethods } from '../MonitoringMethods';
import { TRIGGERS } from './triggers';
import type { AlertContext } from './evaluation';
import { evaluateAgainstRules } from './dispatch';
import { DegradedReasons } from './degraded-reasons';
import {
  EntityDegradedAnnounced,
  EntityDegradedState,
  EntityOnlineState,
  ExpectedOffline,
  clearBaselineFault,
  noteBaselineFault,
  refreshBaselineFault,
  refreshHeldBaselineFault,
  clearHeldConditions,
} from './state';
import type { AlertEntityLike, AlertTargetLike } from './types';

// Which metrics were breaching on a FreeKiosk terminal's previous poll, so an
// alarm fires once when it starts rather than on every poll while it persists.
const FreeKioskAlarmState = new Map<string, Set<string>>();
// Terminals seen at least once since boot. The first sighting establishes a
// baseline instead of alerting: a terminal that was already over threshold when
// ShowTrak started has not just gone wrong.
const FreeKioskSeenState = new Set<string>();

// A monitor for an alert's RawData, which leaves the server: the HTTP action posts it
// and every browser is sent it. No password a check holds goes along.
function WithoutSecrets(Target: AlertTargetLike): AlertTargetLike {
  if (!IsArray(Target.Checks)) return Target;
  const Checks = Target.Checks as Array<MonitoringCheckView | null>;
  return {
    ...Target,
    Checks: Checks.map((Check) => Check && MonitoringMethods.RedactCheck(Check)),
  };
}

// The degraded edge, shared by clients, monitors and checks: hold a fault that
// was already true at first sight, announce a new one, and announce the
// recovery of one that was announced. Recovery needs the entity to still be
// online: dropping offline is not getting better, and is alerted separately.
async function settleDegradedState(
  Key: string,
  Online: boolean,
  Degraded: boolean,
  DegradedContext: () => AlertContext,
  RecoveredContext: () => AlertContext
) {
  const SeenDegradedBefore = EntityDegradedState.has(Key);
  const PrevDegraded = EntityDegradedState.get(Key) === true;
  const CurrentDegraded = Online && Degraded;
  EntityDegradedState.set(Key, CurrentDegraded);

  if (!CurrentDegraded) {
    clearBaselineFault(`degraded:${Key}`);
    if (EntityDegradedAnnounced.delete(Key) && PrevDegraded && Online) {
      await evaluateAgainstRules(RecoveredContext());
    }
  } else if (!SeenDegradedBefore) {
    noteBaselineFault(`degraded:${Key}`, DegradedContext());
  } else if (!PrevDegraded) {
    EntityDegradedAnnounced.add(Key);
    await evaluateAgainstRules(DegradedContext());
  } else {
    refreshHeldBaselineFault(`degraded:${Key}`, DegradedContext);
  }
}

export async function HandleClientUpdated(Client: AlertEntityLike) {
  if (!Client || !Client.UUID) return;

  const UUID = Client.UUID;
  const Key = `client:${UUID}`;
  const Prev = EntityOnlineState.get(Key);
  const Current = !!Client.Online;
  EntityOnlineState.set(Key, Current);
  if (!Current) clearHeldConditions(UUID);

  // A reserved slot has no hardware behind it, so being offline is its normal
  // state rather than a fault worth alerting on. The tracked state above is
  // still updated so that filling the slot (which clears the flag) compares
  // against a truthful baseline instead of firing on a stale transition.
  if (Client.Unassigned) {
    EntityDegradedState.set(Key, false);
    return;
  }

  // Built on demand: an ordinary heartbeat changes nothing here and needs none.
  const ClientBase = () => ({
    EntityType: 'client',
    EntityName: Client.Nickname || Client.Hostname || UUID,
    UUID,
    GroupID: Client.GroupID == null ? null : Client.GroupID,
    IP: Client.IP || null,
  });
  const OfflineContext = (): AlertContext => ({
    ...ClientBase(),
    TriggerType: TRIGGERS.CLIENT_OFFLINE,
    Severity: 'warning',
    // The script that should have restarted it, when that took too long.
    ...(Client.ExpectedOffline ? { NotBackAfter: Client.ExpectedOffline.Script } : {}),
    RawData: Client,
  });

  const Expected = IsExpectedOffline(Client);
  if (typeof Prev !== 'boolean') {
    if (!Current) noteBaselineFault(`offline:${Key}`, OfflineContext());
  } else if (Prev !== Current) {
    if (!Current) {
      if (Expected) ExpectedOffline.add(Key);
      else await evaluateAgainstRules(OfflineContext());
    } else {
      ExpectedOffline.delete(Key);
      clearBaselineFault(`offline:${Key}`);
      await evaluateAgainstRules({
        ...ClientBase(),
        TriggerType: TRIGGERS.CLIENT_ONLINE,
        Severity: 'success',
        RawData: Client,
      });
    }
  } else if (!Current) {
    if (!Expected && ExpectedOffline.delete(Key)) await evaluateAgainstRules(OfflineContext());
    else refreshHeldBaselineFault(`offline:${Key}`, OfflineContext);
  }

  await settleDegradedState(
    Key,
    Current,
    // An outdated client is amber until it is updated. That is no fault of its
    // machine, and not one to be alerted to with every start of the server.
    !!Client.Degraded && !Client.Outdated,
    () => ({
      ...ClientBase(),
      TriggerType: TRIGGERS.CLIENT_DEGRADED,
      Severity: 'warning',
      Degraded: true,
      Reasons: DegradedReasons(Client),
      RawData: Client,
    }),
    () => ({
      ...ClientBase(),
      TriggerType: TRIGGERS.CLIENT_RECOVERED,
      Severity: 'success',
      RawData: Client,
    })
  );
}

// Per-metric alarms for a FreeKiosk terminal.
//
// The terminal's online/offline/degraded lifecycle is NOT handled here: its
// snapshot is client-shaped, so broadcast-bridge routes it through
// HandleClientUpdated exactly as it does a dummy client, and CLIENT_OFFLINE /
// CLIENT_ONLINE / CLIENT_DEGRADED work unchanged. This adds only the finer
// signal: which specific metric started breaching.
export async function HandleFreeKioskTerminalUpdated(Terminal: AlertEntityLike) {
  if (!Terminal || !Terminal.UUID) return;

  const UUID = Terminal.UUID;
  const Alarms = Array.isArray(Terminal.Alarms)
    ? (Terminal.Alarms as Array<Record<string, unknown>>)
    : [];
  const Breaching = new Map<string, Record<string, unknown>>();
  for (const Alarm of Alarms) {
    const Key = Alarm && typeof Alarm.Key === 'string' ? Alarm.Key : null;
    if (Key) Breaching.set(Key, Alarm);
  }

  const Base = {
    EntityType: 'freekiosk',
    EntityName: Terminal.Nickname || Terminal.Hostname || UUID,
    UUID,
    GroupID: Terminal.GroupID == null ? null : Terminal.GroupID,
    IP: Terminal.IP || null,
  };

  const Tracked = FreeKioskAlarmState.get(UUID) || new Set<string>();
  const Seen = FreeKioskSeenState.has(UUID);
  // Recorded before any alert is awaited: a poll that lands while a slow action
  // is still running must not find the alarm new again.
  FreeKioskAlarmState.set(UUID, new Set(Breaching.keys()));
  FreeKioskSeenState.add(UUID);
  const Raising: AlertContext[] = [];

  for (const [MetricKey, Alarm] of Breaching) {
    const FaultKey = `metric:fk:${UUID}:${MetricKey}`;
    const Context = (): AlertContext => ({
      ...Base,
      TriggerType: TRIGGERS.FREEKIOSK_METRIC_ALARM,
      Severity: 'warning',
      Degraded: true,
      MetricKey,
      MetricLabel: Alarm.Label == null ? MetricKey : String(Alarm.Label),
      MetricValue: Alarm.Value == null ? null : Alarm.Value,
      Reason: Alarm.Reason == null ? null : String(Alarm.Reason),
      RawData: Terminal,
    });

    if (!Seen) {
      // First sighting of this terminal since boot. Something already breaching
      // is a pre-existing condition, not an event; suppress it the same way a
      // client that was already offline at start-up is suppressed.
      noteBaselineFault(FaultKey, Context());
    } else if (!Tracked.has(MetricKey)) {
      Raising.push(Context());
    } else {
      refreshBaselineFault(FaultKey, Context());
    }
  }

  for (const MetricKey of Tracked) {
    if (!Breaching.has(MetricKey)) clearBaselineFault(`metric:fk:${UUID}:${MetricKey}`);
  }

  await Promise.all(Raising.map((Context) => evaluateAgainstRules(Context)));
}

// Another show was opened: its terminals start from a fresh baseline.
export function ResetFreeKioskAlarmState(): void {
  FreeKioskAlarmState.clear();
  FreeKioskSeenState.clear();
}

export async function HandleMonitoringTargetUpdated(Target: AlertTargetLike) {
  if (!Target || !Target.TargetID) return;
  // No check has reached a verdict yet (idle, or still inside its failure
  // threshold on first contact): unknown is not down, so there is nothing to
  // record, not even as a start-up baseline fault.
  if (Target.LastChecked == null) return;

  // Every transition below is recorded before any rule action is waited for. A
  // slow action (an unreachable webhook) would otherwise delay the checks' own
  // alerts, and a newer update could be handled before this one is finished.
  const Announced: Promise<void>[] = [];
  const Announce = (Step: Promise<void>) => void Announced.push(Step);

  const Key = `monitor:${Target.TargetID}`;
  const Prev = EntityOnlineState.get(Key);
  const Current = !!Target.Online;
  EntityOnlineState.set(Key, Current);

  const TargetBase = {
    EntityType: 'monitor',
    EntityName: Target.Nickname || Target.Address || `Target ${Target.TargetID}`,
    UUID: `monitor:${Target.TargetID}`,
    TargetID: Target.TargetID,
    GroupID: Target.GroupID == null ? null : Target.GroupID,
    IP: Target.Address || null,
  };
  const TargetOfflineContext = (): AlertContext => ({
    ...TargetBase,
    TriggerType: TRIGGERS.CLIENT_OFFLINE,
    Severity: 'warning',
    LastError: Target.LastError || null,
    RawData: WithoutSecrets(Target),
  });

  if (typeof Prev !== 'boolean') {
    if (!Current) noteBaselineFault(`offline:${Key}`, TargetOfflineContext());
  } else if (Prev !== Current) {
    if (!Current) {
      Announce(evaluateAgainstRules(TargetOfflineContext()));
    } else {
      clearBaselineFault(`offline:${Key}`);
      Announce(
        evaluateAgainstRules({
          ...TargetBase,
          TriggerType: TRIGGERS.CLIENT_ONLINE,
          Severity: 'success',
          RawData: WithoutSecrets(Target),
        })
      );
    }
  } else if (!Current) {
    refreshBaselineFault(`offline:${Key}`, TargetOfflineContext());
  }

  // Read before the state is updated: a monitor that was degraded and still is
  // has no transition of its own left to tell of a further check going wrong.
  const StaysDegraded = Current && !!Target.Degraded && EntityDegradedState.get(Key) === true;

  Announce(
    settleDegradedState(
      Key,
      Current,
      !!Target.Degraded,
      () => ({
        ...TargetBase,
        TriggerType: TRIGGERS.CLIENT_DEGRADED,
        Severity: 'warning',
        Degraded: true,
        LastLatencyMs: Target.LastLatencyMs == null ? null : Target.LastLatencyMs,
        LastError: Target.LastError || null,
        RawData: WithoutSecrets(Target),
      }),
      () => ({
        ...TargetBase,
        TriggerType: TRIGGERS.CLIENT_RECOVERED,
        Severity: 'success',
        RawData: WithoutSecrets(Target),
      })
    )
  );

  // Per-check alerts (opt-in via check:<CheckID> scope).
  // MonitoringTargetManager's own check views (Target.ToJSON()); holes are skipped.
  const Checks = (IsArray(Target.Checks) ? Target.Checks : []) as ReadonlyArray<
    MonitoringCheckView | null | undefined
  >;
  for (const Check of Checks) {
    if (!Check || Check.CheckID == null) continue;
    if (Check.LastChecked == null) continue;
    if (StaysDegraded && hasWorsened(Check)) {
      Announce(
        evaluateAgainstRules({
          ...TargetBase,
          TriggerType: TRIGGERS.CLIENT_DEGRADED,
          Severity: 'warning',
          Degraded: true,
          CheckName: checkLabel(Check),
          LastLatencyMs: Check.LastLatencyMs == null ? null : Check.LastLatencyMs,
          LastError: Check.LastError || (Check.Online ? null : 'Check down'),
          RawData: WithoutSecrets(Target),
        })
      );
    }
    announceCheck(Target, Check, Announce);
  }
  await Promise.all(Announced);
}

function checkLabel(Check: MonitoringCheckView): string {
  return Check.Name || Check.Address || `${String(Check.Method || '').toUpperCase()} check`;
}

// Whether a check went from fine to degraded, or went down, since its last
// update. One that stays as it was has not, nor one never seen before.
function hasWorsened(Check: MonitoringCheckView): boolean {
  const CheckKey = `check:${Check.CheckID}`;
  if (EntityOnlineState.get(CheckKey) !== true) return false;
  return !Check.Online || (!!Check.Degraded && EntityDegradedState.get(CheckKey) !== true);
}

// One check's own transitions, for rules scoped to it.
function announceCheck(
  Target: AlertTargetLike,
  Check: MonitoringCheckView,
  Announce: (Step: Promise<void>) => void
): void {
  const TargetName = Target.Nickname || Target.Address || `Target ${Target.TargetID}`;
  const CheckKey = `check:${Check.CheckID}`;
  const CheckName = `${TargetName} · ${checkLabel(Check)}`;
  const BaseContext = {
    EntityType: 'monitor-check',
    EntityName: CheckName,
    UUID: CheckKey,
    TargetID: Target.TargetID,
    CheckID: Check.CheckID,
    GroupID: Target.GroupID == null ? null : Target.GroupID,
    IP: Check.Address || null,
  };

  const PrevCheck = EntityOnlineState.get(CheckKey);
  const CurrentCheck = !!Check.Online;
  EntityOnlineState.set(CheckKey, CurrentCheck);

  const CheckOfflineContext = (): AlertContext => ({
    ...BaseContext,
    TriggerType: TRIGGERS.CLIENT_OFFLINE,
    Severity: 'warning',
    LastError: Check.LastError || null,
    RawData: MonitoringMethods.RedactCheck(Check),
  });

  if (typeof PrevCheck !== 'boolean') {
    if (!CurrentCheck) noteBaselineFault(`offline:${CheckKey}`, CheckOfflineContext());
  } else if (PrevCheck !== CurrentCheck) {
    if (!CurrentCheck) {
      Announce(evaluateAgainstRules(CheckOfflineContext()));
    } else {
      clearBaselineFault(`offline:${CheckKey}`);
      Announce(
        evaluateAgainstRules({
          ...BaseContext,
          TriggerType: TRIGGERS.CLIENT_ONLINE,
          Severity: 'success',
          RawData: MonitoringMethods.RedactCheck(Check),
        })
      );
    }
  } else if (!CurrentCheck) {
    refreshBaselineFault(`offline:${CheckKey}`, CheckOfflineContext());
  }

  Announce(
    settleDegradedState(
      CheckKey,
      CurrentCheck,
      !!Check.Degraded,
      () => ({
        ...BaseContext,
        TriggerType: TRIGGERS.CLIENT_DEGRADED,
        Severity: 'warning',
        Degraded: true,
        LastLatencyMs: Check.LastLatencyMs == null ? null : Check.LastLatencyMs,
        LastError: Check.LastError || null,
        RawData: MonitoringMethods.RedactCheck(Check),
      }),
      () => ({
        ...BaseContext,
        TriggerType: TRIGGERS.CLIENT_RECOVERED,
        Severity: 'success',
        RawData: MonitoringMethods.RedactCheck(Check),
      })
    )
  );
}
