// A bulk edit's drafts as the updates to send, one job per thing.
//
// Every update goes over the channel its own editor uses, with only the fields
// that change for that thing. Something that already has the wanted value is not
// in the plan at all, so after a partly failed save the next one only holds what
// is still to do.
import { ArrayOrEmpty } from '@showtrak/protocol/common';
import type {
  DummyClientView,
  FreeKioskTerminalView,
  MonitoringTargetView,
  TagView,
  ClientView,
} from '@showtrak/protocol';
import {
  ChangedTargets,
  CurrentValue,
  FieldError,
  FieldLookup,
  FieldVisible,
  type BulkDraft,
  type BulkField,
} from './bulk-edit-fields';
import type { BulkItem } from './bulk-edit-items';
import {
  ItemRequests,
  ItemsError,
  type ItemRequest,
  type ItemsDraft,
} from './bulk-edit-monitoring';
import { BulkTargetName, type BulkTargets } from './bulk-edit-selection';
import {
  CheckKey,
  ClientKey,
  DummyKey,
  KIOSK_SETTING_PREFIX,
  KioskKey,
  LaunchDelayOf,
  Milliseconds,
  MonitorKey,
} from './bulk-edit-settings';
import { NextTagScope, type TagsDraft } from './bulk-edit-tags';
import { CleanCheck, type DraftCheck, type LiveCheck } from './monitor-save';
import { SameValue } from './changed-fields';
import { TagBadgeLabel, type TagBadgeEntity } from './tag-badges';

export interface CheckPatch {
  /** Settings belong to a type; they are left alone if it was changed meanwhile. */
  Method: string;
  Values: Partial<Pick<DraftCheck, 'Address' | 'FailureThreshold' | 'DegradedThresholdMs'>>;
  Settings: Record<string, unknown>;
}

export type BulkStep =
  | { Call: 'client'; UUID: string; Payload: Record<string, unknown> }
  | {
      Call: 'monitor';
      TargetID: number;
      Payload: Record<string, unknown>;
      Checks: Map<number, CheckPatch>;
    }
  | { Call: 'dummy'; UUID: string; Payload: Record<string, unknown> }
  | {
      Call: 'kiosk';
      UUID: string;
      Payload: Record<string, unknown>;
      Settings: Record<string, unknown>;
    }
  | { Call: 'item'; Request: ItemRequest }
  | { Call: 'tag'; TagID: number; On: boolean };

/** Everything to do for one thing, in order. */
export interface BulkJob {
  Name: string;
  Steps: BulkStep[];
}

export interface BulkEdits {
  Settings: BulkDraft;
  Tags: TagsDraft;
  Items: ItemsDraft;
}

export interface BulkPlanInput {
  Targets: BulkTargets;
  Fields: readonly BulkField[];
  Items: readonly BulkItem[];
  Tags: readonly TagView[];
  Edits: BulkEdits;
}

/** Fields that are on screen; what a hidden one was set to is not saved. */
function VisibleFields(Fields: readonly BulkField[], Draft: BulkDraft): BulkField[] {
  const Lookup = FieldLookup(Fields, Draft);
  return Fields.filter((Field) => FieldVisible(Field.Field, Lookup));
}

type Changes = Map<string, unknown>;

/** Per thing, the fields that change for it and what to. */
function ChangesByTarget(Fields: readonly BulkField[], Draft: BulkDraft): Map<string, Changes> {
  const Out = new Map<string, Changes>();
  for (const Field of Fields) {
    for (const Target of ChangedTargets(Field, Draft)) {
      if (!Out.has(Target.Key)) Out.set(Target.Key, new Map());
      Out.get(Target.Key)!.set(Field.ID, Draft.get(Field.ID));
    }
  }
  return Out;
}

const Nullable = (Value: unknown) => (Value === '' || Value == null ? null : Number(Value));

/** The settings among the changes that start with a prefix, by their own key. */
function WithPrefix(Changed: Changes, Prefix: string): Record<string, unknown> {
  const Out: Record<string, unknown> = {};
  for (const [ID, Value] of Changed) {
    if (ID.startsWith(Prefix)) Out[ID.slice(Prefix.length)] = Value;
  }
  return Out;
}

const NONE: Changes = new Map();
const IsEmpty = (Value: object) => !Object.keys(Value).length;

// The script and its delay are one setting: whichever changed, both travel.
function LaunchPayload(Client: ClientView, Fields: readonly BulkField[], Draft: BulkDraft) {
  const Asked = (ID: string) =>
    Fields.some((Field) => Field.ID === ID) && Draft.has(ID) ? Draft.get(ID) : undefined;
  const Current = Client.RunOnLaunchScriptID || '';
  const Script = String(Asked('Client_LaunchScript') ?? Current);
  const Delay = Math.round(Number(Asked('Client_LaunchDelay') ?? LaunchDelayOf(Client)));
  if (Script === Current && (!Script || Delay === LaunchDelayOf(Client))) return {};
  return {
    RunOnLaunchScriptID: Script || null,
    RunOnLaunchDelaySeconds: Script ? Delay : null,
  };
}

function ClientPayload(Changed: Changes): Record<string, unknown> {
  const Payload: Record<string, unknown> = {};
  if (Changed.has('GroupID')) Payload.GroupID = Nullable(Changed.get('GroupID'));
  if (Changed.has('Client_OfflineGrace')) {
    Payload.OfflineGraceSeconds = Nullable(Changed.get('Client_OfflineGrace'));
  }
  const Variables = WithPrefix(Changed, 'Var_');
  if (!IsEmpty(Variables)) {
    // An empty value means the variable's default, which the server calls null.
    Payload.Variables = Object.fromEntries(
      Object.entries(Variables).map(([ID, Value]) => [ID, Value === '' ? null : Value])
    );
  }
  return Payload;
}

function ClientJobs(Input: BulkPlanInput, Fields: BulkField[], Changed: Map<string, Changes>) {
  const { Targets, Items, Edits } = Input;
  const Requests = ItemRequests(Items, Edits.Items);
  const Integrated = new Set(Targets.SdkClients);
  return [...Targets.Clients, ...Targets.SdkClients].map((Client): BulkJob => {
    const Payload = ClientPayload(Changed.get(ClientKey(Client)) ?? NONE);
    if (!Integrated.has(Client)) {
      Object.assign(Payload, LaunchPayload(Client, Fields, Edits.Settings));
    }
    const Steps: BulkStep[] = IsEmpty(Payload)
      ? []
      : [{ Call: 'client', UUID: Client.UUID, Payload }];
    for (const Request of Requests) {
      if (Request.UUID === Client.UUID) Steps.push({ Call: 'item', Request });
    }
    return { Name: BulkTargetName(Client), Steps };
  });
}

function CheckPatches(Targets: BulkTargets, Changed: Map<string, Changes>) {
  const ByMonitor = new Map<number, Map<number, CheckPatch>>();
  for (const Entry of Targets.Checks) {
    const Own = Changed.get(CheckKey(Entry));
    if (!Own) continue;
    const Patch: CheckPatch = {
      Method: Entry.Check.Method,
      Values: {},
      Settings: WithPrefix(Own, 'CheckSetting_'),
    };
    if (Own.has('Check_Address')) Patch.Values.Address = String(Own.get('Check_Address')).trim();
    if (Own.has('Check_FailureThreshold')) {
      Patch.Values.FailureThreshold = Nullable(Own.get('Check_FailureThreshold'));
    }
    if (Own.has('Check_DegradedThreshold')) {
      Patch.Values.DegradedThresholdMs = Number(Own.get('Check_DegradedThreshold'));
    }
    const TargetID = Entry.Monitor.TargetID;
    if (!ByMonitor.has(TargetID)) ByMonitor.set(TargetID, new Map());
    ByMonitor.get(TargetID)!.set(Entry.Check.CheckID, Patch);
  }
  return ByMonitor;
}

function MonitorJobs({ Targets }: BulkPlanInput, Changed: Map<string, Changes>): BulkJob[] {
  const Patches = CheckPatches(Targets, Changed);
  // The monitors themselves, and those that only have a check selected.
  const Monitors = new Set<MonitoringTargetView>([
    ...Targets.Monitors,
    ...Targets.Checks.map((Entry) => Entry.Monitor),
  ]);
  return [...Monitors].map((Monitor) => {
    const Own = Changed.get(MonitorKey(Monitor)) ?? NONE;
    const Payload: Record<string, unknown> = {};
    if (Own.has('Monitor_Interval')) Payload.Interval = Milliseconds(Own.get('Monitor_Interval'));
    if (Own.has('GroupID')) Payload.GroupID = Nullable(Own.get('GroupID'));
    if (Own.has('Monitor_FailureThreshold')) {
      Payload.FailureThreshold = Nullable(Own.get('Monitor_FailureThreshold'));
    }
    const Checks = Patches.get(Monitor.TargetID) ?? new Map<number, CheckPatch>();
    const Idle = IsEmpty(Payload) && !Checks.size;
    return {
      Name: BulkTargetName(Monitor),
      Steps: Idle ? [] : [{ Call: 'monitor', TargetID: Monitor.TargetID, Payload, Checks }],
    };
  });
}

function DummyJob(Dummy: DummyClientView, Own: Changes): BulkJob {
  const Payload: Record<string, unknown> = {};
  if (Own.has('Dummy_Interval')) Payload.Interval = Milliseconds(Own.get('Dummy_Interval'));
  if (Own.has('GroupID')) Payload.GroupID = Nullable(Own.get('GroupID'));
  return {
    Name: BulkTargetName(Dummy),
    Steps: IsEmpty(Payload) ? [] : [{ Call: 'dummy', UUID: Dummy.UUID, Payload }],
  };
}

function KioskJob(Kiosk: FreeKioskTerminalView, Own: Changes): BulkJob {
  const Payload: Record<string, unknown> = {};
  if (Own.has('Kiosk_Port')) Payload.Port = Math.round(Number(Own.get('Kiosk_Port')));
  if (Own.has('Kiosk_Interval')) Payload.Interval = Milliseconds(Own.get('Kiosk_Interval'));
  if (Own.has('Kiosk_Timeout')) Payload.TimeoutMs = Milliseconds(Own.get('Kiosk_Timeout'));
  if (Own.has('GroupID')) Payload.GroupID = Nullable(Own.get('GroupID'));
  // A key can be set here, not removed.
  const ApiKey = String(Own.get('Kiosk_ApiKey') ?? '').trim();
  if (ApiKey) Payload.ApiKey = ApiKey;
  const Settings = WithPrefix(Own, KIOSK_SETTING_PREFIX);
  if ('FailureThreshold' in Settings) {
    Settings.FailureThreshold = Nullable(Settings.FailureThreshold);
  }
  const Idle = IsEmpty(Payload) && IsEmpty(Settings);
  return {
    Name: BulkTargetName(Kiosk),
    Steps: Idle ? [] : [{ Call: 'kiosk', UUID: Kiosk.UUID, Payload, Settings }],
  };
}

/** Everything the drafts change, one job per thing that changes. */
export function PlanBulkEdit(Input: BulkPlanInput): BulkJob[] {
  const { Targets, Edits } = Input;
  const Fields = VisibleFields(Input.Fields, Edits.Settings);
  const Changed = ChangesByTarget(Fields, Edits.Settings);
  const Jobs: BulkJob[] = [
    ...ClientJobs(Input, Fields, Changed),
    ...MonitorJobs(Input, Changed),
    ...Targets.Dummies.map((Dummy) => DummyJob(Dummy, Changed.get(DummyKey(Dummy)) ?? NONE)),
    ...Targets.Kiosks.map((Kiosk) => KioskJob(Kiosk, Changed.get(KioskKey(Kiosk)) ?? NONE)),
  ];
  for (const [TagID, On] of Edits.Tags) {
    const Tag = Input.Tags.find((Candidate) => Candidate.TagID === TagID);
    if (Tag) Jobs.push({ Name: TagBadgeLabel(Tag), Steps: [{ Call: 'tag', TagID, On }] });
  }
  return Jobs.filter((Job) => Job.Steps.length > 0);
}

/** Forget the edits that change nothing any more: they are saved, or what they were for is gone. */
export function DropDoneEdits({ Targets, Fields, Items, Tags, Edits }: BulkPlanInput): void {
  for (const Field of Fields) {
    if (!ChangedTargets(Field, Edits.Settings).length) Edits.Settings.delete(Field.ID);
  }
  for (const [Key, Draft] of Edits.Items) {
    if (!ItemRequests(Items, new Map([[Key, Draft]])).length) Edits.Items.delete(Key);
  }
  const Entities = TagEntities(Targets);
  for (const [TagID, On] of Edits.Tags) {
    const Tag = Tags.find((Candidate) => Candidate.TagID === TagID);
    if (!Tag || !NextTagScope(Tag, Entities, [...Tags], On)) Edits.Tags.delete(TagID);
  }
}

/** The first thing that stops a save, in words, or null. */
export function BulkEditError(Input: BulkPlanInput): string | null {
  for (const Field of VisibleFields(Input.Fields, Input.Edits.Settings)) {
    if (!Input.Edits.Settings.has(Field.ID)) continue;
    const Error = FieldError(Field.Field, CurrentValue(Field, Input.Edits.Settings));
    if (Error) return `${Field.Field.Label}: ${Error}`;
  }
  const Item = ItemsError(Input.Items, Input.Edits.Items);
  return Item ? `${Item.Item.Title}: ${Item.Error}` : null;
}

/** Everything that can carry a tag, under the id a tag's scope knows it by. */
export function TagEntities(Targets: BulkTargets): TagBadgeEntity[] {
  const Entity = (ScopedID: string, Of: { GroupID?: number | null }): TagBadgeEntity => ({
    ScopedID,
    GroupID: Of.GroupID ?? null,
  });
  return [
    ...[...Targets.Clients, ...Targets.SdkClients].map((Of) => Entity(Of.UUID, Of)),
    ...Targets.Monitors.map((Of) => Entity(MonitorKey(Of), Of)),
    ...[...Targets.Dummies, ...Targets.Kiosks].map((Of) => Entity(Of.UUID, Of)),
  ];
}

/**
 * A monitor's checks as the server has them now, with the patches put in. Null
 * when they change nothing. The server takes the whole list and deletes what is
 * missing from it, so every check goes along.
 */
export function PatchChecks(
  Live: readonly LiveCheck[],
  Patches: ReadonlyMap<number, CheckPatch>
): DraftCheck[] | null {
  const Before = ArrayOrEmpty(Live as LiveCheck[]).map(CleanCheck);
  const After = Before.map((Check) => {
    const Patch = Patches.get(Number(Check.CheckID));
    if (!Patch) return Check;
    const Settings =
      Patch.Method === Check.Method ? { ...Check.Settings, ...Patch.Settings } : Check.Settings;
    return { ...Check, ...Patch.Values, Settings };
  });
  return SameValue(Before, After) ? null : After;
}
