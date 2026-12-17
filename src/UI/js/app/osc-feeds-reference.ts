// The OSC/API reference's markup: one card per action with its OSC addresses or
// HTTP routes (methods, query parameters, accepted values), and the OSC/HTTP
// toggle above them. Drawn into the reference by RenderOscReference in
// ./osc-feeds.
import { Safe } from './utils';
import type { OscActionGroup, RouteDefinition } from './osc-feeds-routes';

export function RenderRouteEntry($Container: JQuery, _Route: RouteDefinition) {
  return $Container;
}

export function normalizeMethods(Value: string[] | string | undefined) {
  if (Array.isArray(Value)) {
    return Value.map((Method) =>
      String(Method || '')
        .trim()
        .toUpperCase()
    ).filter((Method) => Method);
  }
  if (typeof Value === 'string') {
    return Value.split(',')
      .map((Method) => Method.trim().toUpperCase())
      .filter((Method) => Method);
  }
  return [];
}

export function formatRoutePath(PathValue: string | undefined) {
  let PathFiller = '';
  for (const Segment of String(PathValue || '')
    .split('/')
    .filter((s) => s.length > 0)) {
    PathFiller += `<span>/</span>`;
    if (Segment.startsWith(':')) {
      PathFiller += `<span class="text-info">[${Safe(Segment.substring(1))}]</span>`;
    } else {
      PathFiller += `<span>${Safe(Segment)}</span>`;
    }
  }
  return PathFiller || '<span>/</span>';
}

export function renderQueryRows(Route: RouteDefinition) {
  if (!Route || !Array.isArray(Route.QueryParams) || Route.QueryParams.length === 0) return '';
  const Header = `
    <div class="osc-route-query-grid osc-route-query-header">
      <span>Key</span>
      <span>Value Type</span>
      <span>Example</span>
    </div>
  `;
  const Rows = Route.QueryParams.map((Param) => {
    return `
      <div class="osc-route-query-grid osc-route-query-row">
        <span class="osc-route-query-key">?${Safe(Param.Key || '')}=</span>
        <span class="osc-route-query-type">${Safe(Param.Type || 'string')}</span>
        <span class="osc-route-query-example">${Safe(Param.Example || '')}</span>
      </div>
    `;
  }).join('');
  return `<div class="osc-route-query-wrap">${Header}${Rows}</div>`;
}

export function renderProtocolRows(Protocol: string, Routes: RouteDefinition[]) {
  const Items = Array.isArray(Routes) ? Routes : [];
  if (Items.length === 0) {
    return `<div class="osc-action-route-unavailable">Unavailable</div>`;
  }

  return Items.map((Route) => {
    const Methods = normalizeMethods(Route.Methods)
      .filter((Method) => Method !== 'OSC')
      .join(', ');
    const MethodLabel =
      Protocol === 'HTTP' && Methods
        ? `<div class="osc-action-route-methods">${Safe(Methods)}</div>`
        : '';
    const QueryRows = Protocol === 'HTTP' ? renderQueryRows(Route) : '';
    return `
        ${MethodLabel}
        <code class="osc-route-path">${formatRoutePath(Route.Path)}</code>
        ${QueryRows}
      `;
  }).join('');
}

/** Renders one action card for the selected protocol, or nothing if the action
 *  has no route for that protocol. */
export function renderActionGroup(
  $Container: JQuery,
  Group: OscActionGroup,
  Protocol: 'OSC' | 'HTTP'
) {
  const Routes = Protocol === 'OSC' ? Group.OSC : Group.HTTP;
  if (!Array.isArray(Routes) || Routes.length === 0) return;

  $Container.append(`
		<div class="d-grid gap-2 p-2 rounded bg-ghost rounded-3 osc-action-card">
			<div class="fw-semibold osc-action-title">${Safe(Group.Title || 'Untitled Route')}</div>
			${renderProtocolRows(Protocol, Routes)}
			${renderValueRows(Routes)}
		</div>
	`);
}

/** Lists every value a route accepts, when it declares a fixed catalogue. Both
 *  protocols carry the same list, so the first route that has one speaks for
 *  the card. */
export function renderValueRows(Routes: RouteDefinition[]) {
  const List = (Array.isArray(Routes) ? Routes : []).find(
    (Route) => Route && Route.Values && Array.isArray(Route.Values.Entries)
  )?.Values;
  if (!List || List.Entries.length === 0) return '';
  const Rows = List.Entries.map(
    (Entry) => `
      <div class="osc-route-value-row">
        <code class="osc-route-value">${Safe(Entry.Value)}</code>
        <span class="osc-route-value-label">${Safe(Entry.Label)}${
          Entry.Note ? `<span class="osc-route-value-note">${Safe(Entry.Note)}</span>` : ''
        }</span>
      </div>
    `
  ).join('');
  return `
    <div class="osc-route-query-wrap osc-route-value-wrap">
      <div class="osc-route-value-header">Accepted [${Safe(List.Param)}] values</div>
      ${Rows}
    </div>
  `;
}

/** Renders the OSC/HTTP segmented toggle shown at the top of the reference.
 *  Uses the shared `.st-segmented-toggle` look; `.osc-protocol-toggle-btn` is the
 *  click hook wired in InitOscFeeds. */
export function renderProtocolToggle(Active: 'OSC' | 'HTTP') {
  const Button = (Protocol: 'OSC' | 'HTTP') => {
    const IsActive = Active === Protocol;
    return `<button type="button" class="st-segmented-toggle-btn osc-protocol-toggle-btn${
      IsActive ? ' is-active' : ''
    }" data-protocol="${Protocol}" aria-pressed="${IsActive ? 'true' : 'false'}">${Protocol}</button>`;
  };
  return `<div class="st-segmented-toggle osc-protocol-toggle" role="group" aria-label="Protocol">${Button(
    'OSC'
  )}${Button('HTTP')}</div>`;
}
