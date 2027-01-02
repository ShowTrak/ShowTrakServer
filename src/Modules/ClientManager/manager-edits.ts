// Operator edits to the client list: editing a client, adopting one, reserving
// unassigned slots and deleting one.
import { CreateLogger } from '../Logger';
import { Manager as DB } from '../DB';
import { CreateClientsRepository } from '../DB/repositories/clients';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as UUIDManager } from '../UUID';
import { Manager as SecureTransport } from '../SecureTransport';
// Safe direction: VariableManager depends only on DB/Broadcast/Utils, never on
// ClientManager, so this import cannot close a cycle.
import { Manager as VariableManager } from '../VariableManager';
import * as SlugService from '../Slug';
import { Ok, Fail } from '../Utils';
import { Client } from './client';
import { AsRecord } from './normalizers';
import { CancelPendingTimeout } from './offline-grace';
import type { Result } from '@showtrak/protocol';
import { RecordEdit, RecordUpdate } from '../AuditLog/edits';
import { Entity, Line } from '../AuditLog/message';
import { DiffFields, type FieldSpec } from '../AuditLog/diff';
import { ClientDisplayName } from '../AuditLog/status';
import { AuditBefore, AuditStep, GroupTitle, ScriptName, Seconds } from '../Shared/audit-names';
import { Manager, addClientToCache, removeClientFromCache, ClientIndex } from './manager-cache';
import { CLIENT_SIDE_INDEXES, applyCriticalState } from './manager-monitored';
import { SetPersistedField } from './client-persist';
import { ClientAuditBase, PendingHostname } from './manager-audit';

const Logger = CreateLogger('ClientManager');

const ClientsRepo = CreateClientsRepository(DB);

// The editor fields an update reports, as the editor names them.
interface ClientAuditFields {
  Nickname: string | null;
  Group: string;
  Slug: string | null;
  RunOnLaunch: string | null;
  LaunchDelay: string | null;
  OfflineGrace: string | null;
  MultiviewScreen: string;
  RemoteDesktopScreen: string;
}

const CLIENT_AUDIT_FIELDS: readonly FieldSpec<ClientAuditFields>[] = [
  { Key: 'Nickname', Label: 'Nickname' },
  { Key: 'Group', Label: 'Group' },
  { Key: 'Slug', Label: 'Slug' },
  { Key: 'RunOnLaunch', Label: 'Run on Launch' },
  { Key: 'LaunchDelay', Label: 'Launch Delay' },
  { Key: 'OfflineGrace', Label: 'Disconnect Grace Period' },
  { Key: 'MultiviewScreen', Label: 'Multiview Screen' },
  { Key: 'RemoteDesktopScreen', Label: 'Remote Desktop Screen' },
];

const ScreenName = (Screen: number | null): string => (Screen ? `Screen ${Screen}` : 'Primary');

async function ClientAuditFieldsOf(Target: Client): Promise<ClientAuditFields> {
  return {
    Nickname: Target.Nickname,
    Group: await GroupTitle(Target.GroupID),
    Slug: Target.Slug,
    RunOnLaunch: await ScriptName(Target.RunOnLaunchScriptID),
    LaunchDelay: Seconds(Target.RunOnLaunchDelaySeconds),
    // Null inherits the Preferences value.
    OfflineGrace:
      Target.OfflineGraceSeconds === null ? 'Default' : Seconds(Target.OfflineGraceSeconds),
    MultiviewScreen: ScreenName(Target.MultiviewScreen),
    RemoteDesktopScreen: ScreenName(Target.RemoteDesktopScreen),
  };
}

export async function Update(UUID: string, Data: unknown): Promise<Result<Client>> {
  const [Err, Client] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Client) return Fail('Client Not Found');
  // Recorded however the update ends: the setters that ran before a failure
  // have still landed. Variables are recorded by VariableManager.
  const Before = await AuditBefore(() => ClientAuditFieldsOf(Client));
  const Result = await ApplyClientUpdate(UUID, Client, Data);
  if (Before) {
    await AuditStep(async () =>
      RecordUpdate({
        ...ClientAuditBase(Client),
        Summary: Line('Edited ', Entity(ClientDisplayName(Client))),
        Changes: DiffFields(Before, await ClientAuditFieldsOf(Client), CLIENT_AUDIT_FIELDS),
      })
    );
  }
  return Result;
}

async function ApplyClientUpdate(
  UUID: string,
  Client: Client,
  Data: unknown
): Promise<Result<Client>> {
  const Fields = AsRecord(Data);
  const TouchesLaunch =
    Object.prototype.hasOwnProperty.call(Fields, 'RunOnLaunchScriptID') ||
    Object.prototype.hasOwnProperty.call(Fields, 'RunOnLaunchDelaySeconds');
  if (TouchesLaunch && Client.Integrated === true) {
    return Fail('Launch actions are not supported for integrated clients');
  }
  // Same reasoning as launch actions: an integrated client runs no local agent
  // and executes no scripts, so it has nothing to inject variables into.
  if (Object.prototype.hasOwnProperty.call(Fields, 'Variables') && Client.Integrated === true) {
    return Fail('Variables are not supported for integrated clients');
  }
  // Surface the first failed persist rather than reporting Ok unconditionally:
  // the setters roll their own RAM back on failure, so returning Fail here keeps
  // the UI's view aligned with what actually landed in the row.
  if (Object.prototype.hasOwnProperty.call(Fields, 'Nickname')) {
    const [SetErr] = await Client.SetNickname(Fields.Nickname as string | null);
    if (SetErr) return Fail(SetErr);
  }
  if (Object.prototype.hasOwnProperty.call(Fields, 'GroupID')) {
    const [SetErr] = await Client.SetGroupID(Fields.GroupID as number | string | null);
    if (SetErr) return Fail(SetErr);
  }
  if (Object.prototype.hasOwnProperty.call(Fields, 'Slug')) {
    const [SlugErr, Slug] = await SlugService.ResolveClientSlugEdit(
      Fields.Slug,
      SlugService.ClientOwner(UUID)
    );
    if (SlugErr) return Fail(SlugErr);
    // SlugErr falsy => Slug is the resolved string (tuple union isn't narrowed).
    const [SetErr] = await Client.SetSlug(Slug as string);
    if (SetErr) return Fail(SetErr);
  }
  if (Object.prototype.hasOwnProperty.call(Fields, 'RunOnLaunchScriptID')) {
    const [SetErr] = await Client.SetRunOnLaunchScriptID(
      Fields.RunOnLaunchScriptID as string | null
    );
    if (SetErr) return Fail(SetErr);
  }
  if (Object.prototype.hasOwnProperty.call(Fields, 'RunOnLaunchDelaySeconds')) {
    const [SetErr] = await SetPersistedField(
      Client,
      'RunOnLaunchDelaySeconds',
      Fields.RunOnLaunchDelaySeconds as number | null,
      'run-on-launch delay'
    );
    if (SetErr) return Fail(SetErr);
  }
  if (Object.prototype.hasOwnProperty.call(Fields, 'OfflineGraceSeconds')) {
    const [SetErr] = await Client.SetOfflineGraceSeconds(
      Fields.OfflineGraceSeconds as number | null
    );
    if (SetErr) return Fail(SetErr);
  }
  for (const [Field, Noun] of [
    ['MultiviewScreen', 'Multiview screen'],
    ['RemoteDesktopScreen', 'Remote Desktop screen'],
  ] as const) {
    if (!Object.prototype.hasOwnProperty.call(Fields, Field)) continue;
    const [SetErr] = await SetPersistedField(Client, Field, Fields[Field] as number | null, Noun);
    if (SetErr) return Fail(SetErr);
  }
  // Variable overrides live in their own table rather than on the client row, so
  // they are delegated instead of set through a Client setter; the Client entity
  // stays plain data describing the machine, not a carrier for show config.
  if (Object.prototype.hasOwnProperty.call(Fields, 'Variables')) {
    const [SetErr] = await VariableManager.SetClientValues(
      UUID,
      Fields.Variables as Record<string, unknown> | null
    );
    if (SetErr) return Fail(SetErr);
  }
  return Ok(Client);
}

// Adopt a client by creating a durable DB row and adding to the cache
export async function Create(UUID: string): Promise<Result<boolean>> {
  // Verify if the client already exists
  const [Err, ExistingClient] = await ClientsRepo.GetByUUID(UUID);
  if (Err) return Fail('Failed to fetch existing client');
  if (ExistingClient) return Fail('Client already exists');
  // Insert new client into the database
  const [InsertErr, _Res] = await ClientsRepo.Insert(UUID, Date.now());
  if (InsertErr) return Fail('Failed to insert new client');
  // A fresh adoption is the operator's say-so: whatever key an earlier client
  // with this UUID proved itself with no longer counts.
  SecureTransport.ForgetClientKey(UUID);
  const Created = applyCriticalState(
    new Client({
      UUID: UUID,
      Hostname: null,
      OperatingSystem: null,
      Version: 'X.X.X',
      IP: null,
      Timestamp: Date.now(),
    })
  );
  // Every client must have a non-null slug. A freshly adopted client has no
  // hostname/nickname yet, so seed from a generic base; the operator can rename
  // the slug later and it will never auto-change on its own.
  const NewSlug = await SlugService.GenerateUniqueClientSlug(
    Created.Hostname || Created.Nickname || 'client',
    SlugService.ClientOwner(UUID)
  );
  await Created.SetSlug(NewSlug);
  if (addClientToCache(Created)) {
    BroadcastManager.emit('ClientListChanged');
  }
  // The row has no hostname until the client reports in; the pending tile it
  // was adopted from already knows it.
  await AuditStep(() => {
    const Hostname = PendingHostname(UUID);
    RecordEdit({
      ...ClientAuditBase(Created),
      EntityName: Hostname || ClientDisplayName(Created),
      Summary: Line('Adopted ', Entity(Hostname || ClientDisplayName(Created))),
      Severity: 'success',
    });
  });
  return Ok(true);
}

// Operating system every reserved slot starts as. Matches the canonical value
// the first-party client reports, so platform-gated scripts resolve the same
// way they will once real hardware fills the slot.
const UNASSIGNED_DEFAULT_OS = 'Windows';

// Create one or more reserved slots: client rows with no hardware behind them,
// standing in for machines that have not arrived yet. Their UUIDs are random
// (nothing will ever connect with them) and every descriptive field is filler;
// the operator later points a real device at the slot via ReplaceClient, which
// clears the Unassigned flag and turns it into an ordinary client.
export async function CreateUnassigned(Name: string, Count: number): Promise<Result<Client[]>> {
  if (!Name) return Fail('A name is required');
  if (!Number.isInteger(Count) || Count < 1) return Fail('Count must be a positive integer');

  const Created: Client[] = [];
  for (let Index = 0; Index < Count; Index++) {
    // A single slot keeps the bare name; a batch is numbered so the operator can
    // tell the slots apart before they are renamed.
    const Nickname = Count === 1 ? Name : `${Name} ${Index + 1}`;
    const UUID = UUIDManager.Generate();
    const Timestamp = Date.now();

    const [InsertErr] = await ClientsRepo.InsertUnassigned(
      UUID,
      Nickname,
      UNASSIGNED_DEFAULT_OS,
      Timestamp
    );
    if (InsertErr) {
      Logger.error('Failed to insert unassigned client', InsertErr);
      // Slots already inserted stay; they are independently valid, and the
      // caller is told how many landed rather than losing the whole batch.
      break;
    }

    const Slot = applyCriticalState(
      new Client({
        UUID,
        Nickname,
        Hostname: Nickname,
        OperatingSystem: UNASSIGNED_DEFAULT_OS,
        Version: 'X.X.X',
        IP: null,
        Unassigned: true,
        Timestamp,
      })
    );
    const SlotSlug = await SlugService.GenerateUniqueClientSlug(
      Nickname,
      SlugService.ClientOwner(UUID)
    );
    await Slot.SetSlug(SlotSlug);
    if (addClientToCache(Slot)) Created.push(Slot);
  }

  if (!Created.length) return Fail('Failed to create unassigned clients');
  BroadcastManager.emit('ClientListChanged');
  Logger.success(`Created ${Created.length} unassigned client(s)`);
  await AuditStep(() => {
    for (const Slot of Created) {
      RecordEdit({
        ...ClientAuditBase(Slot),
        Summary: Line('Created unassigned client ', Entity(ClientDisplayName(Slot))),
      });
    }
  });
  return Ok(Created);
}

// Unadopt or purge a client; remove from DB and cache
export async function Delete(UUID: string): Promise<Result<boolean>> {
  // Named before it goes, for the audit log.
  const Name = await AuditBefore(async () => {
    const Cached = ClientIndex.get(UUID);
    if (Cached) return ClientDisplayName(Cached);
    const [, Row] = await ClientsRepo.GetByUUID(UUID);
    return Row ? ClientDisplayName(Row) : null;
  });
  // One transaction across all five tables so a mid-sequence failure can never
  // leave the client row and its critical rows half-deleted.
  const [Err] = await ClientsRepo.DeleteClientCascade(UUID);
  if (Err) return Fail('Failed to delete client');
  // Remove from in-memory list
  removeClientFromCache(UUID);
  CancelPendingTimeout(UUID);
  BroadcastManager.emit('ClientDeleted', UUID);
  SecureTransport.ForgetClientKey(UUID);
  for (const Index of CLIENT_SIDE_INDEXES) Index.clearForClient(UUID);
  Logger.success(`Client ${UUID} deleted successfully`);
  if (Name) {
    await AuditStep(() =>
      RecordEdit({
        EntityType: 'client',
        EntityID: UUID,
        EntityName: Name,
        Summary: Line('Deleted ', Entity(Name)),
        Severity: 'warning',
      })
    );
  }
  return Ok(true);
}
