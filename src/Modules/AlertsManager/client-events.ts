// Discrete client events: USB devices and applications coming and going, audio
// device changes, health events and failed script executions.
import { ALERT_BASELINE_SETTLE_MS } from '../Config/constants';
import { IsArray } from '@showtrak/protocol/common';
import { TRIGGERS } from './triggers';
import type { AlertContext } from './evaluation';
import { evaluateAgainstRules } from './dispatch';
import { IsSettling, PendingBaselineFaults, clearBaselineFault, noteBaselineFault } from './state';
import type { AlertEntityLike, AlertScriptExecutionLike, ClientEventHandler } from './types';

// Many alert handlers share the same "client event with optional payload" shape.
export function makeClientEventHandler(
  TriggerType: string,
  Severity: string,
  PayloadKey: string
): ClientEventHandler {
  return async (Client: AlertEntityLike, Payload?: unknown) => {
    if (!Client || !Client.UUID) return;
    await evaluateAgainstRules({
      TriggerType,
      EntityType: 'client',
      EntityName: Client.Nickname || Client.Hostname || Client.UUID,
      UUID: Client.UUID,
      GroupID: Client.GroupID == null ? null : Client.GroupID,
      IP: Client.IP || null,
      Severity,
      ...(PayloadKey ? { [PayloadKey]: Payload || null } : {}),
      RawData: Client,
    });
  };
}

// One audio transition, as derived by the Client entity, mapped onto every
// trigger it satisfies: a disconnect is always AUDIO_DEVICE_DISCONNECTED, plus
// exactly one of its critical / non-critical variants.
const AUDIO_TRIGGERS_BY_KIND: Record<
  string,
  { Base: string; Critical?: string; NonCritical?: string; Severity: string }
> = {
  connected: {
    Base: TRIGGERS.AUDIO_DEVICE_CONNECTED,
    Critical: TRIGGERS.CRITICAL_AUDIO_DEVICE_CONNECTED,
    NonCritical: TRIGGERS.NON_CRITICAL_AUDIO_DEVICE_CONNECTED,
    Severity: 'info',
  },
  disconnected: {
    Base: TRIGGERS.AUDIO_DEVICE_DISCONNECTED,
    Critical: TRIGGERS.CRITICAL_AUDIO_DEVICE_DISCONNECTED,
    NonCritical: TRIGGERS.NON_CRITICAL_AUDIO_DEVICE_DISCONNECTED,
    Severity: 'warning',
  },
  default_changed: { Base: TRIGGERS.AUDIO_DEFAULT_DEVICE_CHANGED, Severity: 'warning' },
  muted: { Base: TRIGGERS.AUDIO_DEVICE_MUTED, Severity: 'warning' },
  format_changed: { Base: TRIGGERS.AUDIO_FORMAT_CHANGED, Severity: 'warning' },
};

export async function HandleAudioDeviceChange(Client: AlertEntityLike, Change: unknown) {
  if (!Client || !Client.UUID || !Change || typeof Change !== 'object') return;
  const C = Change as {
    Kind?: unknown;
    Endpoint?: Record<string, unknown> | null;
    Previous?: Record<string, unknown> | null;
    IsCritical?: unknown;
  };
  const Mapping = typeof C.Kind === 'string' ? AUDIO_TRIGGERS_BY_KIND[C.Kind] : undefined;
  if (!Mapping || !C.Endpoint) return;
  const { UUID } = Client;
  const AudioDevice: Record<string, unknown> = {
    ...C.Endpoint,
    IsCritical: C.IsCritical === true,
    PreviousName: C.Previous && C.Previous !== C.Endpoint ? (C.Previous.Name ?? null) : null,
    Previous: C.Previous && C.Previous !== C.Endpoint ? C.Previous : null,
  };
  const Triggers = [Mapping.Base];
  const Variant = C.IsCritical === true ? Mapping.Critical : Mapping.NonCritical;
  if (Variant) Triggers.push(Variant);
  await Promise.all(
    Triggers.map((TriggerType) =>
      evaluateAgainstRules({
        TriggerType,
        EntityType: 'client',
        EntityName: Client.Nickname || Client.Hostname || UUID,
        UUID,
        GroupID: Client.GroupID == null ? null : Client.GroupID,
        IP: Client.IP || null,
        Severity: Mapping.Severity,
        AudioDevice,
        RawData: Client,
      })
    )
  );
}

// Condition faults (a threshold breach, a hung application) held while the
// server settles are keyed per client, condition and trigger, so a condition
// that ends can clear every trigger it was held under.
function conditionFaultKey(UUID: string, Condition: string, TriggerType: string): string {
  return `condition:${UUID}:${Condition}:${TriggerType}`;
}

/**
 * One health event derived by a Client entity (see ClientManager/health).
 *
 * A moment (a reboot, a display unplugged) is evaluated at once: the entity
 * only derives it from two trusted reports, so it is never a restart artefact.
 * A condition (CPU over threshold, an application hung) is different: at
 * server start every client that is already struggling would announce itself at
 * once, so one raised inside the settle period is held like any fault that
 * predates us, announced once by the sweep if it is still standing, and dropped
 * the moment the entity says it has ended.
 */
export async function HandleClientHealthEvent(Client: AlertEntityLike, Event: unknown) {
  if (!Client || !Client.UUID || !Event || typeof Event !== 'object') return;
  if (Client.Unassigned) return;
  const E = Event as {
    TriggerTypes?: unknown;
    Severity?: unknown;
    Details?: unknown;
    Condition?: { Key?: unknown; Active?: unknown } | null;
  };
  const TriggerTypes = Array.isArray(E.TriggerTypes)
    ? E.TriggerTypes.filter((T): T is string => typeof T === 'string')
    : [];
  const Details =
    E.Details && typeof E.Details === 'object' ? (E.Details as Record<string, unknown>) : {};
  const ConditionKey = E.Condition && typeof E.Condition.Key === 'string' ? E.Condition.Key : null;
  const UUID = Client.UUID;

  if (ConditionKey && E.Condition && E.Condition.Active !== true) {
    const Prefix = `condition:${UUID}:${ConditionKey}:`;
    for (const FaultKey of Array.from(PendingBaselineFaults.keys())) {
      if (FaultKey.startsWith(Prefix)) clearBaselineFault(FaultKey);
    }
  }

  const Settling = IsSettling(ALERT_BASELINE_SETTLE_MS);
  const Raising: Array<Promise<void>> = [];
  for (const TriggerType of TriggerTypes) {
    const Context: AlertContext = {
      ...Details,
      TriggerType,
      EntityType: 'client',
      EntityName: Client.Nickname || Client.Hostname || UUID,
      UUID,
      GroupID: Client.GroupID == null ? null : Client.GroupID,
      IP: Client.IP || null,
      Severity: typeof E.Severity === 'string' ? E.Severity : 'warning',
      RawData: Client,
    };
    if (ConditionKey && E.Condition && E.Condition.Active === true && Settling) {
      noteBaselineFault(conditionFaultKey(UUID, ConditionKey, TriggerType), Context);
      continue;
    }
    Raising.push(evaluateAgainstRules(Context));
  }
  await Promise.all(Raising);
}

// RequestIDs whose failure has already been alerted. Every execution update
// carries the WHOLE list, and a failed entry stays in it until cleared, so
// without this each later update (any client's progress, a new dispatch)
// re-announced every past failure: actions, sounds and history all over again.
const AlertedScriptFailures = new Set<string>();

export async function HandleScriptExecutionUpdated(Updated: unknown) {
  if (!IsArray(Updated)) return;
  const Executions = Updated as ReadonlyArray<AlertScriptExecutionLike | null | undefined>;
  // Forget requests that have left the list, which keeps the set bounded by it.
  const Present = new Set<string>();
  for (const Exe of Executions) {
    if (Exe && Exe.RequestID != null) Present.add(String(Exe.RequestID));
  }
  for (const ID of AlertedScriptFailures) {
    if (!Present.has(ID)) AlertedScriptFailures.delete(ID);
  }
  // All at once: a script that failed on many clients is one chat message.
  const Raising: Array<Promise<void>> = [];
  for (const Exe of Executions) {
    if (!Exe || Exe.Status !== 'Failed') continue;
    // An entry without a RequestID cannot be told apart from the next, so it
    // keeps the old behaviour of being judged every time.
    if (Exe.RequestID != null) {
      const ID = String(Exe.RequestID);
      if (AlertedScriptFailures.has(ID)) continue;
      AlertedScriptFailures.add(ID);
    }
    const Client: AlertEntityLike = Exe.Client || {};
    Raising.push(
      evaluateAgainstRules({
        TriggerType: TRIGGERS.SCRIPT_EXECUTION_FAILED,
        EntityType: 'client',
        EntityName: Client.Nickname || Client.Hostname || Client.UUID || 'Unknown Client',
        UUID: Client.UUID || null,
        GroupID: Client.GroupID == null ? null : Client.GroupID,
        IP: Client.IP || null,
        Severity: 'error',
        ScriptName: Exe.Script && Exe.Script.Name ? Exe.Script.Name : 'Unknown Script',
        ScriptID: Exe.Script && Exe.Script.ID ? Exe.Script.ID : null,
        Error: Exe.Error || 'Script execution failed',
        RawData: Exe,
      })
    );
  }
  await Promise.all(Raising);
}
