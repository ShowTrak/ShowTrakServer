// Clients and their groups: the clients in a group, moving them out of a group
// that is gone, and saving the order of a group.
import { CreateLogger } from '../Logger';
import { IsArray } from '@showtrak/protocol/common';
import { Manager as DB } from '../DB';
import { CreateClientsRepository } from '../DB/repositories/clients';
import { Manager as BroadcastManager } from '../Broadcast';
import { Ok, Fail } from '../Utils';
import type { Result } from '@showtrak/protocol';
import type { Client } from './client';
import { RecordEdit } from '../AuditLog/edits';
import { Line, Value } from '../AuditLog/message';
import { AuditStep, GroupTitle } from '../Shared/audit-names';
import { CachedClients, Manager } from './manager-cache';
import { ClientAuditBase } from './manager-audit';

const Logger = CreateLogger('ClientManager');

const ClientsRepo = CreateClientsRepository(DB);

export async function GetClientsInGroup(GroupID: unknown): Promise<Client[]> {
  return CachedClients().filter((c) => c.GroupID === GroupID);
}

// Move all clients from a specific group into the default no-group bucket (null).
export async function MoveGroupToNoGroup(GroupID: unknown): Promise<Result<number>> {
  if (!Manager.Initialized) await Manager.Init();
  const TargetGroupID = Number(GroupID);
  if (!Number.isFinite(TargetGroupID)) return Fail('Invalid GroupID');

  const [Err] = await ClientsRepo.MoveGroupToNoGroup(TargetGroupID);
  if (Err) return Fail('Failed to move clients to no group');

  let Changed = 0;
  for (const Client of CachedClients()) {
    if (Client.GroupID == null) continue;
    if (Number(Client.GroupID) !== TargetGroupID) continue;
    Client.GroupID = null;
    Changed += 1;
  }

  if (Changed > 0) BroadcastManager.emit('ClientListChanged');
  return Ok(Changed);
}

// Ensure all clients reference an existing group; unknown groups are reassigned to null.
export async function ReconcileOrphanedGroups(ValidGroupIDs: unknown): Promise<Result<number>> {
  if (!Manager.Initialized) await Manager.Init();
  const Valid = new Set(
    (Array.isArray(ValidGroupIDs) ? ValidGroupIDs : [])
      .map((ID: unknown) => Number(ID))
      .filter((ID: number) => Number.isFinite(ID))
  );

  let Changed = 0;
  for (const Client of CachedClients()) {
    if (Client.GroupID == null) continue;
    const ClientGroupID = Number(Client.GroupID);
    if (Valid.has(ClientGroupID)) continue;
    await Client.SetGroupID(null, { Silent: true });
    Changed += 1;
  }
  if (Changed > 0) BroadcastManager.emit('ClientListChanged');

  return Ok(Changed);
}

// Run a reorder's writes as one transaction: one commit (and one WAL fsync)
// for the whole drag, instead of one or two per client in the group. The
// per-client setters are unchanged and still emit ClientUpdated for each client
// (SDK consumers see those); their writes, issued inside the transaction's
// context, join it. If a transaction cannot be opened at all, the writes run
// on their own as they always did.
async function InOneCommit(Apply: () => Promise<void>): Promise<void> {
  let Applied = false;
  const [Err] = await DB.WithTransaction(async () => {
    Applied = true;
    await Apply();
  });
  if (!Err) return;
  Logger.error('Failed to commit the group order as one transaction:', Err);
  if (!Applied) await Apply();
}

// Persist a specific order of clients in a group and optionally move clients into that group
// orderedUUIDs: string[] in the desired order. Any client not in orderedUUIDs will retain existing weight.
export async function SetGroupOrder(
  GroupID: unknown,
  orderedUUIDs: readonly string[]
): Promise<Result<boolean>> {
  if (!IsArray(orderedUUIDs)) return Fail('Invalid orderedUUIDs');
  // normalize GroupID null
  const TargetGroupID = (GroupID === undefined ? null : GroupID) as number | string | null;
  const Moved: Client[] = [];
  await InOneCommit(async () => {
    let weight = 10;
    for (const uuid of orderedUUIDs) {
      const [err, client] = await Manager.Get(uuid);
      if (err) continue;
      if (!client) continue;
      // move to target group if needed
      if (client.GroupID !== TargetGroupID) {
        const [MoveErr] = await client.SetGroupID(TargetGroupID, { Silent: true });
        if (!MoveErr) Moved.push(client);
      }
      await client.SetWeight(weight);
      weight += 10;
    }
  });
  // Emit a single list changed after batch
  BroadcastManager.emit('ClientListChanged');
  await RecordGroupMoves(Moved, TargetGroupID);
  return Ok(true);
}

// Like SetGroupOrder but accepts an explicit weight per UUID. Used when ordering
// is shared across multiple entity types (e.g. clients + monitoring targets).
export async function SetGroupOrderWithWeights(
  GroupID: unknown,
  orderedUUIDs: readonly string[],
  weights: readonly number[]
): Promise<Result<boolean>> {
  if (!IsArray(orderedUUIDs) || !IsArray(weights)) return Fail('Invalid input');
  if (orderedUUIDs.length !== weights.length) return Fail('Length mismatch');
  const TargetGroupID = (GroupID === undefined ? null : GroupID) as number | string | null;
  const Moved: Client[] = [];
  await InOneCommit(async () => {
    for (let i = 0; i < orderedUUIDs.length; i++) {
      // i < length, so in bounds.
      const uuid = orderedUUIDs[i]!;
      const w = Number(weights[i]) || 0;
      const [err, client] = await Manager.Get(uuid);
      if (err || !client) continue;
      if (client.GroupID !== TargetGroupID) {
        const [MoveErr] = await client.SetGroupID(TargetGroupID, { Silent: true });
        if (!MoveErr) Moved.push(client);
      }
      await client.SetWeight(w);
    }
  });
  BroadcastManager.emit('ClientListChanged');
  await RecordGroupMoves(Moved, TargetGroupID);
  return Ok(true);
}

// A drag between groups. Reordering within a group is not an edit worth a line.
async function RecordGroupMoves(Moved: Client[], GroupID: unknown): Promise<void> {
  if (!Moved.length) return;
  await AuditStep(async () => {
    const Title = await GroupTitle(GroupID);
    for (const Moving of Moved) {
      RecordEdit({ ...ClientAuditBase(Moving), Summary: Line('Moved to ', Value(Title)) });
    }
  });
}
