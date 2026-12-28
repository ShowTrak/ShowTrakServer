// The monitor / client / dummy / FreeKiosk history modal: opening it for an
// entity and drawing it. Split out of ./monitoring, which keeps the tiles and
// re-exports everything here for existing importers. Which entity it is
// showing and loading its samples live in ./monitoring-history-load, the status
// timelines, their tooltips and the current-status card in
// ./monitoring-history-timeline, and the timelines pane's markup in
// ./monitoring-history-parts; this module re-exports what it always exported.
import {
  DummyClients,
  FreeKioskMetricCatalogCache,
  MonitorHistoryModalContext,
  MonitoringTargets,
  setMonitorHistoryModalContext,
  setMonitorHistorySeries,
  setMonitorHistoryTooltipHover,
} from './state';
import { DisposeMonitoringNotePopovers } from './monitoring-editor/method-fields';
import { HandleNonFatalError } from './utils';
import { StartMonitorLiveLevels, StopMonitorLiveLevels } from './live-levels';
import { openModal } from './lib/modal';
import { PatchAroundTypedField } from './lib/keep-typed-field';
import {
  RefreshClientInfoTabs,
  ResetClientInfoTab,
  SelectClientInfoTab,
  SetClientInfoAlarmTabs,
  SetClientInfoKind,
} from './client-info-nav';
import type { ClientInfoTabKey } from './lib/client-info-tabs';
import { DummyAlarmTabs, FreeKioskAlarmTabs, MonitorAlarmTabs } from './lib/client-info-alarms';
import { MountMonitorInfoEditor } from './monitor-info-edit';
import { MountDummyInfoEditor } from './dummy-info-edit';
import { MountFreeKioskInfoEditor } from './freekiosk-info-edit';
import { HoldFreeKioskModalRender } from './freekiosk-monitoring';
import { RenderFreeKioskModal, ResetFreeKioskModalState } from './freekiosk-modal';
import { ResetActionParamDrafts } from './monitoring-actions';
import { CloseAllModals } from './modals';
import { Notify } from './selection-init';
import {
  HistoryContextKey,
  LoadHistorySamplesForContext,
  NoteRenderedHistoryStates,
  ResolveMonitorHistoryContextEntity,
} from './monitoring-history-load';
import {
  HideStatusTimelineTooltip,
  RestoreStatusTimelineTooltipAfterRender,
  StartNotingCardStates,
  StopNotingCardStates,
} from './monitoring-history-timeline';
import { BuildMonitoringHistoryParts, type TimelineParts } from './monitoring-history-parts';

// Re-exported so every existing importer of ./monitoring-history-modal (and of
// ./monitoring, which re-exports this module) keeps working.
export {
  HideStatusTimelineTooltip,
  HistoryContextKey,
  LoadHistorySamplesForContext,
  ResolveMonitorHistoryContextEntity,
  RestoreStatusTimelineTooltipAfterRender,
};
export {
  HISTORY_FETCH_WINDOW_MS,
  HISTORY_RELOAD_INTERVAL_MS,
  HistoryReloadDue,
  IsMonitorHistoryContextFor,
} from './monitoring-history-load';
export type { HistoryLoadStamp } from './monitoring-history-load';
export {
  BuildLiveStatusText,
  FormatBlockTime,
  LiveCheckState,
  MonitorStateLabel,
  RenderMonitorHistorySection,
  RenderMonitorStatusCard,
  RenderStatusTimeline,
  ShowMetricChartTooltip,
  ShowStatusTimelineTooltip,
  SyncHistoryTooltipToPointer,
} from './monitoring-history-timeline';

// Open the view modal for a FreeKiosk terminal, optionally on a given tab (the
// tile cog opens Settings).
export async function OpenFreeKioskTerminalHistory(
  UUID: string,
  Options: { Tab?: ClientInfoTabKey } = {}
) {
  await CloseAllModals();
  ResetFreeKioskModalState();
  ResetClientInfoTab();
  setMonitorHistoryModalContext({ type: 'freekiosk', id: String(UUID) });
  await Promise.all([
    LoadHistorySamplesForContext({ Force: true }),
    MountFreeKioskInfoEditor(String(UUID)).catch((err) =>
      HandleNonFatalError('Monitoring:OpenFreeKioskTerminalHistory:MountSettings', err)
    ),
  ]);
  // The camera list is fetched by the render, in the background: it asks the
  // device, so awaiting it here held the modal shut for the whole connection
  // timeout whenever the terminal was offline.
  RenderMonitoringHistoryModal();
  const Modal = document.getElementById('SHOWTRAK_CLIENT_INFO');
  if (Modal) {
    $(Modal).off('hidden.bs.modal.freekiosk');
    $(Modal).on('hidden.bs.modal.freekiosk', () => {
      // Drop the capture data URL rather than holding megabytes for the session.
      ResetFreeKioskModalState();
      setMonitorHistoryModalContext(null);
    });
  }
  openModal('SHOWTRAK_CLIENT_INFO');
  if (Options.Tab) SelectClientInfoTab(Options.Tab);
}

export function RenderMonitoringHistoryModal() {
  const Entity = ResolveMonitorHistoryContextEntity();
  if (!Entity) return;
  // Never rebuild under a threshold being typed on a FreeKiosk tab; it redraws
  // once the field loses focus.
  if (Entity.type === 'freekiosk' && HoldFreeKioskModalRender()) return;

  const Title = document.getElementById('CLIENT_INFO_TITLE');
  if (Title && Title.textContent !== Entity.title) Title.textContent = Entity.title;
  // The client detail fields (nickname, vitals, USB, network, apps) only make
  // sense for real clients; monitoring targets and dummy clients show just the
  // status timeline. RenderClientInfoDetails owns the per-section gating for
  // integrated clients within the details block, and picks between the client
  // and integrated tab sets, so a client's kind is left to it here.
  $('#CLIENT_INFO_DETAILS_SECTION').toggleClass('d-none', Entity.type !== 'client');
  // Monitors, dummies and terminals each have a Settings pane under one tab key.
  $('#MONITOR_INFO_SETTINGS_SECTION').toggleClass('d-none', Entity.type !== 'target');
  $('#MONITOR_INFO_CHECKS_SECTION').toggleClass('d-none', Entity.type !== 'target');
  $('#DUMMY_INFO_SETTINGS_SECTION').toggleClass('d-none', Entity.type !== 'dummy');
  $('#FREEKIOSK_INFO_SETTINGS_SECTION').toggleClass('d-none', Entity.type !== 'freekiosk');
  if (Entity.type === 'freekiosk') SetClientInfoKind('freekiosk');
  else if (Entity.type === 'target') SetClientInfoKind('target');
  else if (Entity.type === 'dummy') SetClientInfoKind('dummy');
  // A client's alarms are marked by RenderClientInfoDetails.
  if (Entity.type === 'freekiosk') {
    SetClientInfoAlarmTabs(
      FreeKioskAlarmTabs(Entity.terminal.Alarms, FreeKioskMetricCatalogCache?.Metrics)
    );
  } else if (Entity.type === 'target') {
    SetClientInfoAlarmTabs(MonitorAlarmTabs(Entity.target.Checks));
  } else if (Entity.type === 'dummy') SetClientInfoAlarmTabs(DummyAlarmTabs(Entity.dummy));

  const $timelines = $('#MONITOR_HISTORY_TIMELINES');
  if (!$timelines.length) return;
  const Timelines = $timelines[0] as HTMLElement;
  // FreeKiosk terminals and monitoring targets spread themselves across several
  // tabs, so they wrap each part in its own pane; everything else is the Status
  // tab as a whole.
  const PaneTab = Entity.type === 'freekiosk' || Entity.type === 'target' ? null : 'status';
  if (Timelines.getAttribute('data-client-info-tab') !== PaneTab) {
    if (PaneTab) Timelines.setAttribute('data-client-info-tab', PaneTab);
    else Timelines.removeAttribute('data-client-info-tab');
  }

  const Key = HistoryContextKey(MonitorHistoryModalContext);
  StartNotingCardStates();
  let Drawn: TimelineParts | null = null;
  try {
    Drawn = Entity.type === 'freekiosk' ? null : BuildMonitoringHistoryParts(Entity);
  } finally {
    NoteRenderedHistoryStates(Key, StopNotingCardStates(), RenderMonitoringHistoryModal);
  }

  // A live push lands every second or so. When the pane already holds this
  // entity's sections, only those whose markup changed are swapped, so the pane
  // never collapses and the scroll position needs no saving: reading it right
  // after the dashboard tiles were patched forced a layout of the whole page.
  if (!Drawn || !PatchTimelineParts(Timelines, String(Key), Drawn.Parts)) {
    // Emptying the pane collapses it, which clamps the scroll position to the
    // top, so the operator's place is held across a full redraw.
    const $content = $('#CLIENT_INFO_CONTENT');
    const ScrollTop = $content.scrollTop() || 0;
    // Bootstrap 5.0 keeps every popover it made (and a modal hide handler for
    // each) until disposed, so the FreeKiosk tabs' note popovers are let go
    // before their elements are.
    DisposeMonitoringNotePopovers(Timelines);
    $timelines.empty();
    DrawnTimelines = null;
    if (Drawn) {
      Timelines.innerHTML = Drawn.Parts.join('');
      DrawnTimelines = {
        Key: String(Key),
        Parts: Drawn.Parts.slice(),
        Els: Array.from(Timelines.children),
      };
    } else {
      // Every metric with its own chart, plus the capture and control panels.
      RenderFreeKioskModal($timelines);
    }
    RefreshClientInfoTabs();
    if (($content.scrollTop() || 0) !== ScrollTop) $content.scrollTop(ScrollTop);
  } else {
    RefreshClientInfoTabs();
  }
  if (Drawn && Drawn.After) Drawn.After();
  // Now that the inactive panes are hidden and the scroll is back: the pointer
  // lookup inside depends on the final layout.
  RestoreStatusTimelineTooltipAfterRender();
}

// What the timelines pane was last drawn from: the entity, each child's markup
// and the child drawn from it, so the next render can swap just the children
// whose markup changed.
let DrawnTimelines: { Key: string; Parts: string[]; Els: Element[] } | null = null;

/** The single element a part's markup describes, or null if it is not one. */
function ElementFromPart(Html: string): Element | null {
  const Template = document.createElement('template');
  Template.innerHTML = Html.trim();
  return Template.content.childElementCount === 1 ? Template.content.firstElementChild : null;
}

/**
 * Swap the changed children of a pane drawn from the same entity's parts,
 * around the field of an action whose value is being typed.
 * False (nothing touched or only some parts swapped) when it is not that pane
 * any more, or a part is not exactly one element: the caller redraws it whole.
 */
function PatchTimelineParts(Container: HTMLElement, Key: string, Parts: string[]): boolean {
  const Drawn = DrawnTimelines;
  if (
    !Drawn ||
    Drawn.Key !== Key ||
    Drawn.Parts.length !== Parts.length ||
    Container.childElementCount !== Drawn.Els.length ||
    Drawn.Els.some((El, Index) => Container.children[Index] !== El)
  ) {
    return false;
  }
  for (let Index = 0; Index < Parts.length; Index++) {
    const Part = Parts[Index]!;
    if (Part === Drawn.Parts[Index]) continue;
    const Next = ElementFromPart(Part);
    if (!Next) return false;
    // An action's value being typed here keeps its field. One that is behind is
    // noted as drawn from nothing, so the next render redraws it.
    const Patched = PatchAroundTypedField(Drawn.Els[Index]!, Next);
    if (Patched) {
      Drawn.Parts[Index] = Patched === 'current' ? Part : '';
      continue;
    }
    Drawn.Els[Index]!.replaceWith(Next);
    Drawn.Els[Index] = Next;
    Drawn.Parts[Index] = Part;
  }
  return true;
}

/** Open a monitor's view modal, optionally on a given tab (the tile cog opens Settings). */
export async function OpenMonitoringTargetHistory(
  TargetID: number,
  Options: { Tab?: ClientInfoTabKey } = {}
) {
  const Target = MonitoringTargets.find((T) => Number(T.TargetID) === Number(TargetID));
  if (!Target) return Notify('Monitor not found.', 'error');
  try {
    await CloseAllModals();
  } catch (err) {
    HandleNonFatalError('Monitoring:OpenMonitoringTargetHistory:CloseAllModals', err);
  }

  ResetClientInfoTab();
  setMonitorHistoryModalContext({ type: 'target', id: Number(Target.TargetID) });
  setMonitorHistorySeries([]);
  await Promise.all([
    LoadHistorySamplesForContext({ Force: true }),
    MountMonitorInfoEditor(Number(Target.TargetID)).catch((err) =>
      HandleNonFatalError('Monitoring:OpenMonitoringTargetHistory:MountSettings', err)
    ),
  ]);

  const $modal = $('#SHOWTRAK_CLIENT_INFO');
  $modal.off('hidden.bs.modal.monitorhistory').on('hidden.bs.modal.monitorhistory', function () {
    setMonitorHistoryModalContext(null);
    setMonitorHistorySeries([]);
    setMonitorHistoryTooltipHover(null);
    HideStatusTimelineTooltip();
    // A half-typed control parameter belongs to the panel that was open, not to
    // the next monitor the operator looks at.
    ResetActionParamDrafts();
    // A live level stream can hold a device's only control connection.
    StopMonitorLiveLevels();
  });
  openModal('SHOWTRAK_CLIENT_INFO');
  RenderMonitoringHistoryModal();
  if (Options.Tab) SelectClientInfoTab(Options.Tab);
  void StartMonitorLiveLevels(Number(Target.TargetID));
}

/** Open a dummy client's view modal, optionally on a given tab (the tile cog opens Settings). */
export async function OpenDummyClientHistory(
  UUID: string,
  Options: { Tab?: ClientInfoTabKey } = {}
) {
  const DummyUUID = String(UUID || '').trim();
  const Dummy = DummyClients.find((D) => String(D.UUID) === DummyUUID);
  if (!Dummy) return Notify('Dummy client not found.', 'error');

  try {
    await CloseAllModals();
  } catch (err) {
    HandleNonFatalError('Monitoring:OpenDummyClientHistory:CloseAllModals', err);
  }

  ResetClientInfoTab();
  setMonitorHistoryModalContext({ type: 'dummy', id: DummyUUID });
  setMonitorHistorySeries([]);
  await Promise.all([
    LoadHistorySamplesForContext({ Force: true }),
    MountDummyInfoEditor(DummyUUID).catch((err) =>
      HandleNonFatalError('Monitoring:OpenDummyClientHistory:MountSettings', err)
    ),
  ]);

  const $modal = $('#SHOWTRAK_CLIENT_INFO');
  $modal.off('hidden.bs.modal.monitorhistory').on('hidden.bs.modal.monitorhistory', function () {
    setMonitorHistoryModalContext(null);
    setMonitorHistorySeries([]);
    setMonitorHistoryTooltipHover(null);
    HideStatusTimelineTooltip();
    // A half-typed control parameter belongs to the panel that was open, not to
    // the next monitor the operator looks at.
    ResetActionParamDrafts();
  });
  openModal('SHOWTRAK_CLIENT_INFO');
  RenderMonitoringHistoryModal();
  if (Options.Tab) SelectClientInfoTab(Options.Tab);
}
