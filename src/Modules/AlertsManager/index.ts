import { CreateLogger } from '../Logger';
import { Manager as DB } from '../DB';
import { CreateAlertRulesRepository } from '../DB/repositories/alert-rules';
import { Manager as AlertActions } from '../AlertActions';
import { Manager as BroadcastManager } from '../Broadcast';
import { Ok, Fail } from '../Utils';
import type { AlertTriggerType, Result, AlertActionType, AlertRuleView } from '@showtrak/protocol';
import type { AlertRuleWriteRow } from '../DB/repositories/alert-rules';

import { TRIGGERS, TRIGGER_CATALOG } from './triggers';
import {
  normalizeRuleRow,
  toRowScope,
  toRowActions,
  toRowTriggerConfig,
  toRowTriggerTypes,
} from './serialization';
import type { AlertContext } from './evaluation';
import { RecordEdit, RecordUpdate } from '../AuditLog/edits';
import { Entity, Line, Value } from '../AuditLog/message';
import { AuditStep } from '../Shared/audit-names';
import {
  AlertActionsEnabled,
  EntityDegradedAnnounced,
  EntityDegradedState,
  EntityOnlineState,
  ExpectedOffline,
  PendingBaselineFaults,
  RuleList,
  SetAlertActionsEnabled,
  SetRuleList,
  SetStartedAt,
  forgetClient,
  forgetMonitor,
  IsSettling,
} from './state';
import { startHistoryPruning } from './history';
import { evaluateAgainstRules } from './dispatch';
import { RuleAuditBase, RuleChanges } from './rule-audit';
import {
  HandleAudioDeviceChange,
  HandleClientHealthEvent,
  HandleScriptExecutionUpdated,
  makeClientEventHandler,
} from './client-events';
import {
  HandleClientUpdated,
  HandleFreeKioskTerminalUpdated,
  HandleMonitoringTargetUpdated,
  ResetFreeKioskAlarmState,
} from './status-updates';
import type {
  AlertEntityLike,
  AlertRuleCreatePayload,
  AlertRuleUpdatePayload,
  AlertTargetLike,
  ClientEventHandler,
} from './types';

const Logger = CreateLogger('AlertsManager');

// Public surface of the AlertsManager. Methods are assigned below in definition
// order; the assertion is safe because every member is populated at module load.
interface AlertsManagerType {
  Init(): Promise<void>;
  GetAll(): Promise<Result<AlertRuleView[]>>;
  Get(RuleID: unknown): Promise<Result<AlertRuleView>>;
  GetTriggers(): AlertTriggerType[];
  GetActionTypes(): AlertActionType[];
  Create(Payload: AlertRuleCreatePayload): Promise<Result<AlertRuleView>>;
  Update(RuleID: unknown, Payload: AlertRuleUpdatePayload): Promise<Result<AlertRuleView>>;
  Delete(RuleID: unknown): Promise<Result<boolean>>;
  SetEnabled(RuleID: unknown, Enabled: unknown): Promise<Result<AlertRuleView>>;
  GetActionsEnabled(): boolean;
  SetActionsEnabled(Enabled: unknown): boolean;
  HandleUSBDeviceConnected: ClientEventHandler;
  HandleUSBDeviceDisconnected: ClientEventHandler;
  HandleNonCriticalUSBDeviceConnected: ClientEventHandler;
  HandleNonCriticalUSBDeviceDisconnected: ClientEventHandler;
  HandleCriticalUSBDeviceConnected: ClientEventHandler;
  HandleCriticalUSBDeviceDisconnected: ClientEventHandler;
  HandleApplicationStarted: ClientEventHandler;
  HandleApplicationStopped: ClientEventHandler;
  HandleCriticalApplicationStarted: ClientEventHandler;
  HandleCriticalApplicationStopped: ClientEventHandler;
  HandleNonCriticalApplicationStarted: ClientEventHandler;
  HandleNonCriticalApplicationStopped: ClientEventHandler;
  HandleAudioDeviceChange(Client: AlertEntityLike, Change: unknown): Promise<void>;
  HandleClientUpdated(Client: AlertEntityLike): Promise<void>;
  HandleClientHealthEvent(Client: AlertEntityLike, Event: unknown): Promise<void>;
  HandleMonitoringTargetUpdated(Target: AlertTargetLike): Promise<void>;
  HandleFreeKioskTerminalUpdated(Terminal: AlertEntityLike): Promise<void>;
  HandleScriptExecutionUpdated(Executions: unknown): Promise<void>;
  FlushSettledBaselineFaults(MinAgeMs: number, Clients?: AlertEntityLike[]): Promise<number>;
  ForgetClient(UUID: string): void;
  ForgetMonitor(TargetID: number, CheckIDs: number[]): void;
  Reload(): Promise<void>;
}

// Constructed with this module's DB import so test-injected DB mocks flow
// through the repositories unchanged.
const RulesRepo = CreateAlertRulesRepository(DB);

const Manager = {} as AlertsManagerType;

let Initialized = false;

Manager.Init = async () => {
  if (Initialized) return;
  const [Err, Rows] = await RulesRepo.GetAll();
  if (Err) {
    Logger.error('Failed to load alert rules', Err);
    SetRuleList([]);
    Initialized = true;
    return;
  }
  SetRuleList((Rows || []).map(normalizeRuleRow));
  Initialized = true;
  SetStartedAt(Date.now());
  startHistoryPruning();
};

Manager.GetAll = async () => {
  if (!Initialized) await Manager.Init();
  return Ok(RuleList);
};

Manager.Get = async (RuleID: unknown) => {
  if (!Initialized) await Manager.Init();
  const Rule = RuleList.find((R) => R.RuleID === Number(RuleID));
  if (!Rule) return Fail('Alert rule not found');
  return Ok(Rule);
};

// The editor's catalog, straight from the trigger table (see ./triggers).
Manager.GetTriggers = () =>
  TRIGGER_CATALOG.map(({ ID, Name, Summary, Category }) => ({ ID, Name, Summary, Category }));

Manager.GetActionTypes = () => {
  return AlertActions.GetAll();
};

Manager.Create = async (Payload: AlertRuleCreatePayload) => {
  if (!Initialized) await Manager.Init();

  const Timestamp = Date.now();
  const Row: AlertRuleWriteRow = {
    Title: Payload.Title,
    Scope: toRowScope(Payload.Scope || {}),
    TriggerType: toRowTriggerTypes(Payload.TriggerTypes),
    TriggerConfig: toRowTriggerConfig(Payload.TriggerConfig || {}),
    Actions: toRowActions(Payload.Actions || []),
    Enabled: Payload.Enabled ? 1 : 0,
    Timestamp,
    UpdatedAt: Timestamp,
  };

  const [Err, Res] = await RulesRepo.Insert(Row);
  if (Err || !Res) return Fail('Failed to create alert rule');

  const Created = normalizeRuleRow({
    RuleID: Res.lastID,
    ...Row,
  });

  RuleList.unshift(Created);
  BroadcastManager.emit('AlertRuleListChanged');
  await AuditStep(() =>
    RecordEdit({ ...RuleAuditBase(Created), Summary: Line('Created ', Entity(Created.Title)) })
  );
  return Ok(Created);
};

Manager.Update = async (RuleID: unknown, Payload: AlertRuleUpdatePayload) => {
  if (!Initialized) await Manager.Init();
  const ID = Number(RuleID);
  const Existing = RuleList.find((R) => R.RuleID === ID);
  if (!Existing) return Fail('Alert rule not found');

  const Next = {
    Title: Object.prototype.hasOwnProperty.call(Payload, 'Title') ? Payload.Title : Existing.Title,
    Scope: Object.prototype.hasOwnProperty.call(Payload, 'Scope') ? Payload.Scope : Existing.Scope,
    TriggerTypes: Object.prototype.hasOwnProperty.call(Payload, 'TriggerTypes')
      ? Payload.TriggerTypes
      : Existing.TriggerTypes,
    TriggerConfig: Object.prototype.hasOwnProperty.call(Payload, 'TriggerConfig')
      ? Payload.TriggerConfig
      : Existing.TriggerConfig,
    Actions: Object.prototype.hasOwnProperty.call(Payload, 'Actions')
      ? Payload.Actions
      : Existing.Actions,
    Enabled: Object.prototype.hasOwnProperty.call(Payload, 'Enabled')
      ? !!Payload.Enabled
      : Existing.Enabled,
  };

  const UpdatedAt = Date.now();

  // Title/TriggerTypes are never absent at runtime (the ternary falls back to the
  // Existing rule's values), so the persisted row satisfies AlertRuleWriteRow.
  const [Err] = await RulesRepo.Update(ID, {
    Title: Next.Title,
    Scope: toRowScope(
      Next.Scope as { Workspace?: unknown; Groups?: unknown; Clients?: unknown; Tags?: unknown }
    ),
    TriggerType: toRowTriggerTypes(Next.TriggerTypes),
    TriggerConfig: toRowTriggerConfig(Next.TriggerConfig),
    Actions: toRowActions(Next.Actions),
    Enabled: Next.Enabled ? 1 : 0,
    UpdatedAt,
  } as Omit<AlertRuleWriteRow, 'Timestamp'>);

  if (Err) return Fail('Failed to update alert rule');

  const Updated = {
    ...Existing,
    ...Next,
    UpdatedAt,
  } as AlertRuleView;

  SetRuleList(RuleList.map((Rule) => (Rule.RuleID === ID ? Updated : Rule)));
  BroadcastManager.emit('AlertRuleListChanged');
  await AuditStep(() =>
    RecordUpdate({
      ...RuleAuditBase(Updated),
      Summary: Line('Edited ', Entity(Updated.Title)),
      Changes: RuleChanges(Existing, Updated),
    })
  );
  return Ok(Updated);
};

Manager.Delete = async (RuleID: unknown) => {
  if (!Initialized) await Manager.Init();
  const ID = Number(RuleID);
  const Existing = RuleList.find((Rule) => Rule.RuleID === ID);
  const [Err] = await RulesRepo.Delete(ID);
  if (Err) return Fail('Failed to delete alert rule');
  SetRuleList(RuleList.filter((Rule) => Rule.RuleID !== ID));
  BroadcastManager.emit('AlertRuleListChanged');
  if (Existing) {
    await AuditStep(() =>
      RecordEdit({
        ...RuleAuditBase(Existing),
        Summary: Line('Deleted ', Entity(Existing.Title)),
        Severity: 'warning',
      })
    );
  }
  return Ok(true);
};

Manager.SetEnabled = async (RuleID: unknown, Enabled: unknown) => {
  return Manager.Update(RuleID, { Enabled: !!Enabled });
};

Manager.GetActionsEnabled = () => {
  return AlertActionsEnabled;
};

Manager.SetActionsEnabled = (Enabled: unknown) => {
  const Changed = AlertActionsEnabled !== !!Enabled;
  SetAlertActionsEnabled(!!Enabled);
  if (Changed) {
    void AuditStep(() =>
      RecordEdit({
        EntityType: 'system',
        EntityID: null,
        Summary: Line('Alert actions turned ', Value(AlertActionsEnabled ? 'On' : 'Off')),
        Severity: AlertActionsEnabled ? 'info' : 'warning',
      })
    );
  }
  // Notify integrations (e.g. the SDK control API) of the new global state so
  // their alert-actions feedback stays live regardless of who toggled it.
  BroadcastManager.emit('AlertActionsUpdated', AlertActionsEnabled);
  return AlertActionsEnabled;
};

Manager.HandleUSBDeviceConnected = makeClientEventHandler(
  TRIGGERS.USB_DEVICE_CONNECTED,
  'info',
  'Device'
);

Manager.HandleUSBDeviceDisconnected = makeClientEventHandler(
  TRIGGERS.USB_DEVICE_DISCONNECTED,
  'warning',
  'Device'
);

Manager.HandleNonCriticalUSBDeviceConnected = makeClientEventHandler(
  TRIGGERS.NON_CRITICAL_USB_DEVICE_CONNECTED,
  'info',
  'Device'
);

Manager.HandleNonCriticalUSBDeviceDisconnected = makeClientEventHandler(
  TRIGGERS.NON_CRITICAL_USB_DEVICE_DISCONNECTED,
  'warning',
  'Device'
);

Manager.HandleCriticalUSBDeviceConnected = makeClientEventHandler(
  TRIGGERS.CRITICAL_USB_DEVICE_CONNECTED,
  'warning',
  'Device'
);

Manager.HandleCriticalUSBDeviceDisconnected = makeClientEventHandler(
  TRIGGERS.CRITICAL_USB_DEVICE_DISCONNECTED,
  'warning',
  'Device'
);

Manager.HandleAudioDeviceChange = HandleAudioDeviceChange;

Manager.HandleApplicationStarted = makeClientEventHandler(
  TRIGGERS.APPLICATION_STARTED,
  'info',
  'Application'
);

Manager.HandleApplicationStopped = makeClientEventHandler(
  TRIGGERS.APPLICATION_STOPPED,
  'warning',
  'Application'
);

Manager.HandleCriticalApplicationStarted = makeClientEventHandler(
  TRIGGERS.CRITICAL_APPLICATION_STARTED,
  'warning',
  'Application'
);

Manager.HandleCriticalApplicationStopped = makeClientEventHandler(
  TRIGGERS.CRITICAL_APPLICATION_STOPPED,
  'warning',
  'Application'
);

Manager.HandleNonCriticalApplicationStarted = makeClientEventHandler(
  TRIGGERS.NON_CRITICAL_APPLICATION_STARTED,
  'info',
  'Application'
);

Manager.HandleNonCriticalApplicationStopped = makeClientEventHandler(
  TRIGGERS.NON_CRITICAL_APPLICATION_STOPPED,
  'warning',
  'Application'
);

// Health events and failed scripts are handled in ./client-events, status
// snapshots in ./status-updates.
Manager.HandleClientHealthEvent = HandleClientHealthEvent;
Manager.HandleClientUpdated = HandleClientUpdated;
Manager.HandleFreeKioskTerminalUpdated = HandleFreeKioskTerminalUpdated;
Manager.HandleMonitoringTargetUpdated = HandleMonitoringTargetUpdated;
Manager.HandleScriptExecutionUpdated = HandleScriptExecutionUpdated;

/**
 * Announce the faults that were already true when we first looked, once they
 * have outlasted the settle period.
 *
 * Called on a low-frequency sweep by the main process (which owns the schedule
 * and the entity lists). Two kinds of fault qualify:
 *
 *   - one held by an event handler, because the entity's first snapshot already
 *     showed it offline or degraded. If the rig was simply still coming up, it
 *     has recovered by now and was dropped; if it is still faulty, it is real
 *     and gets announced once;
 *   - a client that never reported at all, which no handler can have seen. A
 *     machine that is off when the server starts produces no events whatsoever,
 *     so without this it would be discoverable only by looking at the screen.
 *
 * Reserved (unassigned) slots are skipped for the same reason they are skipped
 * everywhere else: being offline is what they are for.
 *
 * Returns how many alerts were raised, so the caller can log a summary.
 */
Manager.FlushSettledBaselineFaults = async (MinAgeMs: number, Clients: AlertEntityLike[] = []) => {
  if (!Initialized) await Manager.Init();

  const Now = Date.now();
  // A clock set back since a fault was held would hold it for just as long.
  for (const Fault of PendingBaselineFaults.values()) {
    if (Now < Fault.FirstSeenAt) Fault.FirstSeenAt = Now;
  }
  // The server's own start counts as the beginning of the settle period, so a
  // sweep that runs early (a fault seen seconds after boot) waits its turn.
  if (IsSettling(MinAgeMs, Now)) return 0;

  // The faults are raised together, not one at a time: awaited in turn, 100
  // clients that were offline at start-up and one unreachable webhook meant the
  // last alert went out after ~500 s. Outbound actions still queue for a bounded
  // number of connections (see AlertActions); everything else fires at once.
  const Raising: AlertContext[] = [];

  for (const [FaultKey, Fault] of Array.from(PendingBaselineFaults.entries())) {
    if (Now - Fault.FirstSeenAt < MinAgeMs) continue;
    PendingBaselineFaults.delete(FaultKey);
    if (FaultKey.startsWith('degraded:')) {
      EntityDegradedAnnounced.add(FaultKey.slice('degraded:'.length));
    }
    Raising.push(Fault.Context);
  }

  for (const Client of Clients) {
    if (!Client || !Client.UUID) continue;
    if (Client.Unassigned) continue;
    if (Client.Online) continue;
    const Key = `client:${Client.UUID}`;
    // A tracked state means a handler has seen this client, so its offline was
    // either announced as a transition or is already held above.
    if (EntityOnlineState.has(Key)) continue;
    EntityOnlineState.set(Key, false);
    Raising.push({
      TriggerType: TRIGGERS.CLIENT_OFFLINE,
      EntityType: 'client',
      EntityName: Client.Nickname || Client.Hostname || Client.UUID,
      UUID: Client.UUID,
      GroupID: Client.GroupID == null ? null : Client.GroupID,
      IP: Client.IP || null,
      Severity: 'warning',
      RawData: Client,
    });
  }

  await Promise.all(Raising.map((Context) => evaluateAgainstRules(Context)));
  return Raising.length;
};

Manager.ForgetClient = forgetClient;
Manager.ForgetMonitor = forgetMonitor;

// Rebuild in-memory rules after external bulk writes (e.g., config import).
Manager.Reload = async () => {
  Initialized = false;
  SetRuleList([]);
  EntityOnlineState.clear();
  EntityDegradedState.clear();
  EntityDegradedAnnounced.clear();
  ExpectedOffline.clear();
  PendingBaselineFaults.clear();
  ResetFreeKioskAlarmState();
  // The reloaded state is as fresh as a boot, so give it the same settle period
  // rather than announcing everything the first sweep finds.
  SetStartedAt(Date.now());
  await Manager.Init();
  BroadcastManager.emit('AlertRuleListChanged');
};

export { Manager };
export type { AlertRuleCreatePayload } from './types';
