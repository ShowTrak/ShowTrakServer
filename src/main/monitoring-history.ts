// Monitoring history store (main process)
// Keeps rolling, in-memory time series for monitor targets and dummy clients
// so the renderer can draw recent uptime graphs. Samples older than MAX_AGE
// are pruned. The backing Maps are encapsulated here; callers interact only
// through exported helpers.
//
// How a reading is folded into a series is ./monitoring-history-series, and how
// a client's critical entities are read from its telemetry is
// ./monitoring-history-extractors; every store, and so all of the state, is here.
import { HISTORY_RETENTION_MS } from '../Modules/Config/constants';
import { IsArray, IsObject } from '@showtrak/protocol/common';
import type { HistorySample } from '@showtrak/protocol';
import { appendSample, normalizeLatency, readSince, trimSeries } from './monitoring-history-series';
import type { HistorySeries } from './monitoring-history-series';
import {
  extractCriticalApplicationStates,
  extractCriticalUSBStates,
  extractCriticalDisplayStates,
  extractCriticalAudioStates,
  extractCriticalNetworkStates,
  extractCriticalStorageStates,
  extractCriticalServiceStates,
  extractSystemCheckStates,
} from './monitoring-history-extractors';
import type {
  ClientHardwareTelemetryLike,
  NamedEntityState,
} from './monitoring-history-extractors';

const MONITORING_HISTORY_MAX_AGE_MS = HISTORY_RETENTION_MS;
const ENTITY_MONITOR_TARGET = 'monitor-target';
const ENTITY_DUMMY_CLIENT = 'dummy-client';
const ENTITY_CLIENT = 'client';

// ---- Types ---------------------------------------------------------------

// A single stored status sample is the protocol's HistorySample, as the
// renderer receives it. `latencyMs` is null for entities (dummy/real clients,
// applications, USB devices, displays) that report no latency.

// The loose `{ online, degraded, latencyMs }` shape callers hand in before it is
// normalized into a HistorySample; fields are validated/coerced at record time.
interface HistorySampleInput {
  online?: unknown;
  degraded?: unknown;
  latencyMs?: unknown;
}

// Store keys are numeric TargetIDs for monitor-target checks and UUID strings
// for dummy/real clients.
type EntityHistoryKey = string | number;

type EntityHistoryStore = Map<EntityHistoryKey, HistorySeries>;

// Loose monitor-target/check shapes consumed by the monitoring history helpers.
interface MonitoringCheckLike {
  CheckID?: unknown;
  LastChecked?: unknown;
  Online?: unknown;
  Degraded?: unknown;
  LastLatencyMs?: unknown;
}
interface MonitoringTargetLike {
  TargetID?: unknown;
  Checks?: unknown;
}

// Loose dummy/real client status shape (online/degraded timelines).
interface StatusEntityLike {
  UUID?: unknown;
  Online?: unknown;
  Degraded?: unknown;
}

// Named per-entity timeline entry shared by every named history store below
// (createNamedHistoryStore); the shape is identical across all of them.
interface NamedHistoryEntry extends HistorySeries {
  Name: string;
  // The record() call that last reported this entity (see record()).
  Stamp: number;
}

const MonitoringHistoryStores: Record<string, EntityHistoryStore> = Object.freeze({
  [ENTITY_MONITOR_TARGET]: new Map<EntityHistoryKey, HistorySeries>(),
  [ENTITY_DUMMY_CLIENT]: new Map<EntityHistoryKey, HistorySeries>(),
  [ENTITY_CLIENT]: new Map<EntityHistoryKey, HistorySeries>(),
});

function getHistoryStore(entityType: string): EntityHistoryStore | null {
  return MonitoringHistoryStores[entityType] || null;
}

function normalizeMonitorTargetID(targetID: unknown): number | null {
  const n = Number(targetID);
  return Number.isFinite(n) ? n : null;
}

function normalizeDummyUUID(uuid: unknown): string | null {
  const trimmed = typeof uuid === 'string' ? uuid.trim() : '';
  return trimmed || null;
}

function resolveEntityKey(entityType: string, id: unknown): EntityHistoryKey | null {
  if (entityType === ENTITY_MONITOR_TARGET) return normalizeMonitorTargetID(id);
  if (entityType === ENTITY_DUMMY_CLIENT) return normalizeDummyUUID(id);
  if (entityType === ENTITY_CLIENT) return normalizeDummyUUID(id);
  return null;
}

// Every named per-entity store (critical applications, USB, displays, audio,
// network, storage, system checks), so the retention sweep can reach them too. Registered by the
// factory below.
const NamedHistoryStores: Array<Pick<NamedHistoryStore, 'prune'>> = [];

// Drop everything older than the 12h window from EVERY store, not only the
// series that happen to be recorded into. A client that goes offline stops
// recording, and its last readings would otherwise outlive the window for as
// long as the server runs. Called by the periodic retention sweep (see
// ./history-retention). Not on reads or list syncs: every series already trims
// itself when written and is filtered when read, and walking every series of
// every store on each read (three times per status-overview poll) cost far more
// than the reads themselves on a large rig. A series whose oldest point is still
// inside the window costs one comparison: points are in time order.
function pruneMonitoringHistoryStore(now: number = Date.now()): void {
  const cutoff = now - MONITORING_HISTORY_MAX_AGE_MS;
  for (const named of NamedHistoryStores) named.prune(now);
  for (const store of Object.values(MonitoringHistoryStores)) {
    for (const [key, series] of store.entries()) {
      if (!trimSeries(series, cutoff)) store.delete(key);
    }
  }
}

function recordEntityHistorySample(
  entityType: string,
  id: unknown,
  sample: HistorySampleInput | null | undefined
): void {
  const store = getHistoryStore(entityType);
  if (!store || !sample) return;
  const key = resolveEntityKey(entityType, id);
  if (key == null) return;

  const now = Date.now();
  const normalized: HistorySample = {
    ts: now,
    online: !!sample.online,
    degraded: !!sample.degraded,
    latencyMs: normalizeLatency(sample.latencyMs),
  };

  let series = store.get(key);
  if (!series) {
    series = { Points: [], LastCount: 0 };
    store.set(key, series);
  }
  appendSample(series, normalized, now - MONITORING_HISTORY_MAX_AGE_MS);
}

function syncEntityHistoryStore<T>(
  entityType: string,
  list: readonly T[] | null | undefined,
  keyResolver: (item: T) => unknown,
  // Null records nothing for the item but keeps its series.
  sampleResolver: (item: T) => HistorySampleInput | null
): void {
  const store = getHistoryStore(entityType);
  if (!store || typeof keyResolver !== 'function' || typeof sampleResolver !== 'function') return;

  const safeList: readonly T[] = IsArray(list) ? list : [];
  const validKeys = new Set<EntityHistoryKey>();

  for (const item of safeList) {
    const key = resolveEntityKey(entityType, keyResolver(item));
    if (key == null) continue;
    validKeys.add(key);
    const sample = sampleResolver(item);
    if (sample) recordEntityHistorySample(entityType, key, sample);
  }

  for (const existingKey of store.keys()) {
    if (!validKeys.has(existingKey)) store.delete(existingKey);
  }
}

function getEntityHistorySamples(entityType: string, id: unknown): HistorySample[] {
  const store = getHistoryStore(entityType);
  if (!store) return [];
  const key = resolveEntityKey(entityType, id);
  if (key == null) return [];
  const series = store.get(key);
  if (!series) return [];
  return readSince(series.Points, Date.now() - MONITORING_HISTORY_MAX_AGE_MS);
}

// Every series in one store from `sinceTs` on, keyed by its entity id. Feeds the
// list view's history column, which draws a timeline for every row at once:
// one call for the lot rather than one per row. Each series is binary-searched
// to the window, so the cost follows the hour drawn, not the 12 h held.
function getEntityHistorySamplesSince(
  entityType: string,
  sinceTs: number
): Record<string, HistorySample[]> {
  const store = getHistoryStore(entityType);
  const out: Record<string, HistorySample[]> = {};
  if (!store) return out;
  const fromTs = Math.max(Number(sinceTs) || 0, Date.now() - MONITORING_HISTORY_MAX_AGE_MS);
  for (const [key, series] of store.entries()) {
    const recent = readSince(series.Points, fromTs);
    if (recent.length) out[String(key)] = recent;
  }
  return out;
}

// The overall-status series for every client, dummy client and monitoring
// check. Checks rather than targets: a target's overall timeline is combined
// from its checks in the renderer, exactly as the view modal does it.
function getStatusHistoryOverviewSamples(sinceTs: number): {
  Clients: Record<string, HistorySample[]>;
  Dummies: Record<string, HistorySample[]>;
  Checks: Record<string, HistorySample[]>;
} {
  return {
    Clients: getEntityHistorySamplesSince(ENTITY_CLIENT, sinceTs),
    Dummies: getEntityHistorySamplesSince(ENTITY_DUMMY_CLIENT, sinceTs),
    Checks: getEntityHistorySamplesSince(ENTITY_MONITOR_TARGET, sinceTs),
  };
}

function recordMonitoringHistorySample(target: MonitoringTargetLike | null | undefined): void {
  if (!target || !target.TargetID) return;
  const checks = IsArray(target.Checks) ? target.Checks : [];
  for (const check of checks) {
    if (!IsObject(check) || check.CheckID == null) continue;
    // A check still inside its failure threshold on first contact has no
    // verdict; charting that gap as offline would draw an outage that never was.
    if (check.LastChecked == null) continue;
    recordEntityHistorySample(ENTITY_MONITOR_TARGET, check.CheckID, {
      online: !!check.Online,
      degraded: !!check.Degraded,
      latencyMs: check.LastLatencyMs,
    });
  }
}

function syncMonitoringHistoryStore(list: unknown): void {
  // Flatten every target's checks into a single per-check sample list so the
  // shared sync helper can prune history for checks that no longer exist.
  const checks: MonitoringCheckLike[] = [];
  for (const target of IsArray(list) ? list : []) {
    const targetChecks = IsObject(target) ? target.Checks : undefined;
    for (const check of IsArray(targetChecks) ? targetChecks : []) {
      if (IsObject(check) && check.CheckID != null) checks.push(check);
    }
  }
  syncEntityHistoryStore(
    ENTITY_MONITOR_TARGET,
    checks,
    (check: MonitoringCheckLike) => check && check.CheckID,
    // A check with no verdict yet is unknown, not down.
    (check: MonitoringCheckLike) =>
      check.LastChecked === null
        ? null
        : {
            online: !!check.Online,
            degraded: !!check.Degraded,
            latencyMs: check.LastLatencyMs,
          }
  );
}

function getMonitoringCheckHistory(checkID: unknown): HistorySample[] {
  return getEntityHistorySamples(ENTITY_MONITOR_TARGET, checkID);
}

function recordDummyHistorySample(dummy: StatusEntityLike | null | undefined): void {
  if (!dummy || !dummy.UUID) return;
  recordEntityHistorySample(ENTITY_DUMMY_CLIENT, dummy.UUID, {
    online: !!dummy.Online,
    degraded: !!dummy.Degraded,
    latencyMs: null,
  });
}

function syncDummyHistoryStore(list: unknown): void {
  syncEntityHistoryStore(
    ENTITY_DUMMY_CLIENT,
    IsArray(list) ? list : null,
    (dummy) => (IsObject(dummy) ? dummy.UUID : null),
    (dummy) => ({
      online: IsObject(dummy) && !!dummy.Online,
      degraded: IsObject(dummy) && !!dummy.Degraded,
      latencyMs: null,
    })
  );
}

function getDummyHistorySamples(uuid: unknown): HistorySample[] {
  return getEntityHistorySamples(ENTITY_DUMMY_CLIENT, uuid);
}

// Real ShowTrak clients record online/degraded status history so the client
// info modal can render the same status timeline as monitoring targets and
// dummy clients. Integrated SDK clients are included too (they report an
// online/degraded state), only their extra hardware panes are hidden in the UI.
function recordClientHistorySample(client: StatusEntityLike | null | undefined): void {
  if (!client || !client.UUID) return;
  recordEntityHistorySample(ENTITY_CLIENT, client.UUID, {
    online: !!client.Online,
    degraded: !!client.Degraded,
    latencyMs: null,
  });
}

function syncClientHistoryStore(list: unknown): void {
  syncEntityHistoryStore(
    ENTITY_CLIENT,
    IsArray(list) ? list : null,
    (client) => (IsObject(client) ? client.UUID : null),
    (client) => ({
      online: IsObject(client) && !!client.Online,
      degraded: IsObject(client) && !!client.Degraded,
      latencyMs: null,
    })
  );
}

function getClientHistorySamples(uuid: unknown): HistorySample[] {
  return getEntityHistorySamples(ENTITY_CLIENT, uuid);
}

// Per-critical-entity status history for real ShowTrak clients. Each critical
// application, USB device, display, audio endpoint, network interface and
// storage volume, and each system check, gets its own online / offline
// timeline so the client info modal can render them the same way monitoring
// targets render individual checks. This data is RAM-only (never persisted to
// the DB or show file) and is sampled on a fixed cadence that mirrors the
// ShowTrakClient telemetry poll interval (20s).
//
// Store shape: Map<UUID, Map<entityKey, { Name, Points: [] }>>. The kinds of
// entity differ only in how the current state is extracted from client
// telemetry and which stable identifier field the getter emits, so a single
// factory drives them all.
/** One entity's series as the renderer receives it, its id under `KeyField`. */
type NamedHistorySeries<KeyField extends string> = { [Field in KeyField]: string } & {
  Name: string;
  samples: HistorySample[];
};

interface NamedHistoryStore<KeyField extends string = string> {
  record(client: ClientHardwareTelemetryLike | null | undefined, sampledAt?: number | null): void;
  sync(list: unknown): void;
  get(uuid: unknown): Array<NamedHistorySeries<KeyField>>;
  prune(now?: number): void;
}

function createNamedHistoryStore<KeyField extends string>(
  extract: (client: ClientHardwareTelemetryLike | null | undefined) => NamedEntityState[] | null,
  outputKeyField: KeyField
): NamedHistoryStore<KeyField> {
  const store = new Map<string, Map<string, NamedHistoryEntry>>();
  // Identifies one record() call, so the entities it did not report can be found
  // without building a set of the ones it did.
  let recordStamp = 0;

  function record(
    client: ClientHardwareTelemetryLike | null | undefined,
    sampledAt: number | null = null
  ): void {
    const uuid = normalizeDummyUUID(client && client.UUID);
    if (!uuid) return;
    const states = extract(client);
    if (!states) return; // Not evaluable right now; leave an idle gap.

    const now =
      sampledAt != null && Number.isFinite(Number(sampledAt)) ? Number(sampledAt) : Date.now();
    const cutoff = now - MONITORING_HISTORY_MAX_AGE_MS;
    let perEntity = store.get(uuid);
    if (!perEntity) {
      perEntity = new Map<string, NamedHistoryEntry>();
      store.set(uuid, perEntity);
    }

    const stamp = ++recordStamp;
    let reported = 0;
    for (const state of states) {
      let entry = perEntity.get(state.key);
      if (!entry) {
        entry = { Name: state.key, Points: [], LastCount: 0, Stamp: 0 };
        perEntity.set(state.key, entry);
      }
      if (entry.Stamp !== stamp) {
        entry.Stamp = stamp;
        reported++;
      }
      if (state.name) entry.Name = state.name;
      if (state.unjudged) continue;
      // Collapse a repeat of the same reading (see absorbRepeatSample). The
      // degraded comparison is a no-op for domains that never set it (USB /
      // applications), and correctly separates matched/mismatched display bars.
      // The series is extended in place; get() copies the one point that can
      // change (the newest), so a point a reader holds never moves under it.
      appendSample(
        entry,
        { ts: now, online: !!state.online, degraded: !!state.degraded, latencyMs: null },
        cutoff
      );
    }

    // Drop history for entities that are no longer marked critical so the modal
    // only shows currently-tracked entities.
    if (perEntity.size > reported) {
      for (const [key, entry] of perEntity) {
        if (entry.Stamp !== stamp) perEntity.delete(key);
      }
    }
    if (!perEntity.size) store.delete(uuid);
  }

  function sync(list: unknown): void {
    const safeList = IsArray(list) ? list : [];
    const validUUIDs = new Set<string>();
    for (const client of safeList) {
      if (!IsObject(client)) continue;
      const uuid = normalizeDummyUUID(client.UUID);
      if (!uuid) continue;
      validUUIDs.add(uuid);
      record(client);
    }
    for (const uuid of Array.from(store.keys())) {
      if (!validUUIDs.has(uuid)) store.delete(uuid);
    }
  }

  function get(uuid: unknown): Array<NamedHistorySeries<KeyField>> {
    const key = normalizeDummyUUID(uuid);
    if (!key) return [];
    const perEntity = store.get(key);
    if (!perEntity) return [];
    const cutoff = Date.now() - MONITORING_HISTORY_MAX_AGE_MS;
    const out: Array<NamedHistorySeries<KeyField>> = [];
    for (const [entityKey, entry] of perEntity.entries()) {
      out.push({
        [outputKeyField]: entityKey,
        Name: entry.Name || entityKey,
        samples: readSince(entry.Points, cutoff),
      } as NamedHistorySeries<KeyField>);
    }
    return out;
  }

  function prune(now: number = Date.now()): void {
    const cutoff = now - MONITORING_HISTORY_MAX_AGE_MS;
    for (const [uuid, perEntity] of store) {
      for (const [entityKey, entry] of perEntity) {
        if (!trimSeries(entry, cutoff)) perEntity.delete(entityKey);
      }
      if (!perEntity.size) store.delete(uuid);
    }
  }

  const named = { record, sync, get, prune };
  NamedHistoryStores.push(named);
  return named;
}

// One store per kind of critical entity, each reading the client through its
// extractor (see ./monitoring-history-extractors).
const ClientApplicationHistory = createNamedHistoryStore(extractCriticalApplicationStates, 'Key');

const recordClientApplicationHistorySamples = ClientApplicationHistory.record;
const syncClientApplicationHistoryStore = ClientApplicationHistory.sync;
const getClientApplicationHistorySamples = ClientApplicationHistory.get;

const ClientUSBHistory = createNamedHistoryStore(extractCriticalUSBStates, 'Serial');

const recordClientUSBHistorySamples = ClientUSBHistory.record;
const syncClientUSBHistoryStore = ClientUSBHistory.sync;
const getClientUSBHistorySamples = ClientUSBHistory.get;

const ClientDisplayHistory = createNamedHistoryStore(extractCriticalDisplayStates, 'DisplayID');

const recordClientDisplayHistorySamples = ClientDisplayHistory.record;
const syncClientDisplayHistoryStore = ClientDisplayHistory.sync;
const getClientDisplayHistorySamples = ClientDisplayHistory.get;

const ClientAudioHistory = createNamedHistoryStore(extractCriticalAudioStates, 'EndpointID');

const recordClientAudioHistorySamples = ClientAudioHistory.record;
const syncClientAudioHistoryStore = ClientAudioHistory.sync;
const getClientAudioHistorySamples = ClientAudioHistory.get;

const ClientNetworkHistory = createNamedHistoryStore(extractCriticalNetworkStates, 'InterfaceName');

const recordClientNetworkHistorySamples = ClientNetworkHistory.record;
const syncClientNetworkHistoryStore = ClientNetworkHistory.sync;
const getClientNetworkHistorySamples = ClientNetworkHistory.get;

const ClientStorageHistory = createNamedHistoryStore(extractCriticalStorageStates, 'MountPoint');

const recordClientStorageHistorySamples = ClientStorageHistory.record;
const syncClientStorageHistoryStore = ClientStorageHistory.sync;
const getClientStorageHistorySamples = ClientStorageHistory.get;

const ClientServiceHistory = createNamedHistoryStore(extractCriticalServiceStates, 'Key');

const recordClientServiceHistorySamples = ClientServiceHistory.record;
const syncClientServiceHistoryStore = ClientServiceHistory.sync;
const getClientServiceHistorySamples = ClientServiceHistory.get;

const ClientSystemCheckHistory = createNamedHistoryStore(extractSystemCheckStates, 'CheckKey');

const recordClientSystemCheckHistorySamples = ClientSystemCheckHistory.record;
const syncClientSystemCheckHistoryStore = ClientSystemCheckHistory.sync;
const getClientSystemCheckHistorySamples = ClientSystemCheckHistory.get;

export {
  recordClientSystemCheckHistorySamples,
  syncClientSystemCheckHistoryStore,
  getClientSystemCheckHistorySamples,
  MONITORING_HISTORY_MAX_AGE_MS,
  pruneMonitoringHistoryStore,
  recordEntityHistorySample,
  syncEntityHistoryStore,
  getEntityHistorySamples,
  getStatusHistoryOverviewSamples,
  recordMonitoringHistorySample,
  syncMonitoringHistoryStore,
  getMonitoringCheckHistory,
  recordDummyHistorySample,
  syncDummyHistoryStore,
  getDummyHistorySamples,
  recordClientHistorySample,
  syncClientHistoryStore,
  getClientHistorySamples,
  recordClientApplicationHistorySamples,
  syncClientApplicationHistoryStore,
  getClientApplicationHistorySamples,
  recordClientUSBHistorySamples,
  syncClientUSBHistoryStore,
  getClientUSBHistorySamples,
  recordClientDisplayHistorySamples,
  syncClientDisplayHistoryStore,
  getClientDisplayHistorySamples,
  recordClientAudioHistorySamples,
  syncClientAudioHistoryStore,
  getClientAudioHistorySamples,
  recordClientNetworkHistorySamples,
  syncClientNetworkHistoryStore,
  getClientNetworkHistorySamples,
  recordClientStorageHistorySamples,
  syncClientStorageHistoryStore,
  getClientStorageHistorySamples,
  recordClientServiceHistorySamples,
  syncClientServiceHistoryStore,
  getClientServiceHistorySamples,
};
