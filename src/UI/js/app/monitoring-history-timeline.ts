// The view modal's status timelines (a row of state blocks over the past hour),
// the hover tooltip they share with the metric charts, and the current-status
// card that heads each one. Split out of ./monitoring-history-modal, which
// still exports every name it used to export from here.
import { MonitorHistoryTooltipHover, setMonitorHistoryTooltipHover } from './state';
import type { MonitoringCheckView } from '@showtrak/protocol';
import { Safe } from './utils';
import type { StatusBlock } from './lib/status-blocks';
import { FormatLatency, FormatMonitorStatus } from './lib/monitor-format';

// Options backing the current-status card / history section heading.
interface MonitorStatusCardOptions {
  state?: string;
  name?: string;
  sub?: string;
  badge?: string;
  statusText?: string;
}

export function MonitorStateLabel(State: string) {
  switch (State) {
    case 'ONLINE':
      return 'Online';
    case 'DEGRADED':
      return 'Degraded';
    case 'OFFLINE':
      return 'Offline';
    case 'UNAVAILABLE':
      return 'Unavailable';
    default:
      return 'Idle';
  }
}

export function FormatBlockTime(Ts: number) {
  try {
    return new Date(Ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function RenderStatusTimeline(Blocks: StatusBlock[]) {
  const Cells = (Array.isArray(Blocks) ? Blocks : [])
    .map((Block) => {
      const C = Block.counts;
      return `<span class="status-timeline-block state-${Safe(Block.state)}" data-ts="${Number(
        Block.start
      )}" data-online="${Number(C.ONLINE || 0)}" data-degraded="${Number(
        C.DEGRADED || 0
      )}" data-offline="${Number(C.OFFLINE || 0)}"></span>`;
    })
    .join('');
  return `<div class="status-timeline" role="img" aria-label="Status over the past hour">${Cells}</div>`;
}

// Custom hover tooltip for a timeline block: shows the hovered minute plus a
// per-state count breakdown (coloured dot + label left, count right).
// The tooltip host defaults to the view modal's; the list view passes its own,
// which sits outside the modal so it shows while the modal is closed.
export function HideStatusTimelineTooltip(TooltipID = 'MONITOR_HISTORY_TOOLTIP') {
  const El = document.getElementById(TooltipID);
  if (El) El.classList.add('d-none');
}

export function ShowStatusTimelineTooltip(
  BlockEl: Element | null,
  ClientX: number,
  ClientY: number,
  TooltipID = 'MONITOR_HISTORY_TOOLTIP'
) {
  const Tooltip = document.getElementById(TooltipID);
  if (!Tooltip || !BlockEl) return;
  const Ts = Number(BlockEl.getAttribute('data-ts'));
  const Rows = [
    { state: 'ONLINE', label: 'Online', count: Number(BlockEl.getAttribute('data-online')) || 0 },
    {
      state: 'DEGRADED',
      label: 'Degraded',
      count: Number(BlockEl.getAttribute('data-degraded')) || 0,
    },
    {
      state: 'OFFLINE',
      label: 'Offline',
      count: Number(BlockEl.getAttribute('data-offline')) || 0,
    },
  ];
  const RowsHtml = Rows.map(
    (R) =>
      `<div class="status-tt-row"><span class="status-tt-label"><i class="status-tt-dot state-${R.state}"></i>${R.label}</span><span class="status-tt-count">${R.count}</span></div>`
  ).join('');
  Tooltip.innerHTML = `<div class="status-tt-time">${Safe(FormatBlockTime(Ts))}</div>${RowsHtml}`;
  Tooltip.classList.remove('d-none');

  PositionHistoryTooltip(Tooltip, ClientX, ClientY);
}

// Position (fixed / viewport-relative) near the cursor, flipping when it would
// overflow an edge. Shared by the timeline and the metric charts.
function PositionHistoryTooltip(Tooltip: HTMLElement, ClientX: number, ClientY: number) {
  const TipRect = Tooltip.getBoundingClientRect();
  let Left = ClientX + 14;
  let Top = ClientY + 14;
  if (Left + TipRect.width > window.innerWidth - 6) Left = ClientX - TipRect.width - 14;
  if (Top + TipRect.height > window.innerHeight - 6) Top = ClientY - TipRect.height - 14;
  Tooltip.style.left = `${Math.max(6, Left)}px`;
  Tooltip.style.top = `${Math.max(6, Top)}px`;
}

// The chart's equivalent, filling the same tooltip host with the same classes
// so hovering a chart and hovering a timeline feel like one control.
export function ShowMetricChartTooltip(HitEl: Element | null, ClientX: number, ClientY: number) {
  const Tooltip = document.getElementById('MONITOR_HISTORY_TOOLTIP');
  if (!Tooltip || !HitEl) return;
  const Ts = Number(HitEl.getAttribute('data-ts'));
  const Ok = HitEl.getAttribute('data-ok') === '1';
  const Breach = HitEl.getAttribute('data-breach') === '1';
  const Unit = HitEl.getAttribute('data-unit') || '';
  const Decimals = Number(HitEl.getAttribute('data-decimals')) || 0;

  const Show = (Raw: string | null) => {
    if (Raw == null || Raw === '') return '-';
    const Value = Number(Raw);
    if (!Number.isFinite(Value)) return '-';
    const Text = Value.toFixed(Decimals);
    return Unit ? (Unit === '%' ? `${Text}%` : `${Text} ${Unit}`) : Text;
  };

  const Rows: string[] = [];
  if (!Ok) {
    Rows.push(
      `<div class="status-tt-row"><span class="status-tt-label"><i class="status-tt-dot state-IDLE"></i>No reading</span></div>`
    );
  } else {
    Rows.push(
      `<div class="status-tt-row"><span class="status-tt-label">Average</span><span class="status-tt-count">${Safe(
        Show(HitEl.getAttribute('data-avg'))
      )}</span></div>`,
      `<div class="status-tt-row"><span class="status-tt-label">Min</span><span class="status-tt-count">${Safe(
        Show(HitEl.getAttribute('data-min'))
      )}</span></div>`,
      `<div class="status-tt-row"><span class="status-tt-label">Max</span><span class="status-tt-count">${Safe(
        Show(HitEl.getAttribute('data-max'))
      )}</span></div>`,
      `<div class="status-tt-row"><span class="status-tt-label">Samples</span><span class="status-tt-count">${Safe(
        HitEl.getAttribute('data-count') || '0'
      )}</span></div>`
    );
    if (Breach) {
      Rows.push(
        `<div class="status-tt-row"><span class="status-tt-label"><i class="status-tt-dot state-DEGRADED"></i>Alarm breaching</span></div>`
      );
    }
  }

  Tooltip.innerHTML = `<div class="status-tt-time">${Safe(FormatBlockTime(Ts))}</div>${Rows.join('')}`;
  Tooltip.classList.remove('d-none');
  PositionHistoryTooltip(Tooltip, ClientX, ClientY);
}

/** Anything the history tooltip may describe. */
const HISTORY_TOOLTIP_TARGETS = '.status-timeline-block, .metric-chart-hit';

/**
 * Point the tooltip at whatever is under (X, Y), or hide it if that is nothing.
 *
 * The single decision point for the tooltip, and it HIDES as readily as it
 * shows. Every way the tooltip used to get stranded was a path that could only
 * ever show it: hovering a chart and then moving onto the gap between charts
 * fired no per-target handler at all, so the last bucket's readings stayed on
 * screen describing something the pointer had long left.
 */
export function SyncHistoryTooltipToPointer(Hit: Element | null, X: number, Y: number) {
  const Target =
    Hit && typeof Hit.closest === 'function' ? Hit.closest(HISTORY_TOOLTIP_TARGETS) : null;
  if (!Target) {
    setMonitorHistoryTooltipHover(null);
    return HideStatusTimelineTooltip();
  }
  setMonitorHistoryTooltipHover({ x: X, y: Y });
  // The modal re-renders on every push while it is open, so the element under
  // the pointer is a fresh one; dispatch on what it actually is.
  if (Target.classList.contains('metric-chart-hit')) ShowMetricChartTooltip(Target, X, Y);
  else ShowStatusTimelineTooltip(Target, X, Y);
}

/**
 * Re-resolve the tooltip against the last known pointer position.
 *
 * Called after a re-render, and on scroll. Scrolling is the case worth naming:
 * the content moves out from under a pointer that never moved, so NO mouse
 * event fires and nothing would otherwise reconsider the tooltip; it just
 * hangs there over whatever scrolled into its place.
 */
export function RestoreStatusTimelineTooltipAfterRender() {
  if (!MonitorHistoryTooltipHover) return;
  if (!$('#SHOWTRAK_CLIENT_INFO').hasClass('show')) {
    HideStatusTimelineTooltip();
    setMonitorHistoryTooltipHover(null);
    return;
  }
  const X = Number(MonitorHistoryTooltipHover.x);
  const Y = Number(MonitorHistoryTooltipHover.y);
  if (!Number.isFinite(X) || !Number.isFinite(Y)) {
    HideStatusTimelineTooltip();
    setMonitorHistoryTooltipHover(null);
    return;
  }
  SyncHistoryTooltipToPointer(document.elementFromPoint(X, Y), X, Y);
}

// A history section now leads with the current-status card (which acts as the
// heading, carrying the label + address/type + live state on a single line) and
// places the status timeline directly beneath it.
export function RenderMonitorHistorySection(
  CardOptions: MonitorStatusCardOptions,
  Blocks: StatusBlock[]
) {
  return (
    `<div class="monitor-history-section">` +
    RenderMonitorStatusCard(CardOptions) +
    RenderStatusTimeline(Blocks) +
    `</div>`
  );
}

// Current live status state for a monitoring check (from the target snapshot).
export function LiveCheckState(Check: MonitoringCheckView | null | undefined) {
  if (!Check) return 'IDLE';
  if (Check.LastChecked == null) return 'IDLE';
  if (!Check.Online) return 'OFFLINE';
  if (Check.Degraded) return 'DEGRADED';
  return 'ONLINE';
}

// Human readable "current status" line shown on the status cards below the chart.
export function BuildLiveStatusText(State: string, LatencyMs: number | null, Error: string | null) {
  if (State === 'IDLE') return 'Idle';
  if (State === 'UNAVAILABLE') return 'No checks configured';
  if (State === 'OFFLINE') return FormatMonitorStatus(false, LatencyMs, Error, false) || 'Offline';
  if (State === 'DEGRADED') {
    const Reason = typeof Error === 'string' ? Error.trim() : '';
    return Reason ? `Degraded · ${Reason}` : 'Degraded';
  }
  const Latency = FormatLatency(LatencyMs);
  return Latency ? `Online · ${Latency}` : 'Online';
}

// While the view modal renders: every status card's name and state, in order.
// Which states are on screen is what decides whether the timelines need a
// reload sooner than the timed one (NoteRenderedHistoryStates).
let RenderedCardStates: string[] | null = null;

/** Note the state of every status card drawn from now on (see above). */
export function StartNotingCardStates(): void {
  RenderedCardStates = [];
}

/** Stop noting card states, and return those drawn since StartNotingCardStates. */
export function StopNotingCardStates(): string {
  const States = RenderedCardStates!.join('\u0002');
  RenderedCardStates = null;
  return States;
}

export function RenderMonitorStatusCard(Options: MonitorStatusCardOptions) {
  const State = Options.state || 'IDLE';
  const Name = Options.name || 'Unnamed';
  const Sub = Options.sub || '';
  const Badge = Options.badge || '';
  const StatusText = Options.statusText || MonitorStateLabel(State);
  if (RenderedCardStates) RenderedCardStates.push(`${Name}\u0001${State}`);
  const SubHtml = Sub ? `<small class="monitor-status-card-sub">${Safe(Sub)}</small>` : '';
  const BadgeHtml = Badge
    ? `<span class="badge monitor-status-card-badge">${Safe(Badge)}</span>`
    : '';
  return `
    <div class="monitor-status-card state-${Safe(State)}">
      <div class="monitor-status-card-body">
        <div class="monitor-status-card-title">${Safe(Name)}</div>
        ${SubHtml}
      </div>
      <div class="monitor-status-card-meta">
        ${BadgeHtml}
        <span class="monitor-status-card-state">${Safe(StatusText)}</span>
      </div>
    </div>`;
}
