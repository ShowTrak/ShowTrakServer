// What the HTTP read API (./http-read-api) lists and filters: every client,
// monitor, dummy and FreeKiosk terminal as one list of entities, and the groups
// and tags they belong to.
import { Manager as ClientManager } from '../ClientManager';
import { Manager as GroupManager } from '../GroupManager';
import { Manager as TagManager } from '../TagManager';
import { Manager as MonitoringTargetManager } from '../MonitoringTargetManager';
import { Manager as DummyClientManager } from '../DummyClientManager';
import { Manager as FreeKioskManager } from '../FreeKioskManager';
import { ScopeCoversEntity, type ScopeShape, type ScopeTag } from '../ScopeMatching';
import { FormatClientVersionLabel, ToPublicGroup } from './serializers';
import type { GroupView } from '@showtrak/protocol';
import { ApiFailure } from './http-read-api-query';
import type { Row } from './http-read-api-query';

// --- Entities (clients, monitors, dummies, FreeKiosk terminals) -------------

type EntityType = 'Remote' | 'Monitoring' | 'Dummy' | 'FreeKiosk';
const STATUSES = ['ONLINE', 'DEGRADED', 'OFFLINE', 'IDLE'] as const;
type EntityStatus = (typeof STATUSES)[number];

/**
 * A listed entity as /API/Clients has always returned it: the source object
 * spread as is, plus Type and Status (and VersionLabel for a ShowTrak Client).
 * ScopedID is the one key every type answers to: the UUID, or monitor:<TargetID>
 * for a monitor, which is also how tag scopes name it.
 */
type Entity = Row & {
  Type: EntityType;
  ScopedID: string;
  Status: EntityStatus;
};

// The subset of fields the status projection reads from a listed entity.
interface StatusSource {
  Type?: unknown;
  State?: unknown;
  Online?: unknown;
  Degraded?: unknown;
}

function ComputeStatus(Entity: StatusSource, Type: EntityType): EntityStatus {
  if (Type === 'Dummy' && String((Entity && Entity.State) || '').toUpperCase() === 'IDLE') {
    return 'IDLE';
  }
  if (Entity && Entity.Online && Entity.Degraded) return 'DEGRADED';
  if (Entity && Entity.Online) return 'ONLINE';
  return 'OFFLINE';
}

function CanonicalType(Value: unknown): EntityType | null {
  const Normalized = String(Value || '')
    .trim()
    .toUpperCase();
  if (Normalized === 'REMOTE' || Normalized === 'CLIENT') return 'Remote';
  if (Normalized === 'MONITORING' || Normalized === 'MONITOR') return 'Monitoring';
  if (Normalized === 'DUMMY') return 'Dummy';
  if (Normalized === 'FREEKIOSK' || Normalized === 'KIOSK') return 'FreeKiosk';
  return null;
}

/** The slug an entity is addressed by (a dummy's is its DummyID). */
function EntitySlug(E: Row): string | null {
  const Slug = E.Slug ?? (E.Type === 'Dummy' ? E.DummyID : null);
  return Slug === null || Slug === undefined || Slug === '' ? null : String(Slug);
}

async function CollectEntities(): Promise<Entity[]> {
  const [ClientsErr, Clients] = await ClientManager.GetAll();
  if (ClientsErr) {
    throw new ApiFailure(500, 'REMOTE_CLIENTS_FETCH_FAILED', 'Failed to fetch remote clients');
  }
  // Credential-masked: the HTTP API is unauthenticated.
  const [TargetsErr, Targets] = await MonitoringTargetManager.GetAllRedacted();
  if (TargetsErr) {
    throw new ApiFailure(500, 'MONITORING_TARGETS_FETCH_FAILED', 'Failed to fetch monitors');
  }
  const [DummiesErr, Dummies] = await DummyClientManager.GetAll();
  if (DummiesErr) {
    throw new ApiFailure(500, 'DUMMY_CLIENTS_FETCH_FAILED', 'Failed to fetch dummy clients');
  }
  const [KiosksErr, Kiosks] = await FreeKioskManager.GetAll();
  if (KiosksErr) {
    throw new ApiFailure(
      500,
      'FREEKIOSK_TERMINALS_FETCH_FAILED',
      'Failed to fetch FreeKiosk terminals'
    );
  }

  const Remote = (Clients || []).map((Client): Entity => ({
    ...(Client as unknown as Row),
    Type: 'Remote',
    ScopedID: String(Client.UUID),
    VersionLabel: FormatClientVersionLabel(Client),
    Status: ComputeStatus(Client as StatusSource, 'Remote'),
  }));
  const Monitoring = (Targets || []).map((Target): Entity => ({
    ...(Target as unknown as Row),
    Type: 'Monitoring',
    ScopedID: `monitor:${Target.TargetID}`,
    OperatingSystem: '',
    Status: ComputeStatus(Target as StatusSource, 'Monitoring'),
  }));
  const Dummy = (Dummies || []).map((D): Entity => ({
    ...(D as unknown as Row),
    Type: 'Dummy',
    ScopedID: String(D.UUID),
    OperatingSystem: '',
    Status: ComputeStatus(D as StatusSource, 'Dummy'),
  }));
  // Listed read-only. Commands go through the POST /API/FreeKiosk routes, which
  // are bounded by the FreeKiosk command allowlist.
  const FreeKiosk = (Kiosks || []).map((K): Entity => ({
    ...(K as unknown as Row),
    Type: 'FreeKiosk',
    ScopedID: String(K.UUID),
    OperatingSystem: '',
    Status: ComputeStatus(K as StatusSource, 'FreeKiosk'),
  }));
  return [...Remote, ...Monitoring, ...Dummy, ...FreeKiosk];
}

/** An entity by ScopedID, UUID, TargetID-style `monitor:<id>` or slug. */
function FindEntity(Entities: Entity[], Key: string): Entity | null {
  const Trimmed = String(Key || '').trim();
  if (!Trimmed) return null;
  const Lower = Trimmed.toLowerCase();
  return (
    Entities.find((E) => E.ScopedID === Trimmed) ||
    Entities.find((E) => String(E.ScopedID).toLowerCase() === Lower) ||
    Entities.find((E) => (EntitySlug(E) || '').toLowerCase() === Lower) ||
    null
  );
}

const SUMMARY_FIELDS = [
  'Type',
  'ScopedID',
  'UUID',
  'TargetID',
  'Slug',
  'Nickname',
  'Hostname',
  'GroupID',
  'Status',
  'Online',
  'Degraded',
  'DegradedWarnings',
  'IP',
  'Address',
  'OperatingSystem',
  'Version',
  'VersionLabel',
  'LastSeen',
] as const;

function Summarise(E: Row): Row {
  const Out: Row = {};
  for (const Key of SUMMARY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(E, Key)) Out[Key] = E[Key];
  }
  if (E.Type === 'Dummy' && Out.Slug === undefined) Out.Slug = EntitySlug(E);
  return Out;
}

function StatusCounts(Entities: readonly Entity[]) {
  const Counts: Record<EntityStatus | 'Total', number> = {
    Total: Entities.length,
    ONLINE: 0,
    DEGRADED: 0,
    OFFLINE: 0,
    IDLE: 0,
  };
  for (const E of Entities) Counts[E.Status] += 1;
  return Counts;
}

// --- Groups and tags --------------------------------------------------------

async function LoadGroups(): Promise<GroupView[]> {
  const [Err, Groups] = await GroupManager.GetAll();
  if (Err) throw new ApiFailure(500, 'GROUPS_FETCH_FAILED', 'Failed to fetch groups');
  return (Groups || []).map((G) => ToPublicGroup(G as unknown as GroupView));
}

type TagRecord = ScopeTag & { TagID: number; Slug: string | null; Scope: ScopeShape };

async function LoadTags(): Promise<TagRecord[]> {
  const Tags = await TagManager.GetAllViews();
  return (Tags || []) as unknown as TagRecord[];
}

/** A group by slug or numeric GroupID. */
function FindGroup(Groups: GroupView[], Key: string): GroupView | null {
  const Trimmed = String(Key || '').trim();
  if (!Trimmed) return null;
  const Lower = Trimmed.toLowerCase();
  const BySlug = Groups.find((G) => (G.Slug || '').toLowerCase() === Lower);
  if (BySlug) return BySlug;
  // Slug first: a slug may itself be a number ("2").
  if (!/^\d+$/.test(Trimmed)) return null;
  return Groups.find((G) => Number(G.GroupID) === Number(Trimmed)) || null;
}

/** A tag by slug or numeric TagID. */
function FindTag(Tags: TagRecord[], Key: string): TagRecord | null {
  const Trimmed = String(Key || '').trim();
  if (!Trimmed) return null;
  const Lower = Trimmed.toLowerCase();
  const BySlug = Tags.find((T) => (T.Slug || '').toLowerCase() === Lower);
  if (BySlug) return BySlug;
  // Slug first: a slug may itself be a number ("2").
  if (!/^\d+$/.test(Trimmed)) return null;
  return Tags.find((T) => Number(T.TagID) === Number(Trimmed)) || null;
}

function EntityGroupID(E: Row): number | null {
  return E.GroupID === null || E.GroupID === undefined ? null : Number(E.GroupID);
}

function InTag(Tag: TagRecord, E: Entity, AllTags: TagRecord[]): boolean {
  return ScopeCoversEntity(Tag.Scope, { ScopedID: E.ScopedID, GroupID: EntityGroupID(E) }, AllTags);
}

function TagsOf(E: Entity, AllTags: TagRecord[]) {
  return AllTags.filter((T) => InTag(T, E, AllTags)).map((T) => ({ TagID: T.TagID, Slug: T.Slug }));
}

function GroupOf(E: Entity, Groups: GroupView[]) {
  const ID = EntityGroupID(E);
  if (ID === null) return null;
  const Group = Groups.find((G) => Number(G.GroupID) === ID);
  return Group ? { GroupID: Group.GroupID, Title: Group.Title, Slug: Group.Slug ?? null } : null;
}

export {
  STATUSES,
  CanonicalType,
  EntitySlug,
  CollectEntities,
  FindEntity,
  Summarise,
  StatusCounts,
  LoadGroups,
  LoadTags,
  FindGroup,
  FindTag,
  EntityGroupID,
  InTag,
  TagsOf,
  GroupOf,
};
export type { Entity, EntityType, TagRecord };
