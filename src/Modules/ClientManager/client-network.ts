// Network interfaces on a Client (./client): the reported list, incremental
// deltas, the judged view and the transitions announced between trusted
// lists. The Client's methods are thin wrappers over these.
import type {
  ValidatedNetworkInterface,
  ValidatedNetworkInterfaceDelta,
} from '../SocketValidation';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { TRIGGERS } from '../AlertsManager/triggers';
import { AsRecord } from './normalizers';
import { buildNetworkView } from './network';
import { diffNetworkInterfaces } from './health';
import type { NormalizedNetworkInterface } from './client-shapes';
import type { Client } from './client';

const Logger = CreateLogger('ClientManager');

// Normalize a reported interface list into the shape carried in RAM. Shared by
// the full-list setter and the delta applier so both paths store identical
// records; a delta that normalized differently would make an interface look
// changed on the next full list and flap forever.
function normalizeNetworkInterfaces(Interfaces: unknown): NormalizedNetworkInterface[] {
  const List: unknown[] = Array.isArray(Interfaces) ? Interfaces : [];
  return List.map((rawIface) => {
    const iface = AsRecord(rawIface);
    return {
      name: iface.name ? String(iface.name) : 'unknown',
      addresses: Array.isArray(iface.addresses)
        ? iface.addresses.map((rawAddr: unknown) => {
            const a = AsRecord(rawAddr);
            return {
              family: a.family,
              address: a.address,
              netmask: a.netmask,
              cidr: a.cidr || null,
              mac: a.mac,
              internal: !!a.internal,
              scopeid: typeof a.scopeid !== 'undefined' ? a.scopeid : null,
            };
          })
        : [],
      // Absent stays absent: it means the client cannot say, which is not the
      // same as null (no router), and the critical router check depends on it.
      ...(iface.gateway !== undefined
        ? { gateway: typeof iface.gateway === 'string' && iface.gateway ? iface.gateway : null }
        : {}),
    };
  });
}

export function RebuildNetworkView(Target: Client, Refresh: boolean): void {
  const Result = buildNetworkView(
    Target.NetworkInterfaces,
    Target.CriticalNetworkInterfaces,
    Target.HasNetworkTelemetry,
    Target.NetworkSampledAt
  );
  Target.NetworkStatus = Result.View;
  Target.MissingCriticalNetworkInterfaces = Result.Missing;
  Target.NetworkWarnings = Result.Warnings;
  if (Refresh) Target._refreshClientHealthState();
}

export function ApplyNetworkInterfaces(
  Target: Client,
  Interfaces: ValidatedNetworkInterface[]
): void {
  try {
    const normalized = normalizeNetworkInterfaces(Interfaces);
    const Previous = Target.NetworkInterfaces;
    const BaselineTrusted = Target.HasNetworkTelemetry;
    if (Target._isRepeatReport('network', normalized) && BaselineTrusted) {
      Target.NetworkSampledAt = Date.now();
      Target.NetworkStatus.SampledAt = Target.NetworkSampledAt;
      return;
    }
    Target.NetworkInterfaces = normalized;
    // The full list is the authority, so it is what makes the critical checks
    // trustworthy on this connection; a delta only amends it.
    Target.HasNetworkTelemetry = true;
    Target.NetworkSampledAt = Date.now();
    Target._rebuildNetworkView();
    if (BaselineTrusted) Target._emitNetworkTransitions(Previous);
    Logger.debug(`Client ${Target.UUID} Network Interfaces updated (${normalized.length})`);
    BroadcastManager.emit('ClientUpdated', Target);
  } catch (e) {
    Logger.error('Failed to set network interfaces for', Target.UUID, e);
  }
}

/**
 * Merge an incremental interface change into the stored list.
 *
 * The full list stays the authority (it arrives on connect and on the
 * periodic resync and REPLACES this state), so a delta only has to describe
 * the step between two samples. Anything it gets wrong is corrected within a
 * resync interval rather than persisting.
 */
export function MergeNetworkInterfaceDelta(
  Target: Client,
  Delta: ValidatedNetworkInterfaceDelta
): void {
  try {
    const D = AsRecord(Delta);
    const byName = new Map<string, NormalizedNetworkInterface>(
      (Array.isArray(Target.NetworkInterfaces) ? Target.NetworkInterfaces : []).map((iface) => [
        iface.name,
        iface,
      ])
    );

    for (const name of Array.isArray(D.Removed) ? D.Removed : []) {
      if (typeof name === 'string') byName.delete(name);
    }
    // Added and Changed are applied identically: both mean "this is the
    // current state of this interface". Distinguishing them would only matter
    // if we rejected an add for something already present, and re-announcing
    // an interface is not an error worth dropping telemetry over.
    for (const key of ['Added', 'Changed'] as const) {
      for (const iface of normalizeNetworkInterfaces(D[key])) {
        byName.set(iface.name, iface);
      }
    }

    const Previous = Target.NetworkInterfaces;
    Target.NetworkInterfaces = Array.from(byName.values());
    Target._forgetReport('network');
    if (Target.HasNetworkTelemetry) Target.NetworkSampledAt = Date.now();
    Target._rebuildNetworkView();
    if (Target.HasNetworkTelemetry) Target._emitNetworkTransitions(Previous);
    Logger.debug(
      `Client ${Target.UUID} Network Interfaces delta applied (${Target.NetworkInterfaces.length} interfaces)`
    );
    BroadcastManager.emit('ClientUpdated', Target);
  } catch (e) {
    Logger.error('Failed to apply network interface delta for', Target.UUID, e);
  }
}

// Interfaces that came up, went down, or changed address or router between
// two trusted lists (see diffNetworkInterfaces for what counts).
export function EmitNetworkTransitions(
  Target: Client,
  Previous: NormalizedNetworkInterface[]
): void {
  const Transitions = diffNetworkInterfaces(
    Previous as Parameters<typeof diffNetworkInterfaces>[0],
    Target.NetworkInterfaces as Parameters<typeof diffNetworkInterfaces>[1]
  );
  const Critical = (Name: string) => Target.IsNetworkInterfaceCritical(Name);
  for (const Iface of Transitions.Up) {
    Target._emitHealthEvent({
      TriggerTypes: [TRIGGERS.NETWORK_INTERFACE_UP],
      Severity: 'info',
      Details: { Interface: Iface, IsCritical: Critical(Iface.Name) },
    });
  }
  for (const Iface of Transitions.Down) {
    const IsCritical = Critical(Iface.Name);
    Target._emitHealthEvent({
      TriggerTypes: IsCritical
        ? [TRIGGERS.NETWORK_INTERFACE_DOWN, TRIGGERS.CRITICAL_NETWORK_INTERFACE_DOWN]
        : [TRIGGERS.NETWORK_INTERFACE_DOWN],
      Severity: 'warning',
      Details: { Interface: Iface, IsCritical },
    });
  }
  for (const Change of Transitions.AddressChanged) {
    Target._emitHealthEvent({
      TriggerTypes: [TRIGGERS.NETWORK_ADDRESS_CHANGED],
      Severity: 'warning',
      Details: { Interface: Change, IsCritical: Critical(Change.Name) },
    });
  }
  for (const Change of Transitions.GatewayChanged) {
    Target._emitHealthEvent({
      TriggerTypes: [TRIGGERS.NETWORK_GATEWAY_CHANGED],
      Severity: 'warning',
      Details: { Interface: Change, IsCritical: Critical(Change.Name) },
    });
  }
}
