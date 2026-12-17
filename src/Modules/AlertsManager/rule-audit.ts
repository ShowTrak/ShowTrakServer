// --- Audit log ---------------------------------------------------------------
// A rule is reported in the editor's terms. Action settings are never shown:
// webhook URLs and tokens live there, so a settings edit reads as "Changed".
import { Manager as AlertActions } from '../AlertActions';
import type { AlertRuleView } from '@showtrak/protocol';
import { DiffFields, type FieldSpec } from '../AuditLog/diff';
import { TRIGGER_CATALOG } from './triggers';

function TriggerNames(Rule: AlertRuleView): string | null {
  const Names = (Rule.TriggerTypes || []).map(
    (ID) => TRIGGER_CATALOG.find((Entry) => Entry.ID === ID)?.Name || ID
  );
  return Names.length ? Names.join(', ') : null;
}

function ActionNames(Rule: AlertRuleView): string | null {
  const Names = (Rule.Actions || []).map(
    (Action) => AlertActions.Get(Action.Type)?.Name || Action.Type
  );
  return Names.length ? Names.join(', ') : null;
}

function Counted(Count: number, Noun: string): string | null {
  return Count ? `${Count} ${Noun}${Count === 1 ? '' : 's'}` : null;
}

function ScopeSummary(Rule: AlertRuleView): string {
  const Scope = Rule.Scope || { Workspace: false, Groups: [], Clients: [], Tags: [] };
  if (Scope.Workspace) return 'Everything';
  const Parts = [
    Counted((Scope.Groups || []).length, 'group'),
    Counted((Scope.Clients || []).length, 'client'),
    Counted((Scope.Tags || []).length, 'tag'),
  ].filter(Boolean);
  return Parts.length ? Parts.join(', ') : 'Nothing';
}

// Settings are compared whole and reported as changed: they are JSON, and the
// action settings hold credentials.
const RULE_AUDIT_FIELDS: readonly FieldSpec<AlertRuleView>[] = [
  { Key: 'Title', Label: 'Rule Title' },
  { Key: 'Enabled', Label: 'Enabled' },
  { Key: 'TriggerTypes', Label: 'Triggers', Format: (_Value, Rule) => TriggerNames(Rule) },
  {
    Key: 'TriggerConfig',
    Label: 'Trigger settings',
    Format: (Value) => JSON.stringify(Value || {}),
    Secret: true,
  },
  { Key: 'Actions', Label: 'Actions', Format: (_Value, Rule) => ActionNames(Rule) },
  {
    Key: 'Actions',
    Label: 'Action settings',
    Format: (Value) => JSON.stringify(Value || []),
    Secret: true,
  },
];

export function RuleChanges(Before: AlertRuleView, After: AlertRuleView) {
  const Changes = DiffFields(Before, After, RULE_AUDIT_FIELDS);
  // A new set of actions changes their settings too; one line says it.
  const Fields = new Set(Changes.map((Change) => Change.Field));
  const Kept = Changes.filter(
    (Change) =>
      !(Change.Field === 'Action settings' && Fields.has('Actions')) &&
      !(Change.Field === 'Trigger settings' && Fields.has('Triggers'))
  );
  if (JSON.stringify(Before.Scope || {}) !== JSON.stringify(After.Scope || {})) {
    // The counts alone would hide a swap of one client for another.
    const From = ScopeSummary(Before);
    const To = ScopeSummary(After);
    Kept.push(
      From === To ? { Field: 'Targets', From: null, To: 'Changed' } : { Field: 'Targets', From, To }
    );
  }
  return Kept;
}

export function RuleAuditBase(Rule: AlertRuleView) {
  return { EntityType: 'alert-rule' as const, EntityID: Rule.RuleID, EntityName: Rule.Title };
}
