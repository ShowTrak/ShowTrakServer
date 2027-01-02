// The Client's persisted fields: the columns of its Clients row that its
// DB-backed setters keep in step with RAM (see the setters in ./client).
import type { Result } from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { Manager as DB } from '../DB';
import { CreateClientsRepository } from '../DB/repositories/clients';
import { Manager as BroadcastManager } from '../Broadcast';
import { Ok, Fail } from '../Utils';
import { TRIGGERS } from '../AlertsManager/triggers';
import type { Client } from './client';
import { RefreshOutdated } from './client-connection';

const Logger = CreateLogger('ClientManager');

const ClientsRepo = CreateClientsRepository(DB);

// Options accepted by the DB-backed setters: `markUnsaved: false` suppresses
// dirty-tracking for telemetry-driven writes (heartbeat/system-info).
export interface PersistOptions {
  markUnsaved?: boolean;
}

type PersistedField =
  | 'Nickname'
  | 'GroupID'
  | 'Slug'
  | 'Hostname'
  | 'OperatingSystem'
  | 'MacAddress'
  | 'Version'
  | 'Weight'
  | 'IP'
  | 'RunOnLaunchScriptID'
  | 'RunOnLaunchDelaySeconds'
  | 'OfflineGraceSeconds'
  | 'RemoteDesktopSeen'
  | 'MultiviewScreen'
  | 'RemoteDesktopScreen';

// What a client is judged to be outdated by (common/client-support).
const DECIDES_SUPPORT = new Set<PersistedField>(['Version', 'OperatingSystem']);

// Persist one column, translating the DB tuple to a manager Result. A failed
// write returns Fail so the calling setter can roll back its RAM mutation and
// surface the failure instead of silently diverging from the row.
export async function PersistColumn(
  Target: Client,
  Column: string,
  Value: unknown,
  Options: PersistOptions = {}
): Promise<Result<void>> {
  const [Err] = await ClientsRepo.UpdateColumn(Target.UUID, Column, Value, {
    markUnsaved: Options.markUnsaved,
  });
  if (Err) return Fail(String(Err) || `Failed to persist client column ${Column}`);
  return Ok<void>();
}

// Persistent fields (DB-backed). Each setter mutates RAM, persists, and on a
// failed write restores the previous RAM value before returning Fail, so the
// in-memory entity can never claim a change the row did not accept. A no-op
// (value unchanged) is reported as success.
//
// The column is named after the field; Noun is how the log lines name it.
// Announce, when given, runs once the write has landed, before ClientUpdated.
export async function SetPersistedField<Field extends PersistedField>(
  Target: Client,
  Field: Field,
  Value: Client[Field],
  Noun: string,
  Options: PersistOptions = {},
  Announce?: (Target: Client, Previous: Client[Field], Value: Client[Field]) => void
): Promise<Result<void>> {
  if (Target[Field] === Value) return Ok<void>();
  const Previous = Target[Field];
  Target[Field] = Value;
  // At once: what a new version means must not wait for the disk.
  if (DECIDES_SUPPORT.has(Field)) RefreshOutdated(Target);
  const [Err] = await Target._persistColumn(Field, Value, Options);
  if (Err) {
    Target[Field] = Previous;
    if (DECIDES_SUPPORT.has(Field)) RefreshOutdated(Target);
    Logger.error(`Failed to update client ${Noun}`);
    return Fail(Err);
  }
  if (Announce) Announce(Target, Previous, Value);
  BroadcastManager.emit('ClientUpdated', Target);
  Logger.debug(`Client ${Target.UUID} ${Noun} updated to ${Value}`);
  return Ok<void>();
}

export function AnnounceGroupChange(): void {
  BroadcastManager.emit('ClientListChanged');
}

// An update (or a rollback) the client just came back with. A first version
// is not a change, nor is replacing the "X.X.X" a freshly adopted client is
// created with, and neither is a client momentarily reporting none.
export function AnnounceVersionChange(
  Target: Client,
  Previous: string | null,
  Version: string | null
): void {
  if (Previous && Version && /\d+\.\d+/.test(Previous)) {
    Target._emitHealthEvent({
      TriggerTypes: [TRIGGERS.CLIENT_VERSION_CHANGED],
      Severity: 'info',
      Details: { PreviousVersion: Previous, Version },
    });
  }
}
