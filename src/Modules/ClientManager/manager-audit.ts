// How the ClientManager names a client in the audit log: the entity an entry
// is about, and the hostname a client was adopted under.
import type { Client } from './client';
import { ClientDisplayName } from '../AuditLog/status';

export function ClientAuditBase(Target: Client) {
  return {
    EntityType: 'client' as const,
    EntityID: Target.UUID,
    EntityName: ClientDisplayName(Target),
  };
}

export function PendingHostname(UUID: string): string | null {
  // Lazy: AdoptionManager imports the ClientManager, whose index loads this
  // module.
  const { Manager: AdoptionManager } =
    require('../AdoptionManager') as typeof import('../AdoptionManager');
  const Pending = AdoptionManager.GetClientsPendingAdoption().find(
    (Device) => Device.UUID === UUID
  );
  return Pending && Pending.Hostname !== 'No Hostname Found' ? Pending.Hostname : null;
}
