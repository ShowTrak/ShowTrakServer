// What an alert rule says, in words: the server's trigger catalogue as the
// allowlist of trigger IDs, the scope adapters over ./lib/scope-model, and the
// one-line summary each rule shows in the manager ("When FOH PC is offline,
// create a ShowTrak alert."). Pure apart from reading the shared caches; the
// Alert Rules manager (./alert-rules) exports all of it.
import {
  AlertActionTypesCache,
  AlertScopeGroups,
  AlertTriggerTypesCache,
  AllClients,
  DummyClients,
  MonitoringTargets,
} from './state';
import type { AlertScopeModel } from './state';
import type { AlertRuleView, AlertTriggerType } from '@showtrak/protocol';
import {
  buildScopeModel,
  resolveScopeTargetValues,
  scopeToSelectedValues,
  scopeClientValueToScopedID,
  summarizeScopeSelection,
} from './lib/scope-model';

/** Permissive scope shape accepted by read-only helpers (covers `{}`, rule scope, parsed scope). */
type AlertScopeInput = {
  Workspace?: boolean;
  Groups?: unknown[];
  Clients?: unknown[];
};

// The server's trigger catalog (AlertsManager/triggers) is the allowlist: an ID
// it does not offer is dropped rather than passed through, so a rule cannot be
// made to fire on an arbitrary string and a stale rule naming a removed trigger
// degrades to "no triggers" instead of matching everything.
function catalogTrigger(ID: string): AlertTriggerType | undefined {
  return (AlertTriggerTypesCache || []).find((T) => `${T.ID || ''}`.toUpperCase() === ID);
}

// Keep only allowed, deduped trigger IDs. Empty input yields an empty list; the
// editor supplies a sensible default separately (see DefaultAlertTriggerTypes).
export function NormalizeAlertTriggerTypes(TriggerTypes: unknown): string[] {
  const List = Array.isArray(TriggerTypes)
    ? TriggerTypes
    : TriggerTypes == null
      ? []
      : [TriggerTypes];
  const Out: string[] = [];
  const Seen = new Set<string>();
  for (const Raw of List) {
    const Normalized = `${Raw == null ? '' : Raw}`.trim().toUpperCase();
    if (!catalogTrigger(Normalized) || Seen.has(Normalized)) continue;
    Seen.add(Normalized);
    Out.push(Normalized);
  }
  return Out;
}

// First trigger in the catalog, falling back to CLIENT_OFFLINE. Used as the
// default selection for a brand-new rule so a trigger is always chosen.
export function DefaultAlertTriggerTypes(): string[] {
  const First = (AlertTriggerTypesCache || []).find((T) => T && T.ID);
  return [First ? `${First.ID}`.toUpperCase() : 'CLIENT_OFFLINE'];
}

// Human-readable trigger names (from the loaded catalog) for a list of IDs.
export function triggerNamesByIDs(TriggerTypes: string[]): string[] {
  return TriggerTypes.map((ID) => {
    const Match = catalogTrigger(ID);
    return Match ? Match.Name : ID;
  });
}

// The scope model/resolution/rendering now live in the shared ./lib/scope-model
// module; these keep their historical names as thin adapters over it so the rest
// of the Alert Rules manager (and its editor flow) is unchanged.
export function buildAlertScopeModel(): AlertScopeModel {
  return buildScopeModel({ Groups: AlertScopeGroups });
}

export function alertClientValueToScopedID(Value: string) {
  return scopeClientValueToScopedID(Value);
}

export function resolveAlertScopeTargetValues(
  Scope: AlertScopeInput,
  Model = buildAlertScopeModel()
) {
  return resolveScopeTargetValues(Scope, Model);
}

export function alertScopeToSelectedValues(Scope: AlertScopeInput) {
  return scopeToSelectedValues(Scope);
}

export function summarizeAlertScopeSelection(
  Model: AlertScopeModel,
  Scope: AlertScopeInput,
  Placeholder: string
) {
  return summarizeScopeSelection(Model, Scope, Placeholder);
}

export function actionTypeByID(ID: string) {
  return AlertActionTypesCache.find((A) => A.ID === ID) || null;
}

export function actionTypeNameByID(ID: string) {
  const ActionType = actionTypeByID(ID);
  return ActionType && ActionType.Name ? ActionType.Name : String(ID || 'action');
}

export function triggerSummaryText(TriggerType: string) {
  const Match = catalogTrigger(`${TriggerType || ''}`.toUpperCase());
  return (Match && Match.Summary) || 'triggers';
}

// Join several trigger phrases with "or" so a multi-trigger rule reads naturally
// (e.g. "is offline or is online"). Falls back to a generic phrase when empty.
export function triggersSummaryText(TriggerTypes: string[]) {
  const List = NormalizeAlertTriggerTypes(TriggerTypes);
  if (!List.length) return 'triggers';
  const Phrases = List.map((Type) => triggerSummaryText(Type));
  if (Phrases.length === 1) return Phrases[0];
  if (Phrases.length === 2) return `${Phrases[0]} or ${Phrases[1]}`;
  return `${Phrases.slice(0, -1).join(', ')}, or ${Phrases[Phrases.length - 1]}`;
}

// How each built-in action type reads in a rule summary: its verb, then what it
// acts on, once and in the plural. Any other type reads as "run <its name>".
const ACTION_SUMMARY_PHRASES = new Map<string, { Verb: string; One: string; Many: string }>([
  ['osc-trigger', { Verb: 'send', One: 'an OSC message', Many: 'OSC messages' }],
  ['discord-webhook', { Verb: 'send', One: 'a message on Discord', Many: 'messages on Discord' }],
  ['slack-webhook', { Verb: 'send', One: 'a message on Slack', Many: 'messages on Slack' }],
  ['teams-webhook', { Verb: 'send', One: 'a message on Teams', Many: 'messages on Teams' }],
  ['telegram-bot', { Verb: 'send', One: 'a message on Telegram', Many: 'messages on Telegram' }],
  ['http-api', { Verb: 'send', One: 'an HTTP request', Many: 'HTTP requests' }],
  ['play-sound', { Verb: 'play', One: 'an alert sound', Many: 'alert sounds' }],
  ['play-custom-audio', { Verb: 'play', One: 'a custom audio asset', Many: 'custom audio assets' }],
  ['showtrak-alert', { Verb: 'create', One: 'a ShowTrak alert', Many: 'ShowTrak alerts' }],
]);

export function summarizeActionType(Type: string, Count: number) {
  const Phrase = ACTION_SUMMARY_PHRASES.get(Type);
  if (Phrase) {
    return Count > 1 ? `${Phrase.Verb} ${Count} ${Phrase.Many}` : `${Phrase.Verb} ${Phrase.One}`;
  }
  const Name = actionTypeNameByID(Type);
  return Count > 1 ? `run ${Count} ${Name} actions` : `run ${Name}`;
}

export function naturalJoin(Items: string[]) {
  if (!Array.isArray(Items) || !Items.length) return '';
  if (Items.length === 1) return Items[0];
  if (Items.length === 2) return `${Items[0]} and ${Items[1]}`;
  return `${Items.slice(0, -1).join(', ')}, and ${Items[Items.length - 1]}`;
}

export function targetNameFromScopedID(ScopedID: string) {
  const ID = String(ScopedID || '');
  if (!ID) return 'Target';

  if (ID.startsWith('monitor:')) {
    const TargetID = ID.slice('monitor:'.length);
    const Monitor = (MonitoringTargets || []).find((T) => String(T.TargetID) === TargetID);
    return Monitor
      ? Monitor.Nickname || Monitor.Address || `Target ${TargetID}`
      : `Target ${TargetID}`;
  }

  const Dummy = (DummyClients || []).find((Entry) => String(Entry.UUID) === ID);
  if (Dummy) return Dummy.Nickname || Dummy.DummyID || Dummy.UUID;

  const Client = (AllClients || []).find((C) => String(C.UUID) === ID);
  return Client ? Client.Nickname || Client.Hostname || Client.UUID : ID;
}

export function scopedTargetsInfo(Rule: AlertRuleView) {
  const Model = buildAlertScopeModel();
  const Scope: AlertScopeInput = Rule && Rule.Scope ? Rule.Scope : {};
  if (Scope.Workspace) {
    const WorkspaceTargets = Model.AllClientValues.map((Value) =>
      targetNameFromScopedID(alertClientValueToScopedID(Value))
    );
    return {
      Count: WorkspaceTargets.length,
      SingleName: WorkspaceTargets.length === 1 ? WorkspaceTargets[0] : null,
    };
  }

  const IDs = Array.from(resolveAlertScopeTargetValues(Scope, Model)).map((Value) =>
    alertClientValueToScopedID(Value)
  );
  return {
    Count: IDs.length,
    SingleName: IDs.length === 1 ? targetNameFromScopedID(IDs[0]!) : null, // length === 1
  };
}

export function buildRuleSummary(Rule: AlertRuleView) {
  const TriggerText = triggersSummaryText(Rule && Rule.TriggerTypes ? Rule.TriggerTypes : []);
  const ScopeInfo = scopedTargetsInfo(Rule);
  const Actions = Array.isArray(Rule && Rule.Actions) ? Rule.Actions : [];

  const CountsByType = new Map<string, number>();
  for (const Action of Actions) {
    const Type = String((Action && Action.Type) || 'action');
    CountsByType.set(Type, (CountsByType.get(Type) || 0) + 1);
  }

  const ActionPhrases: string[] = [];
  for (const [Type, Count] of CountsByType.entries()) {
    ActionPhrases.push(summarizeActionType(Type, Count));
  }

  const ActionText = ActionPhrases.length ? naturalJoin(ActionPhrases) : 'take no actions';
  const Subject = ScopeInfo.SingleName ? ScopeInfo.SingleName : `one of ${ScopeInfo.Count} targets`;
  return `When ${Subject} ${TriggerText}, ${ActionText}.`;
}
