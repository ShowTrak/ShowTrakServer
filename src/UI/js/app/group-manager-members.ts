// Group Manager membership: which clients, dummy clients and monitors belong
// to a group (null being the default group), for the overview's member counts
// and the editor's member list, and the editor's member rows. Split out of
// group-manager.ts, which re-exports all of it.
import { Safe } from './utils';
import { DummyClients, GroupUUIDCache, MonitoringTargets, __LastClients } from './state';
import type { ClientView } from '@showtrak/protocol';

/** A member row shown in the group-manager overview list. */
interface GroupManagerMember {
  Kind: string;
  ID: string;
  DisplayName: string;
  Subtitle: string;
}

/** An entity row shown in the group-manager editor member list. */
interface GroupManagerEntity {
  Kind: string;
  ID: string;
  Name: string;
  Hostname: string;
  IP: string;
}

export function GroupManagerInGroup(
  EntityGroupID: number | null | undefined,
  GroupID: number | null
) {
  if (GroupID == null) return EntityGroupID == null;
  if (EntityGroupID == null) return false;
  return Number(EntityGroupID) === Number(GroupID);
}

export function GetGroupManagerMembers(GroupID: number | null) {
  const Members: GroupManagerMember[] = [];

  const Clients = Array.isArray(__LastClients) ? __LastClients : [];
  for (const Client of Clients) {
    if (!GroupManagerInGroup(Client.GroupID, GroupID)) continue;
    const UUID = String(Client.UUID || '').trim();
    if (!UUID) continue;
    const DisplayName =
      (Client.Nickname && String(Client.Nickname).trim()) ||
      (Client.Hostname && String(Client.Hostname).trim()) ||
      (Client.IP && String(Client.IP).trim()) ||
      UUID;
    Members.push({
      Kind: 'client',
      ID: UUID,
      DisplayName,
      Subtitle: UUID,
    });
  }

  const Dummies = Array.isArray(DummyClients) ? DummyClients : [];
  for (const Dummy of Dummies) {
    if (!GroupManagerInGroup(Dummy.GroupID, GroupID)) continue;
    const UUID = String(Dummy.UUID || '').trim();
    if (!UUID) continue;
    const DummyID = String(Dummy.DummyID || '').trim();
    Members.push({
      Kind: 'dummy',
      ID: UUID,
      DisplayName: String(Dummy.Nickname || DummyID || 'Dummy').trim(),
      Subtitle: `Dummy: ${DummyID || UUID}`,
    });
  }

  const Targets = Array.isArray(MonitoringTargets) ? MonitoringTargets : [];
  for (const Target of Targets) {
    if (!GroupManagerInGroup(Target.GroupID, GroupID)) continue;
    const TargetID = Number(Target.TargetID);
    if (!Number.isFinite(TargetID)) continue;
    const Address = String(Target.Address || '').trim();
    Members.push({
      Kind: 'monitor',
      ID: String(TargetID),
      DisplayName: String(Target.Nickname || Address || `Monitor ${TargetID}`).trim(),
      Subtitle: `Monitor: ${Address || `#${TargetID}`}`,
    });
  }

  return Members;
}

export function GetGroupManagerClients(GroupID: number | null) {
  const Clients = Array.isArray(__LastClients) ? __LastClients : [];
  return Clients.filter((Client) => GroupManagerInGroup(Client.GroupID, GroupID)).sort(
    (a, b) => (a.Weight || 0) - (b.Weight || 0)
  );
}

export async function ResolveGroupManagerClients(GroupID: number | null) {
  const CachedClients = GetGroupManagerClients(GroupID);
  const CacheByUUID = new Map(
    CachedClients.map((Client): [string, ClientView] => [
      String(Client && Client.UUID ? Client.UUID : '').trim(),
      Client,
    ]).filter(([UUID]) => UUID.length > 0)
  );

  const CachedGroupUUIDs = GroupUUIDCache.get(`${GroupID}`);
  const GroupUUIDs: unknown[] = Array.isArray(CachedGroupUUIDs) ? CachedGroupUUIDs : [];
  const OrderedUUIDs = Array.from(
    new Set(GroupUUIDs.map((UUID) => String(UUID || '').trim()).filter((UUID) => UUID.length > 0))
  );

  const MissingUUIDs = OrderedUUIDs.filter((UUID) => !CacheByUUID.has(UUID));
  if (MissingUUIDs.length) {
    const Loaded = await Promise.all(
      MissingUUIDs.map(async (UUID) => {
        try {
          return await window.API.GetClient(UUID);
        } catch {
          return null;
        }
      })
    );

    for (const Client of Loaded) {
      if (!Client || !Client.UUID) continue;
      if (!GroupManagerInGroup(Client.GroupID, GroupID)) continue;
      CacheByUUID.set(String(Client.UUID).trim(), Client);
    }
  }

  const OrderedClients: ClientView[] = [];
  const Seen = new Set<string>();
  for (const UUID of OrderedUUIDs) {
    const Client = CacheByUUID.get(UUID);
    if (!Client) continue;
    OrderedClients.push(Client);
    Seen.add(UUID);
  }

  for (const Client of CachedClients) {
    const UUID = String(Client && Client.UUID ? Client.UUID : '').trim();
    if (!UUID || Seen.has(UUID)) continue;
    OrderedClients.push(Client);
  }

  return OrderedClients;
}

export async function ResolveGroupManagerEntities(GroupID: number | null) {
  const Entities: GroupManagerEntity[] = [];

  const Clients = await ResolveGroupManagerClients(GroupID);
  for (const Client of Clients) {
    const UUID = String(Client && Client.UUID ? Client.UUID : '').trim();
    if (!UUID) continue;
    const Name =
      (Client.Nickname && String(Client.Nickname).trim()) ||
      (Client.Hostname && String(Client.Hostname).trim()) ||
      (Client.IP && String(Client.IP).trim()) ||
      UUID;
    const Hostname = String(Client && Client.Hostname ? Client.Hostname : '-').trim() || '-';
    const IP = String(Client && Client.IP ? Client.IP : '-').trim() || '-';
    Entities.push({
      Kind: 'client',
      ID: UUID,
      Name,
      Hostname,
      IP,
    });
  }

  let Dummies = Array.isArray(DummyClients) ? DummyClients : [];
  if (!Dummies.length) {
    try {
      Dummies = (await window.API.GetAllDummyClients()) || [];
    } catch {
      Dummies = [];
    }
  }
  for (const Dummy of Dummies) {
    if (!GroupManagerInGroup(Dummy.GroupID, GroupID)) continue;
    const UUID = String(Dummy && Dummy.UUID ? Dummy.UUID : '').trim();
    if (!UUID) continue;
    const DummyID = String(Dummy && Dummy.DummyID ? Dummy.DummyID : '').trim();
    const Name = String(Dummy && Dummy.Nickname ? Dummy.Nickname : DummyID || 'Dummy').trim();
    const Hostname = DummyID || '-';
    const IP = String(Dummy && Dummy.IP ? Dummy.IP : '-').trim() || '-';
    Entities.push({
      Kind: 'dummy',
      ID: UUID,
      Name,
      Hostname,
      IP,
    });
  }

  let Targets = Array.isArray(MonitoringTargets) ? MonitoringTargets : [];
  if (!Targets.length) {
    try {
      Targets = (await window.API.GetAllMonitoringTargets()) || [];
    } catch {
      Targets = [];
    }
  }
  for (const Target of Targets) {
    if (!GroupManagerInGroup(Target.GroupID, GroupID)) continue;
    const TargetID = Number(Target && Target.TargetID);
    if (!Number.isFinite(TargetID)) continue;
    const Address = String(Target && Target.Address ? Target.Address : '').trim();
    const Name = String((Target && Target.Nickname) || Address || `Monitor ${TargetID}`).trim();
    Entities.push({
      Kind: 'monitor',
      ID: String(TargetID),
      Name,
      Hostname: Address || '-',
      IP: Address || '-',
    });
  }

  return Entities;
}

export function RenderGroupManagerEditorClientRows(
  Entities: GroupManagerEntity[] = [],
  GroupID: number
) {
  if (!Entities.length) {
    return '<div class="text-muted text-sm">No members in this group.</div>';
  }

  return Entities.map(({ Kind, ID, Name, Hostname, IP }) => {
    const EntityKind = String(Kind || 'client').toLowerCase();
    const EntityID = String(ID || '').trim();
    if (!EntityID) return '';

    return `
      <div class="group-manager-member-row group-manager-client-row d-flex align-items-center">
        <span class="group-manager-client-col group-manager-client-col-name text-light text-truncate">${Safe(
          Name
        )}</span>
        <span class="group-manager-client-col group-manager-client-col-hostname text-muted text-truncate">${Safe(
          Hostname
        )}</span>
        <span class="group-manager-client-col group-manager-client-col-ip text-muted text-truncate">${Safe(
          IP
        )}</span>
        <span class="group-manager-client-col group-manager-client-col-action text-end">
          <button
            type="button"
            class="btn btn-sm group-manager-member-remove GROUP_MANAGER_MEMBER_REMOVE"
            data-groupid="${GroupID}"
            data-kind="${Safe(EntityKind)}"
            data-id="${Safe(EntityID)}"
            title="Remove from group"
            aria-label="Remove from group"
          >
            <i class="bi bi-dash-lg"></i>
          </button>
        </span>
      </div>
    `;
  }).join('');
}
