// AlertHistory: the row each rule firing records, and the retention that keeps
// the table bounded.
import { CreateLogger } from '../Logger';
import { Manager as DB } from '../DB';
import { CreateAlertHistoryRepository } from '../DB/repositories/alert-history';
import { HISTORY_RETENTION_MS, HISTORY_RETENTION_SWEEP_INTERVAL_MS } from '../Config/constants';
import type { AlertRuleView } from '@showtrak/protocol';
import type { AlertContext } from './evaluation';
import type { AlertActionResultSummary } from './types';

const Logger = CreateLogger('AlertsManager');

// Constructed with this module's DB import so test-injected DB mocks flow
// through the repositories unchanged.
const HistoryRepo = CreateAlertHistoryRepository(DB);

// AlertHistory retention. The table is append-only (a row per rule firing), so
// without a cap it grows without bound over a long-running show. Rows older than
// HISTORY_RETENTION_MS (12h) are dropped, and the newest ALERT_HISTORY_MAX_ROWS
// bound a burst inside that window. Pruned on a low-frequency unref'd timer
// (plus once at Init to bound histories carried over from a previous session).
const ALERT_HISTORY_MAX_ROWS = 10000;
const ALERT_HISTORY_PRUNE_INTERVAL_MS = HISTORY_RETENTION_SWEEP_INTERVAL_MS;
let historyPruneTimer: ReturnType<typeof setInterval> | null = null;

async function pruneAlertHistory() {
  try {
    const [AgeErr] = await HistoryRepo.PruneOlderThan(Date.now() - HISTORY_RETENTION_MS);
    if (AgeErr) Logger.error('Failed to prune alert history', AgeErr);
    const [Err] = await HistoryRepo.PruneToMaxRows(ALERT_HISTORY_MAX_ROWS);
    if (Err) Logger.error('Failed to prune alert history', Err);
  } catch (error) {
    Logger.error('Failed to prune alert history', error);
  }
}

export function startHistoryPruning() {
  if (historyPruneTimer) return;
  historyPruneTimer = setInterval(() => {
    void pruneAlertHistory();
  }, ALERT_HISTORY_PRUNE_INTERVAL_MS);
  if (typeof historyPruneTimer.unref === 'function') historyPruneTimer.unref();
  void pruneAlertHistory();
}

// What a history row records about the event: the context minus RawData.
//
// RawData is the whole live entity (a client with every vital, USB device,
// display and application it reports), there for the actions that forward the
// context (the http-api webhook body posts it unchanged). Stored per row it was
// most of a saved show file (1.94 MB of a 2.74 MB file) for a table nothing
// reads back; the projection keeps the event's own fields (who, what, the
// device/application/metric involved) at a few hundred bytes a row.
function historyContext(Context: AlertContext) {
  const { RawData: _RawData, ...Recorded } = Context;
  return Recorded;
}

export async function writeHistory(
  Rule: AlertRuleView,
  Context: AlertContext,
  Results: AlertActionResultSummary[]
) {
  const ResultPayload = {
    Actions: Results,
  };
  const [Err] = await HistoryRepo.Insert({
    RuleID: Rule.RuleID,
    // Record the specific stimulus that fired, not the rule's whole trigger list.
    TriggerType: Context.TriggerType,
    TriggerSource: Context.EntityType,
    Context: JSON.stringify(historyContext(Context)),
    Result: JSON.stringify(ResultPayload),
    Timestamp: Date.now(),
  });
  if (Err) Logger.error('Failed to persist alert history', Err);
}
