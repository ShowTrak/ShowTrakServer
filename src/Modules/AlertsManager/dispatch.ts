// Running an event past the rules: every enabled rule whose scope and trigger
// match fires its actions, then records a history row and broadcasts
// AlertTriggered.
import { Manager as AlertActions } from '../AlertActions';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as TagManager } from '../TagManager';
import { ScopeReferencesTags } from '../ScopeMatching';
import type { AlertRuleView, TagView } from '@showtrak/protocol';
import { IsObject } from '@showtrak/protocol/common';
import { isScopeMatch, triggerMatches, describeContext } from './evaluation';
import type { AlertContext } from './evaluation';
import { writeHistory } from './history';
import { AlertActionsEnabled, RuleList } from './state';
import type { AlertActionResultSummary } from './types';

async function executeRule(Rule: AlertRuleView, Context: AlertContext) {
  if (!AlertActionsEnabled) return;

  const Actions = Array.isArray(Rule.Actions) ? Rule.Actions : [];
  if (!Actions.length) return;

  const Description = describeContext(Context);
  const EventContext = {
    ...Context,
    Description,
  };

  const Settled = await Promise.allSettled(
    Actions.map((Action) =>
      AlertActions.Execute(Action, {
        ...EventContext,
      })
    )
  );

  const Results: AlertActionResultSummary[] = Settled.map((Result, Index) => {
    const ActionType = Actions[Index] && Actions[Index].Type ? Actions[Index].Type : 'unknown';
    if (Result.status === 'fulfilled') {
      return {
        Type: ActionType,
        Success: !!(Result.value && Result.value.Success),
        Error: Result.value && Result.value.Error ? Result.value.Error : null,
      };
    }
    const Reason: unknown = Result.reason;
    return {
      Type: ActionType,
      Success: false,
      Error: IsObject(Reason) && Reason.message ? String(Reason.message) : String(Reason),
    };
  });

  await writeHistory(Rule, Context, Results);

  BroadcastManager.emit('AlertTriggered', {
    RuleID: Rule.RuleID,
    RuleTitle: Rule.Title,
    TriggerType: Context.TriggerType,
    Context: EventContext,
    Results,
    Timestamp: Date.now(),
  });
}

export async function evaluateAgainstRules(Context: AlertContext) {
  // Rules that target tags need the tag list to resolve membership. Reading it
  // costs a query, so it is fetched once per event and only when some enabled
  // rule actually names a tag; the common case (no tag-targeted rules) still
  // evaluates without touching the DB.
  let Tags: TagView[] | undefined;
  if (RuleList.some((Rule) => Rule.Enabled && ScopeReferencesTags(Rule.Scope))) {
    Tags = await TagManager.GetAllViews();
  }

  // Every matching rule runs at once rather than one after another: each rule's
  // actions are independent of every other rule's, and in sequence a single
  // rule with an unreachable webhook held up every rule after it (its in-app
  // alert and sound included) for the whole request timeout. Each rule still
  // records its history row and AlertTriggered event when its own actions are
  // done, so those now arrive in completion order rather than rule order.
  const Matching = RuleList.filter(
    (Rule) => Rule.Enabled && isScopeMatch(Rule, Context, Tags) && triggerMatches(Rule, Context)
  );
  await Promise.all(Matching.map((Rule) => executeRule(Rule, Context)));
}
