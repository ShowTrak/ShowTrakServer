// Vitals and system checks on a Client (./client): the heartbeat readings,
// battery / mains / sleep and temperature reports, and the threshold alarms
// judged against them. The Client's methods are thin wrappers over these.
import type { ValidatedPowerStatus, ValidatedTemperatures } from '../SocketValidation';
import type { ClientResourceAlarmKey, ClientSystemCheckKey } from '@showtrak/protocol';
import { Manager as BroadcastManager } from '../Broadcast';
import { TRIGGERS } from '../AlertsManager/triggers';
import { AsRecord } from './normalizers';
import {
  ActiveResourceAlarms,
  EmptyResourceAlarmState,
  IsReboot,
  PercentReading,
  StepResourceAlarm,
  UptimeSecondsOf,
  normalizePowerStatus,
  normalizeTemperatures,
} from './health';
import {
  EmptySystemChecks,
  HottestSensor,
  PowerBreaches,
  RESOURCE_ALARM_KEYS,
  SystemCheckField,
  ThermalBreaches,
  UptimeBreach,
  UsageBreach,
  type SystemCheck,
} from './system-checks';
import { ResourceAlarmStates } from './client-working-state';
import { TakeRestart } from './expected-offline';
import type { Client } from './client';

export function ApplyVitals(Target: Client, Vitals: unknown): void {
  // Nothing an outdated client reports is used (RefreshOutdated in ./client-connection).
  const Source = Target.Outdated ? {} : AsRecord(Vitals);
  Target.Vitals = {
    CPU: AsRecord(Source.CPU),
    Ram: AsRecord(Source.Ram),
    Uptime: AsRecord(Source.Uptime),
  };
  Target._observeUptime(UptimeSecondsOf(Target.Vitals.Uptime));
  // Judged on every heartbeat: the sustain window of the usage checks is
  // timed by the readings themselves.
  if (Target._evaluateSystemChecks()) Target._refreshClientHealthState();
  BroadcastManager.emit('ClientUpdated', Target);
}

/**
 * Step every system-check alarm against the latest readings. Returns true
 * when an alarm was raised or cleared, so the caller knows to re-judge health.
 * Cheap enough to run on every report: each step is a few comparisons.
 */
export function EvaluateSystemChecks(Target: Client): boolean {
  const Checks = Target.SystemChecks;
  const Cpu = PercentReading(Target.Vitals.CPU.UsagePercentage);
  const Ram = PercentReading(Target.Vitals.Ram.UsagePercentage);
  // Only a report from this connection is judged: the stored one outlives a
  // disconnect, and heartbeats start before the collectors report again.
  const PowerStatus = Target.HasPowerTelemetry ? Target.PowerStatus : null;
  const Temperatures = Target.HasTemperatureTelemetry ? Target.Temperatures : null;
  const Power = PowerBreaches(Checks.Power, PowerStatus);
  const Thermal = ThermalBreaches(Checks.Thermal, Temperatures);
  const Battery = PowerStatus ? PowerStatus.Battery : null;
  const Hottest = HottestSensor(Temperatures);
  const Uptime = Target.UptimeSeconds;
  let Changed = 0;
  Changed |= Target._stepResourceAlarm(
    'cpu',
    UsageBreach(Checks.Cpu, Cpu),
    Cpu === null ? null : Math.round(Cpu),
    Checks.Cpu ? Checks.Cpu.MaxPercent : null,
    (Checks.Cpu ? Checks.Cpu.SustainSeconds : 0) * 1000
  );
  Changed |= Target._stepResourceAlarm(
    'ram',
    UsageBreach(Checks.Ram, Ram),
    Ram === null ? null : Math.round(Ram),
    Checks.Ram ? Checks.Ram.MaxPercent : null,
    (Checks.Ram ? Checks.Ram.SustainSeconds : 0) * 1000
  );
  Changed |= Target._stepResourceAlarm(
    'uptime',
    UptimeBreach(Checks.Uptime, Uptime),
    Uptime === null ? null : Math.round((Uptime / 86400) * 10) / 10,
    Checks.Uptime ? Checks.Uptime.MaxDays : null,
    0,
    { BootTime: Target.BootTime }
  );
  Changed |= Target._stepResourceAlarm('power', Power.power, 'battery', null, 0, {
    Battery,
  });
  Changed |= Target._stepResourceAlarm(
    'battery',
    Power.battery,
    Battery ? Battery.Percent : null,
    Checks.Power ? Checks.Power.MinBatteryPercent : null,
    0,
    { Battery }
  );
  Changed |= Target._stepResourceAlarm(
    'charging',
    Power.charging,
    Battery ? Battery.Percent : null,
    Checks.Power ? Checks.Power.ChargingBelowPercent : null,
    0,
    { Battery }
  );
  Changed |= Target._stepResourceAlarm(
    'temperature',
    Thermal.temperature,
    Hottest ? Hottest.Celsius : null,
    Checks.Thermal ? Checks.Thermal.MaxCelsius : null,
    0,
    { Sensor: Hottest ? Hottest.Name : null }
  );
  Changed |= Target._stepResourceAlarm(
    'thermal',
    Thermal.thermal,
    Temperatures ? Temperatures.ThermalState : null,
    Checks.Thermal ? Checks.Thermal.MaxThermalState : null,
    0
  );
  Target._publishResourceAlarms();
  return Changed !== 0;
}

export function ReplaceSystemChecks(
  Target: Client,
  Entries: Array<{ Key: ClientSystemCheckKey; Check: SystemCheck }>
): void {
  const Next = EmptySystemChecks();
  for (const Entry of Array.isArray(Entries) ? Entries : []) {
    if (Entry && Entry.Key && Entry.Check) {
      (Next as unknown as Record<string, SystemCheck>)[SystemCheckField(Entry.Key)] = Entry.Check;
    }
  }
  Target.SystemChecks = Next;
  if (Target._evaluateSystemChecks()) Target._refreshClientHealthState();
}

export function MarkSystemCheck(
  Target: Client,
  Key: ClientSystemCheckKey,
  Check: SystemCheck
): void {
  Target.SystemChecks = { ...Target.SystemChecks, [SystemCheckField(Key)]: Check };
  if (Target._evaluateSystemChecks()) Target._refreshClientHealthState();
}

export function UnmarkSystemCheck(Target: Client, Key: ClientSystemCheckKey): void {
  Target.SystemChecks = { ...Target.SystemChecks, [SystemCheckField(Key)]: null };
  if (Target._evaluateSystemChecks()) Target._refreshClientHealthState();
}

/**
 * Publish the active alarms as ResourceAlarms, once per evaluation. The
 * array (and its entries) are only replaced when an alarm or its reading
 * actually changed, so an unchanged heartbeat leaves the reference alone and
 * the push pipeline, audit recorder and serializers can tell nothing moved.
 * Entries are copies: the tracking state mutates its own records in place.
 */
export function PublishResourceAlarms(Target: Client): void {
  const State = ResourceAlarmStates.get(Target);
  const Current = Target.ResourceAlarms;
  let Count = 0;
  let Same = true;
  if (State) {
    for (const Key of RESOURCE_ALARM_KEYS) {
      const Active = State[Key].Active;
      if (!Active) continue;
      const Published = Current[Count++];
      if (
        !Published ||
        Published.Key !== Active.Key ||
        Published.Value !== Active.Value ||
        Published.Threshold !== Active.Threshold ||
        Published.Since !== Active.Since
      ) {
        Same = false;
      }
    }
  }
  if (Same && Count === Current.length) return;
  Target.ResourceAlarms = State ? ActiveResourceAlarms(State).map((Alarm) => ({ ...Alarm })) : [];
}

// Track boot time from uptime, and announce a restart: uptime only ever
// counts up, so a reading well below the last one is a fresh boot. The first
// reading this server sees is a baseline, not a reboot, and because this
// object outlives the connection, the comparison spans the outage a reboot
// causes, which is exactly the window it has to see across.
export function ObserveUptime(Target: Client, UptimeSeconds: number | null): void {
  if (UptimeSeconds === null) return;
  const Previous = Target.UptimeSeconds;
  const PreviousBoot = Target.BootTime;
  Target.UptimeSeconds = UptimeSeconds;
  const Boot = Date.now() - UptimeSeconds * 1000;
  // Round to the minute so a boot time derived a second apart each heartbeat
  // reads (and serializes) as the same instant.
  Target.BootTime = Math.round(Boot / 60000) * 60000;
  const RestartedBy = TakeRestart(Target.UUID, UptimeSeconds);
  if (!IsReboot(Previous, UptimeSeconds)) return;
  Target._emitHealthEvent({
    TriggerTypes: [TRIGGERS.CLIENT_REBOOTED],
    Severity: 'warning',
    Details: {
      BootTime: Target.BootTime,
      PreviousBootTime: PreviousBoot,
      PreviousUptimeSeconds: Previous,
      UptimeSeconds,
      // The script that restarted it, when one of this server's did.
      ...(RestartedBy === null ? {} : { RestartedBy }),
    },
  });
}

// Advance one threshold alarm and announce a change. Returns 1 when the
// alarm was raised or cleared (so the caller knows to re-judge health), else 0.
export function AdvanceResourceAlarm(
  Target: Client,
  Key: ClientResourceAlarmKey,
  Breaching: boolean | null,
  Value: number | string | null,
  Threshold: number | string | null,
  SustainMs: number,
  Extra: Record<string, unknown>
): number {
  let State = ResourceAlarmStates.get(Target);
  if (!State) {
    State = EmptyResourceAlarmState();
    ResourceAlarmStates.set(Target, State);
  }
  // Judged only while connected: an offline machine has no readings.
  const Effective = Target.Online ? Breaching : null;
  const Outcome = StepResourceAlarm(
    State[Key],
    Key,
    Effective,
    Value,
    Threshold,
    SustainMs,
    Date.now()
  );
  if (!Outcome) return 0;
  const Trigger = {
    cpu: TRIGGERS.CPU_USAGE_HIGH,
    ram: TRIGGERS.RAM_USAGE_HIGH,
    uptime: TRIGGERS.UPTIME_HIGH,
    power: TRIGGERS.CRITICAL_POWER_ON_BATTERY,
    battery: TRIGGERS.BATTERY_LOW,
    charging: TRIGGERS.BATTERY_NOT_CHARGING,
    temperature: TRIGGERS.TEMPERATURE_HIGH,
    thermal: TRIGGERS.THERMAL_STATE_HIGH,
  }[Key];
  // Raising alerts; clearing only tells the alert manager the condition has
  // ended (CLIENT_RECOVERED speaks for the client as a whole).
  Target._emitHealthEvent({
    TriggerTypes: Outcome === 'raised' ? [Trigger] : [],
    Severity: 'warning',
    Details: { Metric: Key, Value, Threshold, ...Extra },
    Condition: { Key: `resource:${Key}`, Active: Outcome === 'raised' },
  });
  return 1;
}

export function ResetResourceAlarms(Target: Client): void {
  const State = ResourceAlarmStates.get(Target);
  if (!State) return;
  for (const Key of RESOURCE_ALARM_KEYS) {
    Target._stepResourceAlarm(Key, null, null, null, 0);
  }
  Target._publishResourceAlarms();
}

/**
 * Store a battery / mains / sleep report and derive what changed.
 *
 * Sleep and wake are read from the client's own timestamps rather than from
 * the moment a report lands: a machine going to sleep may not get its last
 * report out, and the one it sends on waking carries both. The first report
 * this server sees is a baseline; an old resume is not news.
 */
export function ApplyPowerStatus(Target: Client, Snapshot: ValidatedPowerStatus): void {
  const Previous = Target.PowerStatus;
  const Next = normalizePowerStatus(Snapshot);
  // A keepalive repeating the stored report changes nothing anyone judges or
  // draws; only its sample time moves (kept in place, so the view keeps its
  // reference and no push goes out for it).
  if (Target._isRepeatReport('power', Next) && Previous) {
    Previous.SampledAt = Next.SampledAt;
    return;
  }
  Target.PowerStatus = Next;
  Target.HasPowerTelemetry = true;

  if (Previous) {
    const Suspended = Next.LastSuspendAt !== null && Next.LastSuspendAt !== Previous.LastSuspendAt;
    const Resumed = Next.LastResumeAt !== null && Next.LastResumeAt !== Previous.LastResumeAt;
    // Both at once means the "going to sleep" report never made it out, so
    // the wake is the news; announcing the sleep after the fact helps no one.
    if (Suspended && !Resumed) {
      Target._emitHealthEvent({
        TriggerTypes: [TRIGGERS.CLIENT_SLEEPING],
        Severity: 'warning',
        Details: { SuspendedAt: Next.LastSuspendAt },
      });
    }
    if (Resumed) {
      Target._emitHealthEvent({
        TriggerTypes: [TRIGGERS.CLIENT_RESUMED],
        Severity: 'info',
        Details: {
          SuspendedAt: Next.LastSuspendAt,
          ResumedAt: Next.LastResumeAt,
          AsleepSeconds:
            Next.LastSuspendAt !== null &&
            Next.LastResumeAt !== null &&
            Next.LastResumeAt >= Next.LastSuspendAt
              ? Math.round((Next.LastResumeAt - Next.LastSuspendAt) / 1000)
              : null,
        },
      });
    }
    if (Previous.OnBattery !== null && Next.OnBattery !== null) {
      if (!Previous.OnBattery && Next.OnBattery) {
        Target._emitHealthEvent({
          TriggerTypes: [TRIGGERS.POWER_ON_BATTERY],
          Severity: 'warning',
          Details: { Battery: Next.Battery },
        });
      } else if (Previous.OnBattery && !Next.OnBattery) {
        Target._emitHealthEvent({
          TriggerTypes: [TRIGGERS.POWER_RESTORED],
          Severity: 'success',
          Details: { Battery: Next.Battery },
        });
      }
    }
  }

  if (Target._evaluateSystemChecks()) Target._refreshClientHealthState();
  BroadcastManager.emit('ClientUpdated', Target);
}

/** Store a temperature report and judge the thermal check against it. */
export function ApplyTemperatures(Target: Client, Snapshot: ValidatedTemperatures): void {
  const Next = normalizeTemperatures(Snapshot);
  if (Target._isRepeatReport('temperatures', Next) && Target.Temperatures) {
    Target.Temperatures.SampledAt = Next.SampledAt;
    return;
  }
  Target.Temperatures = Next;
  Target.HasTemperatureTelemetry = true;
  if (Target._evaluateSystemChecks()) Target._refreshClientHealthState();
  BroadcastManager.emit('ClientUpdated', Target);
}
