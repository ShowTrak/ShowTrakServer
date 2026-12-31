// The Monitor button of a bulk edit's cards: on for all of them, some, or none.
import type { MonitorState } from './bulk-edit-monitoring';

const LABELS: Record<MonitorState, string> = { on: 'Monitored', some: 'Mixed', off: 'Monitor' };
const ICONS: Record<MonitorState, string> = {
  on: 'bi-check-circle-fill',
  some: 'bi-dash-circle',
  off: 'bi-check-circle',
};

export function SyncMonitorToggle(
  $Toggle: JQuery,
  State: MonitorState,
  Name: string,
  Options: { Everywhere: string; Locked?: boolean }
): void {
  const Titles = { on: 'Stop monitoring', some: Options.Everywhere, off: 'Monitor' };
  const Title = Options.Locked ? 'Always monitored' : Titles[State];
  $Toggle
    .toggleClass('is-critical', State !== 'off')
    .toggleClass('is-locked', !!Options.Locked)
    .prop('disabled', !!Options.Locked)
    .attr({ title: Title, 'aria-label': `${Title}: ${Name}`, 'data-state': State });
  $Toggle.find('.bi').attr('class', `bi ${ICONS[State]}`);
  $Toggle.find('span').text(LABELS[State]);
}
