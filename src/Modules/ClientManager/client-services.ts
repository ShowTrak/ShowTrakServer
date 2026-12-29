// Services on a Client (./client): the reported list, the monitored ones judged
// against it, and the alerts for one that leaves its expected state or returns
// to it.
//
// The list and the verdicts are held off the Client: it is broadcast as plain
// data, and a list of 900 services has no place in every push of it.
import type { ClientService, ClientServiceView, ServiceStatusView } from '@showtrak/protocol';
import { Manager as BroadcastManager } from '../Broadcast';
import { TRIGGERS } from '../AlertsManager/triggers';
import {
  JudgeService,
  NextServiceVersion,
  buildMonitoredServices,
  buildServiceList,
  type ReportedServices,
  type ServiceVerdict,
} from './services';
import type { Client } from './client';

interface HeldVerdict extends ServiceVerdict {
  Expected: 'running' | 'stopped';
  /** What the alerts last heard, or were spared (see JudgeServices). */
  Faulty: boolean;
  /** An alert was raised for the fault that stands, so its end is news too. */
  Announced: boolean;
}

const Reports = new WeakMap<Client, ReportedServices>();
// Only there once the services were judged on this connection.
const Verdicts = new WeakMap<Client, Map<string, HeldVerdict>>();
// The list version each view was built from.
const ViewVersions = new WeakMap<Client, number>();

const Same = (A: unknown, B: unknown) => JSON.stringify(A) === JSON.stringify(B);

/** Take over what this connection reports and judge the monitored services against it. */
export function ApplyServices(Target: Client, Reported: ReportedServices): void {
  Reports.set(Target, Reported);
  Target.HasServiceTelemetry = Reported.Status.State === 'ok';
  if (RebuildServiceView(Target)) BroadcastManager.emit('ClientUpdated', Target);
}

/** The connection ended: the list stays to look at, but nothing is judged by it. */
export function RetireServices(Target: Client): void {
  Target.HasServiceTelemetry = false;
  Verdicts.delete(Target);
  const Reported = Reports.get(Target);
  if (!Reported) return;
  Reports.set(Target, { ...Reported, SampledAt: null });
  RebuildServiceView(Target, false);
}

/** Another machine takes this client's place: nothing is known of its services. */
export function ForgetServices(Target: Client): void {
  RetireServices(Target);
  Reports.delete(Target);
  Target.ServiceStatus = null;
}

/** One service as last reported, or null. */
export function ReportedService(Target: Client, Key: string): ClientService | null {
  return Reports.get(Target)?.Items.get(Key) ?? null;
}

/** The whole list as it is looked at, or null when none was ever reported. */
export function ListServices(Target: Client): ClientServiceView[] | null {
  const Reported = Reports.get(Target);
  return Reported && Target.ServiceStatus
    ? buildServiceList(Reported, Target.ServiceStatus.Monitored)
    : null;
}

// Judge every monitored service. One that was just marked, or whose condition was
// just changed, starts from what it is now: that is the operator's doing, and on
// their screen, rather than something that happened to it. On the first report of
// a connection there is no such starting point, so a fault found then is raised.
function JudgeServices(Target: Client, Reported: ReportedServices): Map<string, HeldVerdict> {
  const Held = Verdicts.get(Target);
  const Next = new Map<string, HeldVerdict>();
  for (const Critical of Target.CriticalServices) {
    const Kept = Held?.get(Critical.Key);
    const Before = Kept && Kept.Expected === Critical.Expected ? Kept : null;
    const Verdict = JudgeService(
      Reported.Items.get(Critical.Key) ?? null,
      Critical,
      Before,
      Reported.Truncated,
      Date.now()
    );
    Next.set(Critical.Key, {
      Judged: Verdict.Judged,
      Issue: Verdict.Issue,
      MovingSince: Verdict.MovingSince,
      Expected: Critical.Expected,
      Faulty: Before ? Before.Faulty : !!Held && !!Verdict.Issue,
      Announced: Before ? Before.Announced : false,
    });
  }
  // No longer monitored, or for something else: an alert still held for it is off.
  for (const [Key, Entry] of Held ?? []) {
    if (Entry.Announced && Next.get(Key)?.Expected !== Entry.Expected) {
      EmitServiceFault(Target, Key, false);
    }
  }
  Verdicts.set(Target, Next);
  return Next;
}

/**
 * Judge the monitored services and rebuild ServiceStatus. When nothing in it
 * changed the object stays (only its sample time moves), so that nothing is
 * pushed. Returns whether it changed.
 */
export function RebuildServiceView(Target: Client, Refresh = true): boolean {
  const Reported = Reports.get(Target);
  if (!Reported) return false;
  const Judged = Target.HasServiceTelemetry ? JudgeServices(Target, Reported) : null;
  const Before = Target.ServiceStatus;
  const Rebuilt = buildMonitoredServices(Reported, Target.CriticalServices, Judged);
  const SameMonitored = !!Before && Same(Before.Monitored, Rebuilt);
  const SameList = ViewVersions.get(Target) === Reported.Version;
  const Next: ServiceStatusView = {
    SampledAt: Reported.SampledAt,
    Status: Before && Same(Before.Status, Reported.Status) ? Before.Status : Reported.Status,
    Administrator: Reported.Administrator,
    TotalCount: Reported.Items.size,
    NeedsAdministratorCount: Reported.NeedsAdministratorCount,
    // The whole list shows which are monitored too, so that counts as a change.
    Revision: Before && SameMonitored && SameList ? Before.Revision : NextServiceVersion(),
    Monitored: SameMonitored ? Before.Monitored : Rebuilt,
  };
  ViewVersions.set(Target, Reported.Version);
  if (
    Before &&
    (Before.SampledAt === null) === (Next.SampledAt === null) &&
    Before.Revision === Next.Revision &&
    Before.Status === Next.Status &&
    Before.Administrator === Next.Administrator
  ) {
    Before.SampledAt = Next.SampledAt;
    return false;
  }
  Target.ServiceStatus = Next;
  Target.ServiceWarnings = Next.Monitored.flatMap((View) => View.Issues);
  if (Refresh) Target._refreshClientHealthState();
  return true;
}

/**
 * Raise the alerts for services that left their expected state or returned to
 * it. Called whenever the client's health is published, so not while a machine
 * that is still starting up holds its faults back.
 */
export function AnnounceServiceFaults(Target: Client): void {
  const Held = Verdicts.get(Target);
  if (!Held || !Target.HasServiceTelemetry) return;
  for (const [Key, Entry] of Held) {
    const Faulty = !!Entry.Issue;
    if (!Entry.Judged || Entry.Faulty === Faulty) continue;
    Entry.Faulty = Faulty;
    const Told = Entry.Announced;
    Entry.Announced = Faulty;
    if (Faulty || Told) EmitServiceFault(Target, Key, Faulty, true);
  }
}

function EmitServiceFault(Target: Client, Key: string, Active: boolean, Trigger = false): void {
  const Service = Target.ServiceStatus?.Monitored.find((View) => View.Key === Key);
  const TriggerType = Active
    ? TRIGGERS.CRITICAL_SERVICE_FAULT
    : TRIGGERS.CRITICAL_SERVICE_RECOVERED;
  Target._emitHealthEvent({
    TriggerTypes: Trigger ? [TriggerType] : [],
    Severity: Active ? 'warning' : 'success',
    Details: { Service, IsCritical: true },
    Condition: { Key: `service:${Key}`, Active },
  });
}
