// The execution panel's list: the deployment summary node, the collapsed
// completed section and one row per execution, all patched in place on every
// push. Split out of client-list-executions.ts, which decides what the panel
// shows and when it closes.
import type { ScriptExecutionView } from '@showtrak/protocol';
import { ScriptList } from './state';
import {
  CountCompletedExecutions,
  GetCompletedSectionLabel,
  GetExecutionVisualState,
  GetReportedProgress,
  GetRetryAllLabel,
  IsRetryableExecution,
  type ExecutionVisualState,
} from './lib/execution-panel';
import { Safe } from './utils';
import type { DeploymentSummary } from './client-list-executions';

// The execution panel's rows by RequestID, with the parts each push touches.
interface ExecutionRow {
  El: HTMLElement;
  // The script's name, shown while the panel lists more than one.
  Chip: HTMLElement | null;
  Actions: HTMLElement | null;
  Time: HTMLElement | null;
  Inline: HTMLElement | null;
  // The fill scale last written, so an unchanged one is not re-set.
  Progress: string;
}
const ExecutionRows = new Map<string, ExecutionRow>();

const COMPLETED_SECTION_KEY = '__completed__';

// RequestIDs of the failures the panel currently offers to retry.
let RetryableExecutionIDs: string[] = [];
// Every execution the panel last rendered, by RequestID (for the console view).
let PanelExecutionsByID = new Map<string, ScriptExecutionView>();

/** The execution a row's console button shows. */
export function GetPanelExecution(RequestID: string): ScriptExecutionView | undefined {
  return PanelExecutionsByID.get(RequestID);
}

/** The RequestIDs the panel currently offers to retry. */
export function GetRetryableExecutionIDs(): string[] {
  return RetryableExecutionIDs;
}

// The collapsed "completed" section, pinned to the top of the execution list
// (under the deployment summary when there is one). Completed rows are moved
// into its body, which stays hidden until the operator expands it, so the list
// only shows what is still queued, running or failed. Created on first use and
// reused after; the expanded state lives on the element, so a fresh batch (a
// new element) starts collapsed. Returns the body the completed rows go in.
function EnsureCompletedSection(
  ListEl: HTMLElement,
  Completed: number,
  Total: number,
  OnExpanded: () => void
): HTMLElement {
  let Section = ListEl.querySelector<HTMLElement>(
    `:scope > [data-exec-key="${COMPLETED_SECTION_KEY}"]`
  );
  if (!Section) {
    Section = document.createElement('div');
    Section.className = 'exec-completed';
    Section.setAttribute('data-exec-key', COMPLETED_SECTION_KEY);
    Section.innerHTML = `
      <button type="button" class="exec-completed-toggle" aria-expanded="false">
        <i class="bi bi-chevron-right exec-completed-chevron" aria-hidden="true"></i>
        <i class="bi bi-check-circle-fill exec-completed-icon" aria-hidden="true"></i>
        <span class="exec-completed-label"></span>
      </button>
      <div class="exec-completed-list" hidden></div>`;
    const Toggle = Section.querySelector<HTMLElement>('.exec-completed-toggle');
    const Body = Section.querySelector<HTMLElement>('.exec-completed-list');
    const El = Section;
    if (Toggle && Body) {
      Toggle.addEventListener('click', () => {
        const Open = Toggle.getAttribute('aria-expanded') !== 'true';
        Toggle.setAttribute('aria-expanded', String(Open));
        Body.hidden = !Open;
        El.classList.toggle('open', Open);
        // Expanding shows intent to read (e.g. console output), so the panel
        // must not close itself under the operator from here on.
        if (Open) OnExpanded();
      });
    }
  }
  const Deploy = ListEl.querySelector<HTMLElement>(':scope > [data-exec-key="__deploy__"]');
  const Anchor = Deploy ? Deploy.nextElementSibling : ListEl.firstElementChild;
  if (Section !== Anchor) ListEl.insertBefore(Section, Anchor);
  const Label = Section.querySelector<HTMLElement>('.exec-completed-label');
  const Text = GetCompletedSectionLabel(Completed, Total);
  if (Label && Label.textContent !== Text) Label.textContent = Text;
  return Section.querySelector<HTMLElement>('.exec-completed-list') || Section;
}

// Durations render white regardless of how long they took; the row's state
// (fill colour + indicator) already carries success/failure, so colouring the
// timing on top of it read as a second, conflicting signal.
function durationText(ms: number) {
  return `<small class="exec-duration">${Safe(ms)}ms</small>`;
}

function truncateExecutionLabel(value: string | null | undefined, maxLen = 34) {
  const text = value == null ? '' : String(value).trim();
  if (!text) return '';
  if (text.length <= maxLen) return text;
  return `${text.substring(0, Math.max(1, maxLen - 3))}...`;
}

// The execution list is patched IN PLACE (keyed by RequestID) rather than
// rebuilt with innerHTML on every push. Wholesale rebuilds recreate the
// spinner and progress-fill DOM nodes, restarting their CSS animations; with
// console-tail updates arriving several times a second that reads as glitchy
// flicker. Reusing each row's nodes and touching only the volatile bits keeps
// the spinner spinning and the gradient/width transition smooth.
//
// `deploymentSummary` is given when the deployment has a node of its own at
// the top of the list. `OnCompletedExpanded` runs when the operator opens the
// completed section.
export function RenderExecutionList(
  listEl: HTMLElement,
  deploymentSummary: DeploymentSummary | null,
  renderExecutions: ScriptExecutionView[],
  uniformScriptName: string | null | undefined,
  OnCompletedExpanded: () => void
) {
  const desiredKeys = new Set<string>();

  // Deployment summary is a single keyed node pinned to the top of the list.
  if (deploymentSummary) {
    desiredKeys.add('__deploy__');
    RenderDeploymentSummary(listEl, deploymentSummary);
  }

  UpdateRetryControls(renderExecutions);

  PanelExecutionsByID = new Map(
    renderExecutions.map((Request) => [String(Request.RequestID), Request])
  );
  // The execution a console is showing may have been cleared from the list
  // (a new batch, or replaced by a retry); the console says so itself.

  // Completed rows leave the list for the collapsed section at the top.
  const completedCount = CountCompletedExecutions(renderExecutions);
  const completedBody =
    completedCount > 0
      ? EnsureCompletedSection(listEl, completedCount, renderExecutions.length, OnCompletedExpanded)
      : null;
  if (completedBody) desiredKeys.add(COMPLETED_SECTION_KEY);

  for (let i = 0; i < renderExecutions.length; i++) {
    const Request = renderExecutions[i];
    if (!Request) continue; // i is within renderExecutions bounds
    const key = String(Request.RequestID);
    desiredKeys.add(key);
    RenderExecutionRow(Request, key, listEl, completedBody, uniformScriptName);
  }

  RemoveStaleExecutionRows(listEl, completedBody, desiredKeys);
}

function RenderDeploymentSummary(listEl: HTMLElement, deploymentSummary: DeploymentSummary) {
  const ExpandFailures = deploymentSummary.finished && deploymentSummary.failed.length > 0;
  const FailedItems = deploymentSummary.failed
    .map((Request) => {
      const Name =
        Request && Request.Client
          ? Request.Client.Nickname ||
            Request.Client.Hostname ||
            Request.Client.UUID ||
            'Unknown Client'
          : 'Unknown Client';
      const Reason = Request && Request.Error ? String(Request.Error) : 'Unknown deployment error';
      return `<li><span class="badge bg-ghost-light text-light">${Safe(
        Name
      )}</span><span class="exec-deploy-fail-reason">${Safe(Reason)}</span></li>`;
    })
    .join('');

  let deployEl = listEl.querySelector<HTMLElement>('[data-exec-key="__deploy__"]');
  if (!deployEl) {
    deployEl = document.createElement('div');
    deployEl.setAttribute('data-exec-key', '__deploy__');
    listEl.insertBefore(deployEl, listEl.firstChild);
  }
  deployEl.className = `exec-deploy-summary ${ExpandFailures ? 'open' : ''}`;
  deployEl.innerHTML = `
        <div class="exec-deploy-title-row">
          <strong>Deploying Scripts</strong>
          <span class="badge bg-ghost-light text-light">${deploymentSummary.successful}/${deploymentSummary.total} Updated</span>
        </div>
        <div class="progress exec-deploy-progress">
          <div
            class="progress-bar ${deploymentSummary.failed.length > 0 ? 'bg-warning' : 'bg-success'}"
            role="progressbar"
            style="width: ${deploymentSummary.percent}%"
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow="${deploymentSummary.percent}"
          ></div>
        </div>
        <div class="exec-deploy-meta">
          <span>${deploymentSummary.percent}% complete</span>
          <span>${deploymentSummary.pending} pending</span>
          <span>${deploymentSummary.failed.length} failed</span>
        </div>
        ${deploymentSummary.failed.length > 0 ? `<div class="exec-deploy-failures ${ExpandFailures ? '' : 'd-none'}"><div class="exec-deploy-failures-title">Failed Clients</div><ul>${FailedItems}</ul></div>` : ''}`;
}

// Which failures can be retried: a failed script still in the catalog, or a
// failed integrated-device event (see lib/execution-panel).
function UpdateRetryControls(renderExecutions: ScriptExecutionView[]) {
  const knownScriptIDs = new Set(
    (Array.isArray(ScriptList) ? ScriptList : []).map((Script) => String(Script.ID))
  );
  RetryableExecutionIDs = renderExecutions
    .filter((Request) => IsRetryableExecution(Request, knownScriptIDs))
    .map((Request) => String(Request.RequestID));
  const retryAllButton = document.querySelector<HTMLElement>('#EXECUTION_TOAST [data-retry-all]');
  if (retryAllButton) {
    // A single failure has its own row button; the header one is for several.
    const ShowAll = RetryableExecutionIDs.length > 1;
    retryAllButton.classList.toggle('d-none', !ShowAll);
    const Label = GetRetryAllLabel(RetryableExecutionIDs.length);
    const LabelEl = retryAllButton.querySelector<HTMLElement>('.exec-retry-all-label');
    if (LabelEl && LabelEl.textContent !== Label) LabelEl.textContent = Label;
  }
}

// One execution's row: created the first time it is seen, then patched in place.
function RenderExecutionRow(
  Request: ScriptExecutionView,
  key: string,
  listEl: HTMLElement,
  completedBody: HTMLElement | null,
  uniformScriptName: string | null | undefined
) {
  const rawScriptName =
    Request && Request.Script && Request.Script.Name ? String(Request.Script.Name).trim() : '';
  const rawClientName = Request.Client.Nickname ? Request.Client.Nickname : Request.Client.Hostname;
  const fullClientName = rawClientName || 'Unknown Client';

  let timeBadge = '';
  if (Request.Timer && typeof Request.Timer.Duration === 'number') {
    timeBadge = durationText(Request.Timer.Duration);
  }

  // Progress fill width. Completed always reads full; failed shows however far
  // it got (full if unknown) in red; pending/running follow the reported value
  // with a small floor so the row never looks empty.
  const reportedProgress = GetReportedProgress(Request);

  // Classify the execution into one visual state that drives the row's
  // background progress fill, the right-side indicator, (on failure) the
  // inline error, and where the row lives. Once the client reports the
  // process has spawned (progress reaches the Running stage), the row gets a
  // spinner; StatusText from that point is live console output, so the
  // spinner keys off progress, not text.
  const rawStatusText = Request.StatusText ? String(Request.StatusText).trim() : '';
  const state = GetExecutionVisualState(Request);
  const container = state === 'completed' && completedBody ? completedBody : listEl;
  const retryable = state === 'failed' && RetryableExecutionIDs.includes(key);
  // The indicator is rebuilt only when this changes (keeps the spinner alive).
  const indicatorKey = retryable ? 'failed-retry' : state;
  let fillPercent: number;
  if (state === 'completed') fillPercent = 100;
  else if (state === 'failed') fillPercent = reportedProgress > 0 ? reportedProgress : 100;
  else if (state === 'running') fillPercent = reportedProgress > 0 ? reportedProgress : 65;
  else fillPercent = reportedProgress > 0 ? reportedProgress : 8;

  const indicatorHtml = ExecutionIndicatorHtml(state, retryable, key, fullClientName);

  // --- upsert the row ------------------------------------------------------
  // Looked up by RequestID in a Map rather than a selector query per row,
  // which made every push quadratic in the number of rows.
  let Row = ExecutionRows.get(key);
  if (Row && !listEl.contains(Row.El)) {
    ExecutionRows.delete(key);
    Row = undefined;
  }
  if (!Row) {
    const el = document.createElement('div');
    el.className = `exec-item state-${state}`;
    el.setAttribute('data-request-id', key);
    el.dataset.state = state;
    el.dataset.indicator = indicatorKey;
    el.style.setProperty('--exec-progress-scale', String(fillPercent / 100));
    const scriptChip = rawScriptName
      ? `<span class="badge bg-ghost-light text-light exec-chip" data-script-chip title="${Safe(rawScriptName)}">${Safe(truncateExecutionLabel(rawScriptName, 28))}</span>`
      : '';
    el.innerHTML = `
				<div class="exec-fill"></div>
				<div class="exec-row">
					<div class="exec-left">
            <span class="badge bg-ghost-light text-light exec-chip" title="${Safe(fullClientName)}">${Safe(truncateExecutionLabel(rawClientName, 40))}</span>
            ${scriptChip}
            <span class="exec-inline-slot" data-inline></span>
					</div>
					<div class="exec-right">
						<button type="button" class="exec-btn-icon exec-console-btn" data-console-request="${Safe(key)}" title="View console" aria-label="View console for ${Safe(fullClientName)}"><i class="bi bi-terminal"></i></button>
						<span class="exec-time"></span>
						<div class="exec-actions">${indicatorHtml}</div>
					</div>
				</div>`;
    container.appendChild(el);
    Row = {
      El: el,
      Chip: el.querySelector<HTMLElement>('[data-script-chip]'),
      Actions: el.querySelector<HTMLElement>('.exec-actions'),
      Time: el.querySelector<HTMLElement>('.exec-time'),
      Inline: el.querySelector<HTMLElement>('[data-inline]'),
      Progress: String(fillPercent / 100),
    };
    ExecutionRows.set(key, Row);
  }

  // A row made while the panel listed one script may since have been joined by a
  // deployment or by another script's runs: each row then says which it is.
  if (Row.Chip) Row.Chip.classList.toggle('d-none', !!uniformScriptName);
  PatchExecutionRow(Row, container, state, indicatorKey, indicatorHtml, fillPercent, timeBadge);
  PatchExecutionInline(Row, state, Request, rawScriptName, rawStatusText);
}

// Right-side indicator: check / spinner / info icon / queued dot. Swapped
// only when the state changes, so the spinner element survives (and keeps
// spinning) across the rapid console-tail updates while running.
function ExecutionIndicatorHtml(
  state: ExecutionVisualState,
  retryable: boolean,
  key: string,
  fullClientName: string
): string {
  let indicatorHtml = '';
  if (state === 'completed') {
    indicatorHtml = `<span class="exec-btn-icon exec-success" role="img" aria-label="Completed"><i class="bi bi-check-circle"></i></span>`;
  } else if (state === 'failed') {
    const Retry = retryable
      ? `<button type="button" class="exec-btn-icon exec-retry" data-retry-request="${Safe(key)}" title="Retry" aria-label="Retry on ${Safe(fullClientName)}"><i class="bi bi-arrow-clockwise"></i></button>`
      : '';
    indicatorHtml = `${Retry}<span class="exec-btn-icon exec-fail" role="img" aria-label="Failed"><i class="bi bi-exclamation-triangle"></i></span>`;
  } else if (state === 'running') {
    indicatorHtml = `<span class="exec-spinner" role="img" aria-label="Running"></span>`;
  } else {
    indicatorHtml = `<span class="exec-btn-icon exec-queued" role="img" aria-label="Queued"><i class="bi bi-hourglass-split"></i></span>`;
  }
  return indicatorHtml;
}

// Volatile updates only: the .exec-fill and spinner nodes are never replaced
// unless the state changes, so their animations run uninterrupted. The
// fill is a transform (scaleX), so a progress step never relayouts.
function PatchExecutionRow(
  Row: ExecutionRow,
  container: HTMLElement,
  state: ExecutionVisualState,
  indicatorKey: string,
  indicatorHtml: string,
  fillPercent: number,
  timeBadge: string
) {
  const el = Row.El;
  // A row that just completed moves into the completed section (appended,
  // so the section lists rows in the order they finished).
  if (el.parentElement !== container) container.appendChild(el);
  const Progress = String(fillPercent / 100);
  if (Row.Progress !== Progress) {
    Row.Progress = Progress;
    el.style.setProperty('--exec-progress-scale', Progress);
  }
  if (el.dataset.state !== state) {
    el.classList.remove('state-pending', 'state-running', 'state-completed', 'state-failed');
    el.classList.add(`state-${state}`);
    el.dataset.state = state;
  }
  if (el.dataset.indicator !== indicatorKey) {
    if (Row.Actions) Row.Actions.innerHTML = indicatorHtml;
    el.dataset.indicator = indicatorKey;
  }
  const timeEl = Row.Time;
  if (timeEl) {
    if (timeEl.innerHTML !== timeBadge) timeEl.innerHTML = timeBadge;
    timeEl.style.display = timeBadge ? '' : 'none';
  }
}

// Inline status/error text (sits on the same row, never a block below).
// Returned as data so it can be applied to a persistent span via textContent.
function PatchExecutionInline(
  Row: ExecutionRow,
  state: ExecutionVisualState,
  Request: ScriptExecutionView,
  rawScriptName: string,
  rawStatusText: string
) {
  let inlineClass = '';
  let inlineText = '';
  let inlineTitle = '';
  // A reason, or what a run waits for: it goes on a line of its own, so that it does
  // not squeeze the client's and the script's name out of the row.
  let isNote = false;
  if (state === 'failed' && Request.Error && rawScriptName !== 'Deploying Scripts') {
    inlineClass = 'exec-inline exec-inline-error';
    // Whole: the stylesheet cuts it after a few lines.
    inlineText = String(Request.Error).trim();
    inlineTitle = String(Request.Error);
    isNote = true;
  } else if (state === 'running') {
    // While running, StatusText carries the live tail of the script's console
    // output. Show it monospace so it reads as terminal output; fall back to a
    // generic label until the first line arrives.
    const isConsole = !!rawStatusText && rawStatusText !== 'Running';
    inlineClass = `exec-inline exec-inline-stage${isConsole ? ' exec-inline-console' : ''}`;
    inlineText = isConsole ? truncateExecutionLabel(rawStatusText, 64) : 'Running...';
    inlineTitle = rawStatusText;
  } else if (state === 'pending') {
    inlineClass = 'exec-inline exec-inline-stage';
    inlineText = rawStatusText && rawStatusText !== 'Pending' ? rawStatusText : 'Queued';
    // What it waits for, in full: the row may cut it off.
    inlineTitle = inlineText === 'Queued' ? '' : inlineText;
    isNote = inlineText.startsWith('Queued: ');
  }

  Row.El.classList.toggle('has-note', isNote);
  const inlineEl = Row.Inline;
  if (inlineEl) {
    const nextClass = `exec-inline-slot${inlineClass ? ` ${inlineClass}` : ''}`;
    if (inlineEl.className !== nextClass) inlineEl.className = nextClass;
    if (inlineEl.textContent !== inlineText) inlineEl.textContent = inlineText;
    if (inlineEl.title !== inlineTitle) inlineEl.title = inlineTitle;
    inlineEl.style.display = inlineText ? '' : 'none';
  }
}

// Drop rows whose executions are no longer present (e.g. after ClearSettled),
// including completed rows inside the collapsed section.
function RemoveStaleExecutionRows(
  listEl: HTMLElement,
  completedBody: HTMLElement | null,
  desiredKeys: Set<string>
) {
  const children = Array.from(listEl.children);
  if (completedBody) children.push(...Array.from(completedBody.children));
  for (const child of children) {
    const childKey =
      child.getAttribute('data-request-id') || child.getAttribute('data-exec-key') || '';
    if (!desiredKeys.has(childKey)) child.remove();
  }
  for (const Key of ExecutionRows.keys()) {
    if (!desiredKeys.has(Key)) ExecutionRows.delete(Key);
  }
}
