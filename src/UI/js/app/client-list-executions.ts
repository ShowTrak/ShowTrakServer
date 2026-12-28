// The script-execution panel: the toast listing each run while scripts
// execute, its retry and console buttons, and the UpdateScriptExecutions push
// handler that decides what it shows and when it closes. Split out of
// client-list.ts, which registers it along with the list's other push
// handlers. The list's rows are drawn by client-list-execution-rows.
import type { ScriptExecutionView } from '@showtrak/protocol';
import { Settings } from './state';
import {
  HasLaterTaskJoined,
  AllExecutionsSettled,
  HasDeploymentFailure,
  ShouldAutoDismissExecutions,
} from './lib/execution-panel';
import { HandleNonFatalError } from './utils';
import { IsExecutionConsoleOpen, OpenExecutionConsole } from './execution-console';
import { UpdateManagerHandleExecutions } from './modals';
import { UPDATE_EXECUTION_SCRIPT_NAME } from './update-manager';
import {
  HideExecutionToast,
  Notify,
  OnExecutionToastDismissed,
  SetExecutionsInProgress,
  ShowExecutionToast,
} from './selection-init';
import { IsArray } from '@showtrak/protocol/common';
import {
  GetPanelExecution,
  GetRetryableExecutionIDs,
  RenderExecutionList,
} from './client-list-execution-rows';

// Deployment-toast working state. This mirrors the runtime shape used below and
// cached on `window.__ShowTrakDeploymentUiState`; note the ambient window decl
// (types/global.d.ts) models `failed` as a count, whereas the live code keeps
// the full failed-request array here, so the window value is bridged once below.
export interface DeploymentSummary {
  total: number;
  successful: number;
  failed: ScriptExecutionView[];
  finished: boolean;
  pending: number;
  percent: number;
}

interface DeploymentUiState {
  summary: DeploymentSummary | null;
  requests: ScriptExecutionView[];
  holdUntil: number;
  hadRenderableDeployment: boolean;
}

/** How long the execution panel stays up once everything has settled. */
function ExecutionPanelDwellMs(): number {
  const Setting = (Array.isArray(Settings) ? Settings : []).find(
    (S) => S && S.Key === 'UI_EXECUTION_PANEL_DWELL_SECONDS'
  );
  const Seconds = Number(Setting ? Setting.Value : NaN);
  return (Number.isFinite(Seconds) && Seconds >= 0 ? Seconds : 5) * 1000;
}

// The executions the panel last showed (script runs, not deployments), read
// when the operator dismisses it.
let LastPanelExecutions: ScriptExecutionView[] = [];
// The deployments of the last push when one of them failed, else empty. They keep
// the panel up like a failed script run, and go when the operator dismisses it.
let LastFailedDeployments: ScriptExecutionView[] = [];
// The executions push handler and the last list it saw: re-run when a console
// view closes, so a panel that settled while it was open can now auto-dismiss.
let ExecutionsHandler: ((All: ScriptExecutionView[]) => Promise<void>) | null = null;
let LastAllExecutions: ScriptExecutionView[] = [];
// Set once the operator has shown they are reading the panel (expanded the
// completed list) or a second task joined a run already on screen. A pinned
// panel never closes itself; it stays until the operator closes it, as a run
// with failures does. Cleared whenever the panel goes away.
let ExecutionPanelPinned = false;
// When the operator last pressed Retry. A retry swaps failed rows for fresh
// runs, which would otherwise look like a second task joining and pin the panel.
let LastRetryAt = 0;
const RETRY_PIN_GRACE_MS = 3000;

function IsDeployment(Request: ScriptExecutionView): boolean {
  const Name =
    Request && Request.Script && Request.Script.Name ? String(Request.Script.Name).trim() : '';
  return Name === 'Deploying Scripts';
}

function CancelExecutionAutoDismiss() {
  if (window.__ShowTrakExecutionAutoDismissTimer) {
    clearTimeout(window.__ShowTrakExecutionAutoDismissTimer);
    window.__ShowTrakExecutionAutoDismissTimer = null;
  }
}

/** Keep the panel up until the operator closes it. */
function PinExecutionPanel() {
  ExecutionPanelPinned = true;
  CancelExecutionAutoDismiss();
}

// Ask the server to retry these failed executions. The server re-checks what
// is retryable and replaces each failure's row with the new run.
async function RetryExecutions(RequestIDs: string[], Button: HTMLButtonElement | null) {
  if (!RequestIDs.length) return;
  LastRetryAt = Date.now();
  if (Button) Button.disabled = true;
  try {
    const Result = await window.API.RetryScriptExecutions(RequestIDs);
    const Err = IsArray(Result) ? Result[0] : null;
    if (Err) Notify(`Retry failed: ${String(Err)}`, 'error', 6000);
  } catch (e) {
    HandleNonFatalError('RetryScriptExecutions', e);
  } finally {
    // The button is usually gone by now (its row was replaced); harmless if not.
    if (Button) Button.disabled = false;
  }
}

async function HandleExecutions(AllExecutions: ScriptExecutionView[]) {
  LastAllExecutions = AllExecutions || [];
  try {
    UpdateManagerHandleExecutions(AllExecutions || []);
  } catch (e) {
    HandleNonFatalError('UpdateManagerHandleExecutions', e);
  }
  // Client updates report their progress in the Update Manager, so they never
  // open, fill or hold open the executions panel.
  const Executions = (AllExecutions || []).filter(
    (Request) =>
      !(Request && Request.Script && Request.Script.Name === UPDATE_EXECUTION_SCRIPT_NAME)
  );

  // Close any open popovers before re-render to prevent duplicates
  try {
    $('.exec-info.open').removeClass('open');
  } catch (e) {
    HandleNonFatalError('UpdateScriptExecutions:ClosePopovers', e);
  }
  // Keep the manager's insertion order so newly-started executions append at the
  // bottom of the list and each client visibly works down its own queue.

  // Determine if all executions are for the same action/script
  const names = Array.from(
    new Set(
      Executions.map((r) =>
        r && r.Script && r.Script.Name ? String(r.Script.Name).trim() : null
      ).filter(Boolean)
    )
  );
  const uniformScriptName = names.length === 1 ? names[0] : null;
  const nonDeploymentExecutions = Executions.filter((Request) => !IsDeployment(Request));
  const deployments = Executions.filter(IsDeployment);
  LastFailedDeployments = HasDeploymentFailure(deployments) ? deployments : [];

  if (!window.__ShowTrakExecutionAutoDismissTimer) {
    window.__ShowTrakExecutionAutoDismissTimer = null;
  }

  SetExecutionsInProgress(
    nonDeploymentExecutions.some((Request) => Request && Request.Status === 'Pending')
  );

  // Suppress deployment-only execution toasts. Deployments still run server-side,
  // but they should not hijack the execution UI on app load or integrated actions.
  // One that failed does open the panel: nothing else tells the operator that a
  // client is left without its scripts.
  if (nonDeploymentExecutions.length === 0 && LastFailedDeployments.length === 0) {
    CancelExecutionAutoDismiss();
    HideExecutionToast();
    ExecutionPanelPinned = false;
    LastPanelExecutions = [];
    return;
  }

  UpdateExecutionAutoDismiss(nonDeploymentExecutions);

  const {
    deploymentRequests,
    deploymentSummary,
    hasFreshDeploymentData,
    deploymentUiState,
    now,
    hasRenderableDeploymentToast,
  } = ResolveDeployment(Executions, nonDeploymentExecutions);

  // Script runs are listed whatever the deployments are doing: one that waits for a
  // deployment, or was refused after one that failed, is shown with that deployment.
  // Each row then says which script it is, or that it is the deployment.
  const hasRuns = nonDeploymentExecutions.length > 0;
  const panelScriptName = hasRenderableDeploymentToast && hasRuns ? null : uniformScriptName;

  // Ensure toast exists and is visible with dynamic title
  if (hasRenderableDeploymentToast || hasRuns) {
    const ToastTitle =
      hasRenderableDeploymentToast && !hasRuns
        ? 'Deploying Scripts'
        : panelScriptName || 'Script Executions';
    ShowExecutionToast(ToastTitle);
  }

  // Ignore transient empty updates so we don't flash an empty deployment toast.
  if (!hasRenderableDeploymentToast && nonDeploymentExecutions.length === 0) {
    // Ignore empty transient updates while deployment has recently been visible.
    if (
      !hasFreshDeploymentData &&
      deploymentUiState.hadRenderableDeployment &&
      deploymentUiState.summary &&
      now < (deploymentUiState.holdUntil || 0)
    ) {
      return;
    }
    if (!window.__ShowTrakDeploymentAutoDismissTimer) {
      deploymentUiState.hadRenderableDeployment = false;
      HideExecutionToast();
    }
    return;
  }

  const listEl = document.getElementById('SHOWTRAK_EXECUTION_LIST');
  if (!listEl) return;

  const renderExecutions = hasRenderableDeploymentToast
    ? [...deploymentRequests, ...nonDeploymentExecutions]
    : nonDeploymentExecutions;

  RenderExecutionList(
    listEl,
    hasRenderableDeploymentToast ? deploymentSummary : null,
    renderExecutions,
    panelScriptName,
    PinExecutionPanel
  );
}

// Auto-dismiss the execution panel a dwell time (UI_EXECUTION_PANEL_DWELL_SECONDS)
// after every execution has SETTLED cleanly. Queued and running executions
// are both Status='Pending', so the panel stays open while any work remains,
// and if a new batch is started within the dwell the else-branch below
// cancels the countdown; the panel only closes once the dwell has passed
// since the LAST script finished. If anything failed it never closes itself:
// the operator dismisses it (see OnExecutionToastDismissed below).
// A failed deployment keeps it up in the same way.
// Nor does a pinned panel (see ExecutionPanelPinned): a second task joining
// a run still on screen pins it, so finishing that task does not sweep away
// the first one's results while the operator may be reading them.
function UpdateExecutionAutoDismiss(nonDeploymentExecutions: ScriptExecutionView[]) {
  if (
    Date.now() - LastRetryAt > RETRY_PIN_GRACE_MS &&
    HasLaterTaskJoined(LastPanelExecutions, nonDeploymentExecutions)
  ) {
    ExecutionPanelPinned = true;
  }
  LastPanelExecutions = nonDeploymentExecutions;
  const shouldAutoDismissNonDeployment =
    !ExecutionPanelPinned &&
    LastFailedDeployments.length === 0 &&
    ShouldAutoDismissExecutions(nonDeploymentExecutions);

  // Never close the panel under an operator who is reading a console; the
  // view re-runs this check when it closes.
  if (shouldAutoDismissNonDeployment && !IsExecutionConsoleOpen()) {
    if (!window.__ShowTrakExecutionAutoDismissTimer) {
      window.__ShowTrakExecutionAutoDismissTimer = setTimeout(async () => {
        window.__ShowTrakExecutionAutoDismissTimer = null;
        HideExecutionToast();
        ExecutionPanelPinned = false;
        LastPanelExecutions = [];
        // Wipe the finished rows now the panel is gone, so the next run renders
        // into an empty list rather than stacking on the previous batch. Only
        // settled entries are dropped; anything queued or running in the
        // meantime survives.
        try {
          await window.API.ClearSettledScriptExecutions();
        } catch (e) {
          HandleNonFatalError('ClearSettledScriptExecutions', e);
        }
      }, ExecutionPanelDwellMs());
    }
  } else {
    CancelExecutionAutoDismiss();
  }
}

// The deployment's progress across its requests.
function SummariseDeployment(deploymentRequests: ScriptExecutionView[]): DeploymentSummary {
  const deploymentSummary: DeploymentSummary = {
    total: deploymentRequests.length,
    successful: deploymentRequests.filter((Request) => Request.Status === 'Completed').length,
    failed: deploymentRequests.filter((Request) => Request.Status === 'Failed'),
    finished: false,
    pending: 0,
    percent: 0,
  };
  deploymentSummary.finished =
    deploymentSummary.total > 0 &&
    deploymentSummary.successful + deploymentSummary.failed.length === deploymentSummary.total;
  deploymentSummary.pending =
    deploymentSummary.total - deploymentSummary.successful - deploymentSummary.failed.length;
  deploymentSummary.percent =
    deploymentSummary.total > 0
      ? Math.round(
          ((deploymentSummary.successful + deploymentSummary.failed.length) /
            deploymentSummary.total) *
            100
        )
      : 0;
  return deploymentSummary;
}

// The deployment ("Deploying Scripts") side of a push: its summary, held over
// a queue reset, whether it gets its own node at the top of the panel, and its
// auto-dismiss.
function ResolveDeployment(
  Executions: ScriptExecutionView[],
  nonDeploymentExecutions: ScriptExecutionView[]
) {
  let deploymentRequests = Executions.filter(
    (Request) =>
      Request &&
      Request.Script &&
      typeof Request.Script.Name === 'string' &&
      Request.Script.Name.trim() === 'Deploying Scripts'
  );
  const hasFreshDeploymentData = deploymentRequests.length > 0;

  let deploymentSummary = SummariseDeployment(deploymentRequests);

  if (!window.__ShowTrakDeploymentUiState) {
    window.__ShowTrakDeploymentUiState = {
      summary: null,
      requests: [],
      holdUntil: 0,
      hadRenderableDeployment: false,
    };
  }
  // Bridge the ambient window type (which models `summary.failed` as a count and
  // `requests` as unknown[]) to the richer runtime shape actually stored here.
  const deploymentUiState = window.__ShowTrakDeploymentUiState as unknown as DeploymentUiState;
  const now = Date.now();

  if (deploymentSummary.total > 0) {
    deploymentUiState.summary = {
      total: deploymentSummary.total,
      successful: deploymentSummary.successful,
      failed: deploymentSummary.failed,
      finished: deploymentSummary.finished,
      pending: deploymentSummary.pending,
      percent: deploymentSummary.percent,
    };
    deploymentUiState.requests = deploymentRequests;
    // Hold briefly so queue reset/reenqueue does not cause visible flicker.
    deploymentUiState.holdUntil = deploymentSummary.finished ? now + 3200 : now + 15000;
  } else if (
    !hasFreshDeploymentData &&
    deploymentUiState.summary &&
    deploymentUiState.summary.finished === false &&
    now < (deploymentUiState.holdUntil || 0)
  ) {
    deploymentSummary = deploymentUiState.summary;
    deploymentRequests = Array.isArray(deploymentUiState.requests)
      ? (deploymentUiState.requests as typeof deploymentRequests)
      : [];
  }

  const hasActiveDeployment = deploymentSummary.total > 0 && !deploymentSummary.finished;
  const hasDeploymentIssues = deploymentSummary.finished && deploymentSummary.failed.length > 0;
  const hasDeploymentSuccess =
    deploymentSummary.total > 0 &&
    deploymentSummary.finished &&
    deploymentSummary.failed.length === 0;
  const hasOnlyDeploymentExecutions = nonDeploymentExecutions.length === 0;
  const shouldDisplayDeploymentToast =
    hasActiveDeployment ||
    hasDeploymentIssues ||
    (hasDeploymentSuccess && hasOnlyDeploymentExecutions);
  const hasRenderableDeploymentToast =
    shouldDisplayDeploymentToast &&
    Array.isArray(deploymentRequests) &&
    deploymentRequests.length > 0;

  if (hasRenderableDeploymentToast) {
    deploymentUiState.hadRenderableDeployment = true;
  }

  UpdateDeploymentAutoDismiss(deploymentSummary, nonDeploymentExecutions);

  return {
    deploymentRequests,
    deploymentSummary,
    hasFreshDeploymentData,
    deploymentUiState,
    now,
    hasRenderableDeploymentToast,
  };
}

// A deployment that finished cleanly, with nothing else in the panel, closes
// it after a few seconds.
function UpdateDeploymentAutoDismiss(
  deploymentSummary: DeploymentSummary,
  nonDeploymentExecutions: ScriptExecutionView[]
) {
  if (!window.__ShowTrakDeploymentAutoDismissTimer) {
    window.__ShowTrakDeploymentAutoDismissTimer = null;
  }

  if (
    deploymentSummary.total > 0 &&
    deploymentSummary.finished &&
    deploymentSummary.failed.length === 0 &&
    nonDeploymentExecutions.length === 0 &&
    !IsExecutionConsoleOpen()
  ) {
    if (!window.__ShowTrakDeploymentAutoDismissTimer) {
      window.__ShowTrakDeploymentAutoDismissTimer = setTimeout(() => {
        window.__ShowTrakDeploymentAutoDismissTimer = null;
        HideExecutionToast();
      }, 3000);
    }
  } else if (window.__ShowTrakDeploymentAutoDismissTimer) {
    clearTimeout(window.__ShowTrakDeploymentAutoDismissTimer);
    window.__ShowTrakDeploymentAutoDismissTimer = null;
  }
}

// Registers the execution panel's buttons, its dismiss hook and the
// UpdateScriptExecutions push handler.
export function InitExecutionPanelPush() {
  // A batch that finished with failures stays up until the operator closes it.
  // Closing it then drops the settled rows, as the auto-dismiss does for a clean
  // batch, so the next push neither reopens the panel on old failures nor
  // stacks a new run under them. Anything still queued or running is kept.
  // Retry buttons: one per retryable failed row, plus "Retry N failed" in the
  // panel header. Delegated, so they survive the in-place row updates.
  $(document)
    .off('click.execRetry')
    .on(
      'click.execRetry',
      '#EXECUTION_TOAST [data-retry-request]',
      function (this: HTMLElement, e) {
        e.preventDefault();
        const RequestID = this.getAttribute('data-retry-request');
        if (RequestID) void RetryExecutions([RequestID], this as HTMLButtonElement);
      }
    )
    .on(
      'click.execRetry',
      '#EXECUTION_TOAST [data-console-request]',
      function (this: HTMLElement, e) {
        e.preventDefault();
        const Execution = GetPanelExecution(this.getAttribute('data-console-request') || '');
        if (!Execution) return;
        // When the view closes, re-evaluate the panel: it may have settled (and
        // become due to close itself) while the operator was reading.
        OpenExecutionConsole(Execution, () => {
          if (ExecutionsHandler) void ExecutionsHandler(LastAllExecutions);
        });
      }
    )
    .on('click.execRetry', '#EXECUTION_TOAST [data-retry-all]', function (e) {
      e.preventDefault();
      void RetryExecutions(GetRetryableExecutionIDs().slice(), this as HTMLButtonElement);
    });

  OnExecutionToastDismissed(() => {
    ExecutionPanelPinned = false;
    const Settled = AllExecutionsSettled([...LastPanelExecutions, ...LastFailedDeployments]);
    // A task started after this is a fresh run, not one joining this panel.
    LastPanelExecutions = [];
    LastFailedDeployments = [];
    if (!Settled) return;
    window.API.ClearSettledScriptExecutions().catch((e: unknown) =>
      HandleNonFatalError('ClearSettledScriptExecutions:Dismiss', e)
    );
  });
  ExecutionsHandler = HandleExecutions;
  window.API.UpdateScriptExecutions(HandleExecutions);
}
