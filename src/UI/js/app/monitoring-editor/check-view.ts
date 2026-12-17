// The editor's per-check view: opening a check into it, pulling its fields back
// into the working state, and its two live panels: the status card (re-run on
// a debounce after each edit) and the collapsible last response. Split out of
// ./index, which re-exports it.
//
// The status card and the commit path stay together here: the commit path
// schedules a status re-run, and the status card flushes a pending save
// (./autosave) before re-probing, so the imports only run one way.
import type { MonitoringCheckDebug } from '@showtrak/protocol';
import { MonitoringEditorState, MonitoringMethodsCache } from '../state';
import { HandleNonFatalError, Safe } from '../utils';
import {
  ApplyMonitoringMethodCapabilities,
  ApplyMonitoringSettingOptions,
  CollectMonitoringCheckDynamicSettings,
  RenderMonitoringCheckDynamicSettings,
  RenderMonitoringCheckInfo,
  RenderMonitoringMethodOptions,
} from './method-fields';
import {
  DescribeMissedChecks,
  GetGlobalFailureThreshold,
  ParseFailureThreshold,
  RenderFailureThresholdSelect,
} from './failure-threshold';
import {
  FlushMonitoringCheckSave,
  PerformMonitoringAutoSave,
  ScheduleMonitoringAutoSave,
} from './autosave';

export function CloseMonitoringCheckCollapses() {
  const IDs = ['MONITORING_CHECK_ADVANCED', 'MONITORING_CHECK_DEBUG_COLLAPSE'];
  IDs.forEach((ID) => {
    const El = document.getElementById(ID);
    if (!El) return;
    if (typeof bootstrap !== 'undefined' && bootstrap.Collapse) {
      bootstrap.Collapse.getOrCreateInstance(El, { toggle: false }).hide();
      return;
    }
    El.classList.remove('show');
  });
}

export function OpenMonitoringCheckView(index: number) {
  if (!MonitoringEditorState) return;
  const check = MonitoringEditorState.Checks[index];
  if (!check) return;
  MonitoringEditorState.EditingIndex = index;
  MonitoringEditorState.View = 'check';

  $('#MONITORING_CHECK_VIEW_TITLE').text(check.CheckID != null ? 'Edit Check' : 'New Check');
  $('#MONITORING_CHECK_NAME').val(check.Name || '');
  $('#MONITORING_CHECK_ADDRESS').val(check.Address || '');

  const $method = $('#MONITORING_CHECK_METHOD');
  $method.empty();
  RenderMonitoringMethodOptions($method);
  $method.val(check.Method || (MonitoringMethodsCache[0] && MonitoringMethodsCache[0].ID) || '');

  $('#MONITORING_CHECK_DEGRADED_THRESHOLD').val(
    Number.isFinite(Number(check.DegradedThresholdMs)) ? Number(check.DegradedThresholdMs) : 0
  );
  RenderFailureThresholdSelect(
    '#MONITORING_CHECK_FAILURE_THRESHOLD',
    'Same as target',
    MonitoringEditorState.FailureThreshold ?? GetGlobalFailureThreshold(),
    check.FailureThreshold ?? null
  );

  RenderMonitoringCheckInfo($method.val());
  ApplyMonitoringMethodCapabilities($method.val());
  RenderMonitoringCheckDynamicSettings($method.val(), check.Settings || {});

  $('#MONITORING_TARGET_LIST_VIEW').addClass('d-none');
  $('#MONITORING_TARGET_CHECK_VIEW').removeClass('d-none');
  CloseMonitoringCheckCollapses();

  // Reset then (re)load the live "last response" debug panel for this check.
  $('#MONITORING_CHECK_DEBUG_META').text('');
  $('#MONITORING_CHECK_DEBUG_BODY').html(
    '<div class="text-muted small fst-italic">Loading latest response...</div>'
  );
  LoadMonitoringCheckDebug();
  // Populate the live status card with the current known status (no re-probe).
  $('#MONITORING_CHECK_STATUS').addClass('d-none').empty();
  RefreshMonitoringCheckStatus({ run: false });
}

// Render the memory-only per-check debug payload returned by the server. The
// Html comes from the method module (which escapes any untrusted values), so it
// is safe to inject directly.
export function RenderMonitoringCheckDebug(payload: MonitoringCheckDebug | null) {
  const $body = $('#MONITORING_CHECK_DEBUG_BODY');
  const $meta = $('#MONITORING_CHECK_DEBUG_META');
  if (!$body.length) return;

  if (!payload || (payload.LastChecked == null && !payload.Html)) {
    $meta.text('');
    $body.html(
      '<div class="text-muted small fst-italic">Waiting for the first check to run...</div>'
    );
    return;
  }

  let statusText = 'Online';
  if (payload.LastChecked == null) statusText = 'Checking';
  else if (!payload.Online) statusText = 'Offline';
  else if (payload.Degraded) statusText = 'Degraded';
  const missed = DescribeMissedChecks(
    payload.ConsecutiveFailures,
    payload.EffectiveFailureThreshold,
    payload.Online
  );
  if (missed) statusText += ` · ${missed}`;

  let when = '';
  if (payload.LastChecked) {
    try {
      when = new Date(Number(payload.LastChecked)).toLocaleTimeString();
    } catch {
      when = '';
    }
  }
  $meta.text(when ? `${statusText} · ${when}` : statusText);

  // Offer what the device reported (a UniFi site's devices) as checkboxes.
  ApplyMonitoringSettingOptions(payload.SettingOptions);

  if (payload.Html) {
    $body.html(payload.Html);
  } else {
    $body.html('<div class="text-muted small fst-italic">No response details available yet.</div>');
  }
}

// Fetch the latest debug snapshot for the check currently open in the editor.
export async function LoadMonitoringCheckDebug() {
  const $body = $('#MONITORING_CHECK_DEBUG_BODY');
  if (!$body.length) return;
  if (!MonitoringEditorState || MonitoringEditorState.View !== 'check') return;
  const index = MonitoringEditorState.EditingIndex;
  const check = index == null ? null : MonitoringEditorState.Checks[index];
  if (!check) return;

  if (check.CheckID == null) {
    $('#MONITORING_CHECK_DEBUG_META').text('');
    $body.html(
      '<div class="text-muted small fst-italic">Save this check to see its latest response.</div>'
    );
    return;
  }

  const requestedCheckID = check.CheckID;
  let payload = null;
  try {
    payload = await window.API.GetMonitoringCheckDebug(requestedCheckID);
  } catch (err) {
    HandleNonFatalError('MonitoringEditor:LoadMonitoringCheckDebug', err);
    return;
  }

  // The user may have navigated away or switched checks while we awaited.
  if (!MonitoringEditorState || MonitoringEditorState.View !== 'check') return;
  const curIndex = MonitoringEditorState.EditingIndex;
  const curCheck = curIndex == null ? null : MonitoringEditorState.Checks[curIndex];
  if (!curCheck || Number(curCheck.CheckID) !== Number(requestedCheckID)) return;

  RenderMonitoringCheckDebug(payload);
}

// Called from the live MonitoringTargetUpdated feed so the open check editor's
// debug panel refreshes as new probe results arrive.
export function RefreshMonitoringCheckDebugIfOpen(TargetID: number) {
  if (!MonitoringEditorState || MonitoringEditorState.View !== 'check') return;
  if (MonitoringEditorState.TargetID == null) return;
  if (Number(MonitoringEditorState.TargetID) !== Number(TargetID)) return;
  LoadMonitoringCheckDebug();
  // Reflect the fresh live status in the status card too (without re-probing).
  RefreshMonitoringCheckStatus({ run: false });
}

// --- Live status card (below the info panel) --------------------------------
// A compact card that shows the open check's current status. It re-runs the check
// on a 500ms debounce after each edit (see CommitMonitoringCheckView) IF the
// settings are valid; when they're invalid it lists which fields need fixing
// instead of running.

let MonitoringStatusRunTimer: ReturnType<typeof setTimeout> | null = null;

// Status kinds map to the client-status background tints (see monitoring.css).
const MON_STATUS_KINDS = ['online', 'degraded', 'offline', 'idle'] as const;

// Schedule a debounced (500ms) live re-run of the open check's status card.
export function ScheduleMonitoringCheckStatusRun() {
  if (MonitoringStatusRunTimer) clearTimeout(MonitoringStatusRunTimer);
  MonitoringStatusRunTimer = setTimeout(() => {
    MonitoringStatusRunTimer = null;
    RefreshMonitoringCheckStatus({ run: true });
  }, 500);
}

/** Drop a pending status re-run, so nothing re-probes a view that is closing. */
export function CancelMonitoringCheckStatusRun() {
  if (MonitoringStatusRunTimer) clearTimeout(MonitoringStatusRunTimer);
  MonitoringStatusRunTimer = null;
}

// Paint the status card: the card's background carries the status colour
// (online / degraded / offline / idle) and the text is centred.
function SetMonitoringCheckStatusCard(TitleText: string, Kind: string, DetailHtml: string) {
  const $host = $('#MONITORING_CHECK_STATUS');
  if (!$host.length) return;
  for (const K of MON_STATUS_KINDS) $host.removeClass(`monitoring-check-status--${K}`);
  $host
    .removeClass('d-none')
    .addClass(`monitoring-check-status--${Kind}`)
    .html(
      `<div class="text-light fw-semibold">${Safe(TitleText)}</div>` +
        (DetailHtml ? `<div class="text-light small mt-1">${DetailHtml}</div>` : '')
    );
}

// Collect human-readable reasons the open check's settings are invalid (so it
// cannot be run). Empty array => settings are valid. Mirrors the server-side
// requirements: an address (for methods that use one) and every visible required
// setting must be filled.
function CollectMonitoringCheckValidationErrors(): string[] {
  const errors: string[] = [];
  const methodID = String($('#MONITORING_CHECK_METHOD').val() || '');
  const method = MonitoringMethodsCache.find((m) => m.ID === methodID);
  if (!method) {
    errors.push('Select a monitoring method.');
    return errors;
  }
  const usesAddress = method.UsesAddress !== false;
  if (usesAddress && String($('#MONITORING_CHECK_ADDRESS').val() || '').trim() === '') {
    errors.push('Address is required.');
  }
  const labelByKey = new Map<string, string>();
  for (const f of method.Settings || []) labelByKey.set(f.Key, f.Label || f.Key);
  $('#MONITORING_CHECK_DYNAMIC_SETTINGS, #MONITORING_CHECK_ADVANCED_SETTINGS')
    .find('[data-required]')
    .each(function () {
      const $el = $(this);
      // A conditionally-hidden field is not in play, so it can't be "missing".
      if ($el.closest('.monitoring-field-wrap').hasClass('d-none')) return;
      if (String($el.val() ?? '').trim() !== '') return;
      const key = $el.attr('data-key') || '';
      errors.push(`${labelByKey.get(key) || key} is required.`);
    });
  return errors;
}

function RenderMonitoringCheckStatusFromPayload(payload: MonitoringCheckDebug | null) {
  if (!payload || (payload.LastChecked == null && !payload.Html)) {
    SetMonitoringCheckStatusCard('Checking', 'idle', 'Waiting for the first check to run...');
    return;
  }
  let title = 'Online';
  let kind = 'online';
  if (payload.LastChecked == null) {
    // Probes have run but none has produced a verdict yet: still inside the
    // failure threshold on first contact.
    title = 'Checking';
    kind = 'idle';
  } else if (!payload.Online) {
    title = 'Offline';
    kind = 'offline';
  } else if (payload.Degraded) {
    title = 'Degraded';
    kind = 'degraded';
  }
  const parts: string[] = [];
  const missed = DescribeMissedChecks(
    payload.ConsecutiveFailures,
    payload.EffectiveFailureThreshold,
    payload.Online
  );
  if (missed) {
    parts.push(
      `<div>${Safe(missed)} checks; not marked offline until ${Safe(String(payload.EffectiveFailureThreshold))} in a row fail.</div>`
    );
  }
  if (payload.LastError) {
    parts.push(`<div class="text-break">${Safe(payload.LastError)}</div>`);
  } else if (payload.Online && !payload.Degraded) {
    parts.push('<div>All checks healthy.</div>');
  }
  const latency = Number(payload.LastLatencyMs);
  if (payload.LastLatencyMs != null && Number.isFinite(latency)) {
    parts.push(`<div>Latency ${Math.round(latency)} ms</div>`);
  }
  SetMonitoringCheckStatusCard(title, kind, parts.join(''));
}

// Render the status card for the open check. With { run: true } the check is
// (re-)probed after flushing a save; otherwise the latest known response is shown.
// Invalid settings short-circuit to an "Invalid Settings" card listing the fixes.
export async function RefreshMonitoringCheckStatus(opts: { run?: boolean } = {}) {
  const $host = $('#MONITORING_CHECK_STATUS');
  if (!$host.length) return;
  if (!MonitoringEditorState || MonitoringEditorState.View !== 'check') return;
  const index = MonitoringEditorState.EditingIndex;
  const check = index == null ? null : MonitoringEditorState.Checks[index];
  if (!check) {
    $host.addClass('d-none').empty();
    return;
  }

  const errors = CollectMonitoringCheckValidationErrors();
  if (errors.length) {
    const list = errors.map((e) => `<li>${Safe(e)}</li>`).join('');
    SetMonitoringCheckStatusCard(
      'Invalid Settings',
      'offline',
      `<ul class="list-unstyled mb-0 d-grid gap-1">${list}</ul>`
    );
    return;
  }

  if (opts.run) {
    SetMonitoringCheckStatusCard('Checking...', 'idle', '');
    await FlushMonitoringCheckSave();
    if (!MonitoringEditorState || MonitoringEditorState.View !== 'check') return;
  }

  const curIndex = MonitoringEditorState.EditingIndex;
  const cur = curIndex == null ? null : MonitoringEditorState.Checks[curIndex];
  if (!cur) return;
  if (cur.CheckID == null) {
    SetMonitoringCheckStatusCard(
      'Not saved',
      'idle',
      'Give the target a name to save and run this check.'
    );
    return;
  }

  const requestedCheckID = cur.CheckID;
  let payload: MonitoringCheckDebug | null = null;
  try {
    payload = opts.run
      ? await window.API.RunMonitoringCheckNow(requestedCheckID)
      : await window.API.GetMonitoringCheckDebug(requestedCheckID);
  } catch (err) {
    HandleNonFatalError('MonitoringEditor:RefreshMonitoringCheckStatus', err);
    SetMonitoringCheckStatusCard('Error', 'offline', '');
    return;
  }

  // The user may have navigated away or switched checks while we awaited.
  if (!MonitoringEditorState || MonitoringEditorState.View !== 'check') return;
  const stillIndex = MonitoringEditorState.EditingIndex;
  const still = stillIndex == null ? null : MonitoringEditorState.Checks[stillIndex];
  if (!still || Number(still.CheckID) !== Number(requestedCheckID)) return;

  RenderMonitoringCheckStatusFromPayload(payload);
  // Keep the collapsible "Last Response" panel in sync on a fresh probe.
  if (opts.run) RenderMonitoringCheckDebug(payload);
}

// Manually run the check currently open in the editor and refresh its debug
// panel with the fresh response. Flushes any pending auto-save first so the
// server probes the check's current configuration.
export async function RunMonitoringCheckNow() {
  if (!MonitoringEditorState || MonitoringEditorState.View !== 'check') return;
  const index = MonitoringEditorState.EditingIndex;
  const check = index == null ? null : MonitoringEditorState.Checks[index];
  if (!check) return;

  // Commit + flush the debounced save so the persisted check reflects the UI.
  CommitMonitoringCheckView();
  if (MonitoringEditorState.saveTimer) {
    clearTimeout(MonitoringEditorState.saveTimer);
    MonitoringEditorState.saveTimer = null;
  }
  await PerformMonitoringAutoSave();

  const curIndex = MonitoringEditorState.EditingIndex;
  const curCheck = curIndex == null ? null : MonitoringEditorState.Checks[curIndex];
  if (!curCheck || curCheck.CheckID == null) {
    $('#MONITORING_CHECK_DEBUG_META').text('');
    $('#MONITORING_CHECK_DEBUG_BODY').html(
      '<div class="text-muted small fst-italic">Give this check a valid address to run it.</div>'
    );
    return;
  }

  const requestedCheckID = curCheck.CheckID;
  const $btn = $('#MONITORING_CHECK_RUN_NOW');
  const $icon = $btn.find('.bi');
  $btn.prop('disabled', true);
  $icon.addClass('monitoring-spin');
  $('#MONITORING_CHECK_DEBUG_BODY').html(
    '<div class="text-muted small fst-italic">Running check...</div>'
  );

  let payload = null;
  try {
    payload = await window.API.RunMonitoringCheckNow(requestedCheckID);
  } catch (err) {
    HandleNonFatalError('MonitoringEditor:RunMonitoringCheckNow', err);
  } finally {
    $btn.prop('disabled', false);
    $icon.removeClass('monitoring-spin');
  }

  // Only paint if the user is still on the same check.
  if (!MonitoringEditorState || MonitoringEditorState.View !== 'check') return;
  const stillIndex = MonitoringEditorState.EditingIndex;
  const stillCheck = stillIndex == null ? null : MonitoringEditorState.Checks[stillIndex];
  if (!stillCheck || Number(stillCheck.CheckID) !== Number(requestedCheckID)) return;
  RenderMonitoringCheckDebug(payload);
  RenderMonitoringCheckStatusFromPayload(payload);
}

// Pull the check-edit view fields back into the working state + schedule a save.
export function CommitMonitoringCheckView() {
  if (!MonitoringEditorState) return;
  const index = MonitoringEditorState.EditingIndex;
  if (index == null) return;
  const check = MonitoringEditorState.Checks[index];
  if (!check) return;
  check.Name = String($('#MONITORING_CHECK_NAME').val() || '').trim();
  check.Address = String($('#MONITORING_CHECK_ADDRESS').val() || '').trim();
  check.Method = String($('#MONITORING_CHECK_METHOD').val() || '');
  check.DegradedThresholdMs = Math.max(
    0,
    parseInt(String($('#MONITORING_CHECK_DEGRADED_THRESHOLD').val() || ''), 10) || 0
  );
  check.FailureThreshold = ParseFailureThreshold($('#MONITORING_CHECK_FAILURE_THRESHOLD').val());
  check.Settings = CollectMonitoringCheckDynamicSettings();
  ScheduleMonitoringAutoSave();
  // Every edit also debounce-refreshes the live status card (re-runs the check
  // when valid, or shows which settings are invalid).
  ScheduleMonitoringCheckStatusRun();
}
