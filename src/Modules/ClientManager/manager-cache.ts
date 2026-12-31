// The ClientManager's hot cache of Client instances (the list and its UUID
// index), the Manager object the manager-* siblings reach each other through,
// and the operations that read or rebuild the cache as a whole: lookups, the
// start-up load, a reset, and replacing a client's UUID.
import { CreateLogger } from '../Logger';
import { Manager as DB } from '../DB';
import { CreateClientsRepository } from '../DB/repositories/clients';
import { Manager as SecureTransport } from '../SecureTransport';
import { Manager as BroadcastManager } from '../Broadcast';
import * as SlugService from '../Slug';
import { Ok, Fail } from '../Utils';
import type { Result } from '@showtrak/protocol';
import { Client } from './client';
import { ForgetServices } from './client-services';
import { RecordEdit } from '../AuditLog/edits';
import { Device, Entity, Line } from '../AuditLog/message';
import { ClientDisplayName } from '../AuditLog/status';
import { AuditStep } from '../Shared/audit-names';
import {
  CLIENT_SIDE_INDEXES,
  CRITICAL_INDEXES,
  MacAddresses,
  applyCriticalState,
} from './manager-monitored';
import { ClientAuditBase, PendingHostname } from './manager-audit';
import type { ClientManagerType } from './index';

const Logger = CreateLogger('ClientManager');

const ClientsRepo = CreateClientsRepository(DB);

// Assigned method-by-method in ./index; the assertion lets that incremental
// style stand while every assignment is still checked against the interface
// member.
export const Manager = {} as ClientManagerType;

// Hot cache of Client instances reflecting current state
let ClientList: Client[] = [];
export const ClientIndex = new Map<string, Client>();

// The cached list itself (not a copy), for the siblings that read it. Only this
// module replaces it.
export function CachedClients(): Client[] {
  return ClientList;
}

export function IsOutdated(UUID: string): boolean {
  return ClientIndex.get(UUID)?.Outdated === true;
}

// Whether the cache is known to hold every client row. True once Init has
// loaded the table; every later insert (Create, CreateUnassigned, Replace) goes
// through the cache too. False before that and between ClearCache and the next
// Init (a show switch), when a miss still falls back to the database. While it
// holds, a miss is a definitive "not a client": a show's worth of unknown
// machines heartbeating after a switch costs a Map lookup, not three queries.
let CacheAuthoritative = false;

export function IsCacheAuthoritative(): boolean {
  return Manager.Initialized && CacheAuthoritative;
}

function rebuildClientIndex() {
  ClientIndex.clear();
  for (const Entry of ClientList) {
    if (!Entry || !Entry.UUID) continue;
    ClientIndex.set(Entry.UUID, Entry);
  }
}

// Insert TargetClient into the cache, or (if an instance for its UUID already
// resides) return that resident instance and discard the newcomer. `added`
// reports whether an insert happened (drives the ClientListChanged emit);
// `client` is always the authoritative cached instance. Returning the resident
// closes the race where two concurrent hydrations of the same UUID would each
// keep their own detached copy and mutate an orphan.
export function adoptIntoCache(TargetClient: Client): { client: Client; added: boolean } {
  const Existing = TargetClient && TargetClient.UUID ? ClientIndex.get(TargetClient.UUID) : null;
  if (Existing) return { client: Existing, added: false };
  if (!TargetClient || !TargetClient.UUID) return { client: TargetClient, added: false };
  ClientList.push(TargetClient);
  ClientIndex.set(TargetClient.UUID, TargetClient);
  return { client: TargetClient, added: true };
}

export function addClientToCache(TargetClient: Client) {
  return adoptIntoCache(TargetClient).added;
}

export function removeClientFromCache(UUID: string) {
  const Cached = ClientIndex.get(UUID);
  if (!Cached) return false;
  // Stand down the start-up window timer with the client it belongs to, so a
  // deleted client cannot broadcast an update seconds after it stopped existing.
  Cached._clearStartupGraceTimer();
  ClientIndex.delete(UUID);
  ClientList = ClientList.filter((Client) => Client.UUID !== UUID);
  return true;
}

function replaceUUIDInValue(Value: unknown, OldUUID: string, NewUUID: string): unknown {
  if (typeof Value === 'string') {
    return Value === OldUUID ? NewUUID : Value;
  }
  if (Array.isArray(Value)) {
    return Value.map((Entry) => replaceUUIDInValue(Entry, OldUUID, NewUUID));
  }
  if (Value && typeof Value === 'object') {
    const Next: Record<string, unknown> = {};
    for (const [Key, Entry] of Object.entries(Value)) {
      Next[Key] = replaceUUIDInValue(Entry, OldUUID, NewUUID);
    }
    return Next;
  }
  return Value;
}

export async function ReplaceClient(
  CurrentUUID: unknown,
  ReplacementUUID: unknown
): Promise<Result<Client>> {
  const OldUUID = String(CurrentUUID || '').trim();
  const NewUUID = String(ReplacementUUID || '').trim();
  if (!OldUUID || !NewUUID) return Fail('Client UUID is required');
  if (OldUUID === NewUUID) return Fail('Replacement client must be different');

  const [OldErr, ExistingClient] = await Manager.Get(OldUUID);
  if (OldErr || !ExistingClient) return Fail('Current client not found');
  if (ExistingClient.Online) return Fail('Current client must be offline before replacement');

  const NewExists = await Manager.Exists(NewUUID);
  if (NewExists === null) return Fail('Replacement client could not be looked up');
  if (NewExists) return Fail('Replacement client is already adopted');

  const [TxErr] = await ClientsRepo.ReplaceClientUUID(OldUUID, NewUUID, (Value) =>
    replaceUUIDInValue(Value, OldUUID, NewUUID)
  );

  if (TxErr) {
    Logger.error('Failed to replace client UUID', TxErr);
    return Fail('Failed to replace client');
  }

  // As with any adoption (see Create), keys on record from before do not count.
  SecureTransport.ForgetClientKey(OldUUID);
  SecureTransport.ForgetClientKey(NewUUID);

  ExistingClient.UUID = NewUUID;
  // What the old machine reported about its scripts and services says nothing about the new one.
  ExistingClient.SetScriptsFingerprint(null);
  ForgetServices(ExistingClient);
  // The transaction above already cleared the column; mirror it in the cached
  // entity so the slot stops rendering as unassigned without waiting for a
  // restart to re-hydrate from the row.
  ExistingClient.SetUnassigned(false);
  // The list as it is now: a client may have been adopted during the transaction.
  ClientList = ClientList.filter((Client) => Client.UUID !== OldUUID && Client.UUID !== NewUUID);
  ClientList.push(ExistingClient);
  rebuildClientIndex();

  for (const Index of CRITICAL_INDEXES) Index.rekeyClient(OldUUID, NewUUID);
  // MAC addresses cannot be re-keyed in memory the way the critical indexes are:
  // ReplaceClientUUID drops the old slot's *reported* addresses (they describe
  // the machine being replaced) while carrying its manual ones across, so the
  // in-RAM set no longer mirrors a straight move. Reload it from the rows the
  // transaction actually left behind.
  await MacAddresses.load();

  applyCriticalState(ExistingClient);

  BroadcastManager.emit('ClientListChanged');
  BroadcastManager.emit('ClientUpdated', ExistingClient);
  BroadcastManager.emit('AlertRuleListChanged');
  // The transaction also rewrote tag scopes, script whitelists and FOG's task
  // history. None of their managers cache those rows server-side (each read goes
  // to the DB), so refreshing means re-pushing what the UIs hold: the tag list,
  // the whitelist-decorated script catalog (from cache, fingerprint unchanged,
  // so no redeploy) and the FOG task panel.
  BroadcastManager.emit('TagListChanged');
  BroadcastManager.emit('ScriptsUpdated');
  BroadcastManager.emit('FogTasksUpdated');
  await AuditStep(() => {
    const Hostname = PendingHostname(NewUUID);
    RecordEdit({
      ...ClientAuditBase(ExistingClient),
      Summary: Line(
        'Replaced ',
        Entity(ClientDisplayName(ExistingClient)),
        Hostname ? ' with ' : ' with a new device',
        Hostname ? Device(Hostname) : null
      ),
      Details: [`Previous client ID ${OldUUID}`],
    });
  });
  return Ok(ExistingClient);
}

// Truthy existence check: prefer cache, fallback to DB. Null when the database
// could not say: a client must not be told it is unknown here because of that.
export async function Exists(UUID: string): Promise<boolean | null> {
  // Check in memory first
  const CachedClient = ClientIndex.get(UUID);
  if (CachedClient) return true;
  if (IsCacheAuthoritative()) return false;
  // If not found in memory, check in database
  const [Err, Client] = await ClientsRepo.GetByUUID(UUID);
  if (Err) return null;
  return !!Client;
}

// Fetch a Client object (cached or hydrated); callers should not mutate DB-only fields directly
export async function Get(UUID: string): Promise<Result<Client>> {
  // No Init() warm-up here on purpose: unlike GetAll (which must return the
  // whole list), a single Get is fully served by the cache-then-DB path below,
  // and Init() rebuilds ClientList from DB rows, which would discard any live
  // cached instance (and its runtime-only online/vitals state) mid-session.
  // Check in memory first
  const CachedClient = ClientIndex.get(UUID);
  if (CachedClient) {
    return Ok(CachedClient);
  }
  if (IsCacheAuthoritative()) return Fail('Client Not Found');
  // If not found in memory, hydrate from the database and adopt the instance
  // into the cache so callers mutate the resident copy, not a detached orphan.
  const [Err, Row] = await ClientsRepo.GetByUUID(UUID);
  if (Err) return Fail('Failed to fetch client');
  if (!Row) return Fail('Client Not Found');
  const { client } = adoptIntoCache(applyCriticalState(new Client(Row)));
  return Ok(client);
}

// Resolve a real client by slug (case-insensitive). Ensures the cache is warm so
// OSC lookups made before any UI has rendered still resolve.
export async function GetBySlug(Slug: string): Promise<Client | null> {
  if (!Slug) return null;
  if (!Manager.Initialized) await Manager.Init();
  const Lower = String(Slug).toLowerCase();
  return ClientList.find((C) => (C.Slug || '').toLowerCase() === Lower) || null;
}

// Assign generated unique slugs to any client row still lacking one (e.g. rows
// created before slugs existed). Idempotent; run once on boot.
export async function BackfillSlugs(): Promise<number> {
  if (!Manager.Initialized) await Manager.Init();
  let Count = 0;
  for (const Client of ClientList) {
    if (Client.Slug) continue;
    const Slug = await SlugService.GenerateUniqueClientSlug(
      Client.Hostname || Client.Nickname || 'client',
      SlugService.ClientOwner(Client.UUID)
    );
    const [Err] = await Client.SetSlug(Slug);
    if (!Err) Count++;
  }
  if (Count) Logger.log(`Back-filled slugs for ${Count} client(s)`);
  return Count;
}

// The load in progress, if there is one, and how often the cache was cleared: a
// load that was overtaken by a clear read the show that is being left.
let Loading: Promise<void> | null = null;
let Clears = 0;

// Warm the cache from DB so early UI renders have data. Everybody asking at once
// (the window, the first client to connect) waits for the same load: a second
// one would replace the entries the first had just handed out.
export function Init(): Promise<void> {
  if (Loading) return Loading;
  const Started = Load().finally(() => {
    if (Loading === Started) Loading = null;
  });
  Loading = Started;
  return Started;
}

// Resolves once the client list is in memory, loading it if nobody has yet. The
// database is waited for first: on the first start after an update its tables may
// still be being brought up to date. Never rejects: a database that cannot be
// opened is reported where it is opened, and nothing is gained by holding
// clients back for it.
export async function WhenLoaded(): Promise<void> {
  if (Manager.Initialized) return;
  try {
    await DB.Ready();
    if (!Manager.Initialized) await Manager.Init();
  } catch (Err) {
    Logger.error('Failed to load the client list:', Err);
  }
}

async function Load(): Promise<void> {
  const ClearsAtStart = Clears;
  for (const Index of CLIENT_SIDE_INDEXES) await Index.load();
  const [Err, Clients] = await ClientsRepo.GetAll();
  if (Clears !== ClearsAtStart) return Init();
  if (Err || !Clients) {
    Manager.Initialized = true;
    // The read failed, so the empty cache proves nothing: misses keep asking
    // the database.
    CacheAuthoritative = false;
    ClientList = [];
    rebuildClientIndex();
    return;
  }
  ClientList = Clients.map((row) => applyCriticalState(new Client(row))); // Update in-memory list
  rebuildClientIndex();
  CacheAuthoritative = true;
  BroadcastManager.emit('ClientListChanged');
  Manager.Initialized = true;
  // These entries know nothing of the clients already connected (one can
  // connect before this first runs, and all of them stay connected while
  // another show is opened). Being online comes back with the next heartbeat;
  // what a connection says only once is put back by whoever holds it.
  BroadcastManager.emit(
    'ClientListLoaded',
    ClientList.map((Entry) => Entry.UUID)
  );
  return;
}

// Snapshot the current list; ensures cache is initialized first.
// Return a shallow copy so callers can sort/splice/filter the result without
// corrupting the internal ClientList array (the elements are still the live
// resident client instances, which is intentional).
export async function GetAll(): Promise<Result<Client[]>> {
  if (!Manager.Initialized) await Manager.Init();
  return Ok([...ClientList]);
}

export async function ClearCache(): Promise<void> {
  Clears += 1;
  Loading = null;
  for (const Cached of ClientList) Cached._clearStartupGraceTimer();
  ClientList = [];
  rebuildClientIndex();
  for (const Index of CLIENT_SIDE_INDEXES) Index.clear();
  CacheAuthoritative = false;
  Manager.Initialized = false;
  return;
}
