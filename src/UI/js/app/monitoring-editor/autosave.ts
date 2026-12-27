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
import type { MonitoringEditorStateShape } from '../state';
import { BuildMonitorSave, SnapshotMonitorDraft } from '../lib/monitor-save';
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

// Save what the operator changed on an existing monitor. Answers an error to
// show, or null.
async function SaveMonitoringChanges(State: MonitoringEditorStateShape): Promise<string | null> {
  // Copied before anything is awaited: it is this draft that was found valid, and
  // what is typed from here on differs from it, so the next save picks that up.
  const Checks = State.Checks.slice();
  const Saved = SnapshotMonitorDraft(State);
  const Live = await window.API.GetMonitoringTarget(String(State.TargetID));
  if (!Live) return 'Monitor not found';
  const { Payload, Added, LostCheck } = BuildMonitorSave(State.Baseline!, Saved, Live.Checks || []);
  if (Object.keys(Payload).length) {
    const [Err, Updated] = await window.API.UpdateMonitoringTarget(State.TargetID!, Payload);
    if (Err) return Err;
    // The server answers with the checks in the order they were sent, which
    // gives each new check its CheckID.
    Added.forEach((Check, i) => {
      const CheckID = Updated?.Checks?.[i]?.CheckID;
      if (!Check || CheckID == null) return;
      Checks[Saved.Checks.indexOf(Check)]!.CheckID = CheckID;
      Check.CheckID = CheckID;
    });
  }
  State.Baseline = Saved;
  return LostCheck
    ? 'This check has been deleted or moved to another monitor, so your changes to it were not saved.'
    : null;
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
  // The state this save is of: while it is in flight a check can be removed, or
  // another monitor opened, and its result must not land on those.
  const State = MonitoringEditorState;
  State.saving = true;
  SetMonitoringSaveHint('', null);
  try {
    if (State.TargetID == null) {
      const Sent = State.Checks.slice();
      const Saved = SnapshotMonitorDraft(State);
      const [Err, Created] = await window.API.CreateMonitoringTarget(payload);
      if (Err || !Created) return SetMonitoringSaveHint(Err || 'Failed to save', 'text-danger');
      State.TargetID = Created.TargetID;
      (Created.Checks || []).forEach((Check, i) => {
        if (Sent[i]) Sent[i].CheckID = Saved.Checks[i]!.CheckID = Check.CheckID;
      });
      State.Baseline = Saved;
      if (MonitoringEditorState === State) {
        setMonitoringEditorTargetID(Created.TargetID);
        $('#MONITORING_TARGET_MODAL_TITLE').text('Edit Monitor');
        $('#MONITORING_TARGET_DANGER_ZONE').removeClass('d-none');
        SyncAddCheckButtonState();
      }
    } else {
      const Err = await SaveMonitoringChanges(State);
      if (Err) return SetMonitoringSaveHint(Err, 'text-danger');
    }
    SetMonitoringSaveHint('', null);
  } catch (e) {
    SetMonitoringSaveHint(ErrorMessage(e, 'Failed to save'), 'text-danger');
  } finally {
    State.saving = false;
    if (State.pendingSave) {
      State.pendingSave = false;
      if (MonitoringEditorState === State) ScheduleMonitoringAutoSave();
    }
    if (MonitoringEditorState === State && State.View === 'list') RenderMonitoringCheckList();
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
