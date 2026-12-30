// The background services a client reports: the full list and the changes to it.
// Part of the client-agent namespace validation (./index).
//
// A machine has hundreds of services, so one malformed entry is left out rather
// than costing the whole report; a report that is not one at all still fails.
import type {
  ClientService,
  ServiceAdministratorAccess,
  ServiceScope,
  ServiceStartup,
  ServiceState,
} from '@showtrak/protocol';
import {
  fail,
  isPlainObject,
  normalizeBoundedArray,
  normalizeOptionalFiniteNumber,
} from '../Validation/primitives';
import { CollectorStatus } from './telemetry-payloads';

// A client cuts its list off well below this; it only bounds abuse.
export const MAX_SERVICES = 4096;
export const MAX_SERVICE_NAME = 512;

const STATES: ReadonlySet<unknown> = new Set<ServiceState>([
  'running',
  'stopped',
  'starting',
  'stopping',
  'paused',
  'failed',
  'unknown',
]);
const STARTUPS: ReadonlySet<unknown> = new Set<ServiceStartup>([
  'automatic',
  'delayed',
  'manual',
  'disabled',
]);
const ADMINISTRATOR: ReadonlySet<unknown> = new Set<ServiceAdministratorAccess>([
  'not-needed',
  'used',
  'not-installed',
  'start-failed',
  'unsupported',
]);

function TextOrNull(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) || null : null;
}

function WholeOrNull(value: unknown): number | null {
  return Number.isSafeInteger(value) ? (value as number) : null;
}

// What identifies a service, or null for an entry that names none.
function Identity(value: unknown): { Name: string; Scope: ServiceScope } | null {
  if (!isPlainObject(value)) return null;
  const Name = TextOrNull(value.Name, MAX_SERVICE_NAME);
  if (!Name || (value.Scope !== 'system' && value.Scope !== 'user')) return null;
  return { Name, Scope: value.Scope };
}

function Service(value: unknown): ClientService[] {
  const ID = Identity(value);
  if (!ID) return [];
  const S = value as Record<string, unknown>;
  const Pid = WholeOrNull(S.Pid);
  return [
    {
      ...ID,
      DisplayName: TextOrNull(S.DisplayName, 256),
      State: STATES.has(S.State) ? (S.State as ServiceState) : 'unknown',
      Startup: STARTUPS.has(S.Startup) ? (S.Startup as ServiceStartup) : null,
      Pid: Pid !== null && Pid > 0 ? Pid : null,
      ExitCode: WholeOrNull(S.ExitCode),
      ...(S.BuiltIn === true ? { BuiltIn: true } : {}),
      ...(S.NeedsAdministrator === true ? { NeedsAdministrator: true } : {}),
    },
  ];
}

function ServiceList(value: unknown, fieldName: string): ClientService[] {
  return normalizeBoundedArray(value ?? [], fieldName, { maxItems: MAX_SERVICES }).flatMap(Service);
}

// An answer this server does not know asks nothing of the operator.
function AdministratorAccess(value: unknown): ServiceAdministratorAccess {
  return ADMINISTRATOR.has(value) ? (value as ServiceAdministratorAccess) : 'not-needed';
}

/** The client's `Services` snapshot. */
export function Services(value: unknown) {
  if (!isPlainObject(value)) fail('Services payload must be an object');
  return {
    SampledAt: normalizeOptionalFiniteNumber(value.SampledAt, 'SampledAt'),
    Status: CollectorStatus(value.Status, 'Status'),
    Administrator: AdministratorAccess(value.Administrator),
    Items: ServiceList(value.Items, 'Items'),
    Truncated: value.Truncated === true,
  };
}

/** The client's `ServiceDelta`: what changed, or a keepalive with both lists empty. */
export function ServiceDelta(value: unknown) {
  if (!isPlainObject(value)) fail('ServiceDelta payload must be an object');
  return {
    SampledAt: normalizeOptionalFiniteNumber(value.SampledAt, 'SampledAt'),
    Status: CollectorStatus(value.Status, 'Status'),
    Administrator: AdministratorAccess(value.Administrator),
    Changed: ServiceList(value.Changed, 'Changed'),
    Removed: normalizeBoundedArray(value.Removed ?? [], 'Removed', {
      maxItems: MAX_SERVICES,
    }).flatMap((item) => Identity(item) ?? []),
  };
}
