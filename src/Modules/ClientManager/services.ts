// Monitored services: the pure half.
//
// Everything here is a function of its arguments: what a report or a change
// makes of the list of services, judging a monitored one against what it should
// be doing, and building the views the renderer draws. ./client-services holds
// the state and calls these.
//
// A service is known by its scope and its case-insensitive name. A machine has
// hundreds, so the full list is never part of the client that is pushed: only
// the monitored ones are (ClientView.ServiceStatus).
//
// An unknown is never a fault, as for every monitored kind: a service that could
// not be read (it needs administrator rights) shows no issue, and says so itself.
import type {
  ClientService,
  ClientServiceView,
  CollectorStatus,
  CriticalService,
  ServiceAdministratorAccess,
  ServiceScope,
  ServiceState,
} from '@showtrak/protocol';
import type { ValidatedServiceDelta, ValidatedServices } from '../SocketValidation';
import { AsRecord } from './normalizers';
import { CollectorStatusOf } from './health';
import type { CriticalKind } from './critical-kind';

/** How a failed service ended: "exit code 1", or "signal 11" (macOS counts signals below zero). */
export function ServiceEnding(ExitCode: number): string {
  return ExitCode < 0 ? `signal ${-ExitCode}` : `exit code ${ExitCode}`;
}

/** As many as one report may carry; changes cannot grow the list beyond it either. */
const MAX_SERVICES = 4096;
const MAX_NAME = 512;

/** How long a service may be starting or stopping before that is a fault. */
export const SERVICE_MOVING_LIMIT_MS = 60_000;

/** The services of one connection, as last reported. Never changed in place. */
export interface ReportedServices {
  /** Null once that connection has ended. */
  SampledAt: number | null;
  Status: CollectorStatus;
  Administrator: ServiceAdministratorAccess;
  /** The list was cut off, so a service that is not in it may still be there. */
  Truncated: boolean;
  /** By key. The last list that could be read, when the last report failed. */
  Items: ReadonlyMap<string, ClientService>;
  NeedsAdministratorCount: number;
  /** A different number for a different list. A new process ID alone is not one. */
  Version: number;
}

let LastVersion = 0;

/** A number no list or view has had before. */
export function NextServiceVersion(): number {
  LastVersion += 1;
  return LastVersion;
}

export function ServiceKey(Service: { Name: string; Scope: ServiceScope }): string {
  return `${Service.Scope}:${Service.Name.toLowerCase()}`;
}

/** The name an operator knows a service by. */
export function ServiceLabel(Service: { Name: string; DisplayName: string | null }): string {
  return Service.DisplayName || Service.Name;
}

// --- Reports --------------------------------------------------------------------

type ReportHead = Pick<ReportedServices, 'SampledAt' | 'Status' | 'Administrator'>;

function HeadOf(Report: ValidatedServices | ValidatedServiceDelta): ReportHead {
  return {
    SampledAt: Report.SampledAt !== null && Report.SampledAt > 0 ? Report.SampledAt : Date.now(),
    Status: CollectorStatusOf(Report.Status),
    Administrator: Report.Administrator,
  };
}

function SameService(A: ClientService | undefined, B: ClientService): boolean {
  return (
    !!A &&
    A.Name === B.Name &&
    A.DisplayName === B.DisplayName &&
    A.State === B.State &&
    A.Startup === B.Startup &&
    A.ExitCode === B.ExitCode &&
    A.BuiltIn === B.BuiltIn &&
    A.NeedsAdministrator === B.NeedsAdministrator
  );
}

function SameServices(
  A: ReadonlyMap<string, ClientService>,
  B: ReadonlyMap<string, ClientService>
): boolean {
  if (A.size !== B.size) return false;
  for (const [Key, Service] of B) if (!SameService(A.get(Key), Service)) return false;
  return true;
}

function WithItems(
  Previous: ReportedServices | null,
  Head: ReportHead,
  Truncated: boolean,
  Items: ReadonlyMap<string, ClientService>
): ReportedServices {
  let NeedsAdministratorCount = 0;
  for (const Service of Items.values()) if (Service.NeedsAdministrator) NeedsAdministratorCount++;
  return {
    ...Head,
    Truncated,
    Items,
    NeedsAdministratorCount,
    Version:
      Previous && SameServices(Previous.Items, Items) ? Previous.Version : NextServiceVersion(),
  };
}

/**
 * What a full report leaves known. One that failed says nothing about which
 * services there are, so the list read before it on this connection stays.
 */
export function ServicesFromReport(
  Previous: ReportedServices | null,
  Report: ValidatedServices
): ReportedServices {
  const Head = HeadOf(Report);
  if (Previous && Head.Status.State !== 'ok') return { ...Previous, ...Head };
  const Items = new Map<string, ClientService>();
  for (const Service of Report.Items) {
    const Key = ServiceKey(Service);
    if (!Items.has(Key)) Items.set(Key, Service);
  }
  return WithItems(Previous, Head, Report.Truncated, Items);
}

/** What a change (or a keepalive, which changes nothing) leaves known. */
export function ServicesWithDelta(
  Previous: ReportedServices,
  Delta: ValidatedServiceDelta
): ReportedServices {
  const Head = HeadOf(Delta);
  if (!Delta.Changed.length && !Delta.Removed.length) return { ...Previous, ...Head };
  const Items = new Map(Previous.Items);
  let Truncated = Previous.Truncated;
  for (const Service of Delta.Removed) Items.delete(ServiceKey(Service));
  for (const Service of Delta.Changed) {
    const Key = ServiceKey(Service);
    if (Items.size >= MAX_SERVICES && !Items.has(Key)) Truncated = true;
    else Items.set(Key, Service);
  }
  return WithItems(Previous, Head, Truncated, Items);
}

// --- Monitored entries --------------------------------------------------------------

function NameOrNull(Value: unknown, Max: number): string | null {
  return typeof Value === 'string' ? Value.trim().slice(0, Max) || null : null;
}

function normalizeServiceKey(Value: unknown): string | null {
  const Match = /^(system|user):\s*(\S.*)$/i.exec(NameOrNull(Value, MAX_NAME + 7) ?? '');
  return Match ? `${Match[1]!.toLowerCase()}:${Match[2]!.toLowerCase()}` : null;
}

/** Normalise a stored or requested monitored entry; null when it cannot be one. */
export function normalizeCriticalServiceEntry(Value: unknown): CriticalService | null {
  const E = AsRecord(Value);
  const Name = NameOrNull(E.Name, MAX_NAME);
  if (!Name || (E.Scope !== 'system' && E.Scope !== 'user')) return null;
  return {
    Key: ServiceKey({ Name, Scope: E.Scope }),
    Name,
    Scope: E.Scope,
    DisplayName: NameOrNull(E.DisplayName, 256),
    Timestamp: Number(E.Timestamp) > 0 ? Number(E.Timestamp) : null,
    Expected: E.Expected === 'stopped' ? 'stopped' : 'running',
  };
}

/**
 * The monitored entry a mark/update request produces. A service that is
 * currently gone can still have its condition edited; a first mark on one the
 * client has never reported is refused.
 */
export function resolveCriticalServiceEntry(
  Request: { Name: string; Scope: ServiceScope; Expected?: 'running' | 'stopped' },
  Live: ClientService | null,
  Existing: CriticalService | null,
  Now: number
): [string | null, CriticalService | null] {
  if (!Live && !Existing) return ['That service is not on this client', null];
  const Name = Live?.Name ?? Existing?.Name ?? Request.Name;
  return [
    null,
    {
      Key: ServiceKey({ Name, Scope: Request.Scope }),
      Name,
      Scope: Request.Scope,
      DisplayName: Live?.DisplayName ?? Existing?.DisplayName ?? null,
      Timestamp: Existing?.Timestamp ?? Now,
      Expected: Request.Expected ?? Existing?.Expected ?? 'running',
    },
  ];
}

/** Services monitored by scope and name (see ./critical-kind). */
export const SERVICE_KIND: CriticalKind<CriticalService> = {
  KeyOf: (Entry) => Entry.Key,
  NormalizeKey: normalizeServiceKey,
  NormalizeEntry: normalizeCriticalServiceEntry,
  Messages: {
    KeyRequired: 'Service name is required',
    SaveFailed: 'Failed to save monitored service',
    RemoveFailed: 'Failed to remove monitored service',
    LookupFailed: 'Failed to determine monitored service status',
  },
};

// --- Judging ------------------------------------------------------------------------

/** What is known of one monitored service at a moment. */
export interface ServiceVerdict {
  /** False while there is nothing to go by: it cannot be read, or has not settled yet. */
  Judged: boolean;
  Issue: string | null;
  /** Since when it has been starting or stopping, or null. */
  MovingSince: number | null;
}

const UNJUDGED: ServiceVerdict = { Judged: false, Issue: null, MovingSince: null };

const RUNNING_FAULTS: Partial<Record<ServiceState, string>> = {
  stopped: 'is stopped',
  paused: 'is paused',
  failed: 'has failed',
};
const STOPPED_FAULTS: Partial<Record<ServiceState, string>> = {
  running: 'is running and should be stopped',
  paused: 'is paused and should be stopped',
};

/**
 * Judge one monitored service. `Service` is null when the client did not report
 * it. One that is starting or stopping keeps the verdict it had, so a restart
 * neither clears a fault early nor raises one, until it has taken too long.
 */
export function JudgeService(
  Service: ClientService | null,
  Critical: CriticalService,
  Before: ServiceVerdict | null,
  Truncated: boolean,
  Now: number
): ServiceVerdict {
  const Label = ServiceLabel(Service?.DisplayName ? Service : Critical);
  const Settled = (Fault: string | null | undefined): ServiceVerdict => ({
    Judged: true,
    Issue: Fault ? `${Label} ${Fault}` : null,
    MovingSince: null,
  });
  if (!Service) {
    if (Truncated) return UNJUDGED;
    return Settled(Critical.Expected === 'running' ? 'is no longer installed' : null);
  }
  if (Service.State === 'unknown') return UNJUDGED;
  if (Service.State === 'starting' || Service.State === 'stopping') {
    // Also when the clock was set back: the wait would otherwise last as long.
    const Since = Math.min(Before?.MovingSince ?? Now, Now);
    if (Now - Since > SERVICE_MOVING_LIMIT_MS) {
      return { ...Settled(`is still ${Service.State}`), MovingSince: Since };
    }
    return { ...(Before ?? UNJUDGED), MovingSince: Since };
  }
  if (Critical.Expected === 'stopped') return Settled(STOPPED_FAULTS[Service.State]);
  const Fault = RUNNING_FAULTS[Service.State];
  return Settled(
    Service.State === 'failed' && Service.ExitCode
      ? `${Fault} (${ServiceEnding(Service.ExitCode)})`
      : Fault
  );
}

// --- Views --------------------------------------------------------------------------

const ByLabel = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

function InNameOrder(Views: ClientServiceView[]): ClientServiceView[] {
  return Views.sort(
    (A, B) => ByLabel.compare(ServiceLabel(A), ServiceLabel(B)) || (A.Key < B.Key ? -1 : 1)
  );
}

/**
 * The monitored services as the client carries them. `Verdicts` is null while
 * nothing is judged: until this connection has reported, or after a failed read.
 */
export function buildMonitoredServices(
  Reported: ReportedServices,
  Criticals: readonly CriticalService[],
  Verdicts: ReadonlyMap<string, ServiceVerdict> | null
): ClientServiceView[] {
  return InNameOrder(
    Criticals.map((Critical) => {
      const Service = Reported.Items.get(Critical.Key);
      const Issue = Verdicts?.get(Critical.Key)?.Issue;
      return {
        ...(Service ?? {
          Name: Critical.Name,
          Scope: Critical.Scope,
          State: 'unknown' as const,
          Startup: null,
          Pid: null,
          ExitCode: null,
        }),
        DisplayName: Service?.DisplayName ?? Critical.DisplayName,
        Key: Critical.Key,
        IsCritical: true,
        Expected: Critical.Expected,
        ...(!Service && Verdicts && !Reported.Truncated ? { Missing: true } : {}),
        Issues: Issue ? [Issue] : [],
      };
    })
  );
}

/** Every service of the client, monitored or not, plus the monitored ones that are gone. */
export function buildServiceList(
  Reported: ReportedServices,
  Monitored: readonly ClientServiceView[]
): ClientServiceView[] {
  const ByKey = new Map(Monitored.map((View) => [View.Key, View]));
  const Views = [...Monitored];
  for (const [Key, Service] of Reported.Items) {
    if (!ByKey.has(Key)) Views.push({ ...Service, Key, IsCritical: false, Issues: [] });
  }
  return InNameOrder(Views);
}
