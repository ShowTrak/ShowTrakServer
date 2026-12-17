// The editor's working state on its way to the server: the payload and the
// gate it must pass to be saved, the debounced autosave, and the save hint.
// Split out of ./index, which re-exports it. It sits below the per-check view
// (./check-view), which flushes a save through it before re-probing, and
// imports nothing from it.
import {
  MonitoringEditorState,
  MonitoringMethodsCache,
  setMonitoringEditorTargetID,
} from '../state';
import { ErrorMessage } from '../utils';
import { Notify } from '../selection-init';
import { RenderMonitoringCheckList } from './check-list';

export function SetMonitoringSaveHint(text: string, cls: string | null) {
  const $h = $('#MONITORING_TARGET_SAVE_HINT');
  const value = String(text || '').trim();
  $h.text('');
  $h.removeClass('text-muted text-danger text-success');
  $h.addClass('d-none');

  // Monitoring editor feedback should use the global notification system, not
  // inline hints in the modal footer.
  const HintState = SetMonitoringSaveHint as unknown as { LastNotified?: string };
  if (!value) {
    HintState.LastNotified = '';
    return;
  }

  const type = cls === 'text-danger' ? 'error' : cls === 'text-success' ? 'success' : 'info';
  const signature = `${type}:${value}`;
  if (HintState.LastNotified === signature) return;
  HintState.LastNotified = signature;
  Notify(value, type);
}

export function BuildMonitoringPayload() {
  const s = MonitoringEditorState!;
  const payload: {
    Nickname: string;
    Interval: number;
    GroupID: number | null;
    FailureThreshold: number | null;
    Slug?: string;
    Checks: Array<{
      Name: string;
      Address: string;
      Method: string;
      Settings: Record<string, unknown>;
      DegradedThresholdMs: number;
      FailureThreshold: number | null;
      CheckID?: number | null;
    }>;
  } = {
    Nickname: (s.Nickname || '').trim(),
    Interval: s.Interval,
    GroupID: s.GroupID == null ? null : s.GroupID,
    FailureThreshold: s.FailureThreshold ?? null,
    Checks: s.Checks.map((c) => {
      const out: {
        Name: string;
        Address: string;
        Method: string;
        Settings: Record<string, unknown>;
        DegradedThresholdMs: number;
        FailureThreshold: number | null;
        CheckID?: number | null;
      } = {
        Name: c.Name || '',
        Address: (c.Address || '').trim(),
        Method: c.Method,
        Settings: c.Settings || {},
        DegradedThresholdMs: Math.max(0, Number(c.DegradedThresholdMs) || 0),
        FailureThreshold: c.FailureThreshold ?? null,
      };
      if (c.CheckID != null) out.CheckID = c.CheckID;
      return out;
    }),
  };
  // Only send Slug when it was actually changed from the loaded value (a slug
  // never auto-changes) and is non-empty.
  const NextSlug = (s.Slug || '').trim();
  if (NextSlug && NextSlug !== (s.OriginalSlug || '')) {
    payload.Slug = NextSlug;
  }
  return payload;
}

export function MonitoringPayloadIsValid(payload: ReturnType<typeof BuildMonitoringPayload>) {
  if (!payload.Nickname) return false;
  // A target may legitimately have zero checks (it renders as degraded). Any
  // checks that do exist must be fully configured before we save. Methods that
  // don't use the Address field (e.g. network-wide NDI discovery) are exempt from
  // the address requirement.
  for (const c of payload.Checks) {
    if (!c.Method) return false;
    const method = MonitoringMethodsCache.find((m) => m.ID === c.Method);
    const usesAddress = !method || method.UsesAddress !== false;
    if (usesAddress && !c.Address) return false;
  }
  return true;
}

export function SyncAddCheckButtonState() {
  const enabled = !!(MonitoringEditorState && MonitoringEditorState.TargetID != null);
  $('#MONITORING_TARGET_ADD_CHECK').prop('disabled', !enabled);
}

export function ScheduleMonitoringAutoSave() {
  if (!MonitoringEditorState) return;
  if (MonitoringEditorState.saveTimer) clearTimeout(MonitoringEditorState.saveTimer);
  MonitoringEditorState.saveTimer = setTimeout(() => {
    PerformMonitoringAutoSave();
  }, 500);
}

export async function PerformMonitoringAutoSave() {
  if (!MonitoringEditorState) return;
  const payload = BuildMonitoringPayload();
  if (!MonitoringPayloadIsValid(payload)) {
    SetMonitoringSaveHint('Enter a name and give every check an address to save.', 'text-muted');
    return;
  }
  if (MonitoringEditorState.saving) {
    MonitoringEditorState.pendingSave = true;
    return;
  }
  MonitoringEditorState.saving = true;
  SetMonitoringSaveHint('', null);
  try {
    if (MonitoringEditorState.TargetID == null) {
      const [Err, Created] = await window.API.CreateMonitoringTarget(payload);
      if (Err || !Created) return SetMonitoringSaveHint(Err || 'Failed to save', 'text-danger');
      MonitoringEditorState.TargetID = Created.TargetID;
      setMonitoringEditorTargetID(Created.TargetID);
      if (Array.isArray(Created.Checks)) {
        Created.Checks.forEach((cr, i) => {
          if (MonitoringEditorState!.Checks[i])
            MonitoringEditorState!.Checks[i].CheckID = cr.CheckID;
        });
      }
      $('#MONITORING_TARGET_MODAL_TITLE').text('Edit Monitor');
      $('#MONITORING_TARGET_DANGER_ZONE').removeClass('d-none');
      SyncAddCheckButtonState();
    } else {
      const [Err, Updated] = await window.API.UpdateMonitoringTarget(
        MonitoringEditorState.TargetID,
        payload
      );
      if (Err) return SetMonitoringSaveHint(Err, 'text-danger');
      // Reconciliation returns checks in the same order we sent them, so we can
      // map freshly-inserted CheckIDs back onto the working state by index.
      if (Updated && Array.isArray(Updated.Checks)) {
        Updated.Checks.forEach((cr, i) => {
          if (MonitoringEditorState!.Checks[i])
            MonitoringEditorState!.Checks[i].CheckID = cr.CheckID;
        });
      }
    }
    SetMonitoringSaveHint('', null);
  } catch (e) {
    SetMonitoringSaveHint(ErrorMessage(e, 'Failed to save'), 'text-danger');
  } finally {
    MonitoringEditorState.saving = false;
    if (MonitoringEditorState.pendingSave) {
      MonitoringEditorState.pendingSave = false;
      ScheduleMonitoringAutoSave();
    }
    if (MonitoringEditorState.View === 'list') RenderMonitoringCheckList();
  }
}

// Persist the working state and wait for the save (and any chained pending save)
// to fully settle, so a subsequent run probes the just-saved configuration.
export async function FlushMonitoringCheckSave() {
  if (!MonitoringEditorState) return;
  if (MonitoringEditorState.saveTimer) {
    clearTimeout(MonitoringEditorState.saveTimer);
    MonitoringEditorState.saveTimer = null;
  }
  let guard = 0;
  while (MonitoringEditorState.saving && guard++ < 100) {
    await new Promise((r) => setTimeout(r, 50));
  }
  await PerformMonitoringAutoSave();
  guard = 0;
  while ((MonitoringEditorState.saving || MonitoringEditorState.pendingSave) && guard++ < 100) {
    await new Promise((r) => setTimeout(r, 50));
  }
}
