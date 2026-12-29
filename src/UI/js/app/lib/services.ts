// The Services section of the client info modal: the decisions, without the DOM.
//
// A machine can have hundreds of background services. The monitored ones come
// with every client (ServiceStatus.Monitored) and head the section; the whole
// list is asked for while the section is open, and again when the revision the
// client carries says that it changed (CreateServiceListLoader). The server
// judges the monitored ones; this only lays them out.
import type {
  ClientServiceView,
  ClientView,
  CriticalServicePayload,
  ServiceAction,
  ServiceState,
  ServiceStatusView,
} from '@showtrak/protocol';
import { ArrayOrEmpty } from '@showtrak/protocol/common';
import { GetServiceControlBlock } from '../../../../common/service-control';
import { IsVersionAtLeast } from './audio-devices';

/** The first ShowTrak Client release that reports its services. */
export const MINIMUM_SERVICE_MONITORING_VERSION = [3, 32, 1] as const;
export const MINIMUM_SERVICE_MONITORING_VERSION_LABEL =
  MINIMUM_SERVICE_MONITORING_VERSION.join('.');

// --- The section --------------------------------------------------------------

/**
 * Which overall message the section shows, on the storage section's rules:
 *  - `outdated`: the client predates service reporting and has not sent any;
 *  - `waiting`: online, but its services have not been reported yet;
 *  - `offline`: nothing live, so the list is the last one seen;
 *  - `unsupported` / `error`: the client tried and its platform said no;
 *  - `ok`: render the services.
 */
export type ServiceSectionState =
  'outdated' | 'waiting' | 'offline' | 'unsupported' | 'error' | 'ok';

export function GetServiceSectionState(Client: ClientView): ServiceSectionState {
  const View = Client.ServiceStatus;
  const Reported = !!View && !!View.Status && View.SampledAt != null;
  // A client that has reported is evidently new enough, whatever it says it is.
  if (!Reported && !IsVersionAtLeast(Client.Version, MINIMUM_SERVICE_MONITORING_VERSION)) {
    return 'outdated';
  }
  if (!Client.Online) return 'offline';
  if (!Reported) return 'waiting';
  const State = View.Status.State;
  return State === 'unsupported' || State === 'error' || State === 'ok' ? State : 'waiting';
}

/** The headline + body for every state except `ok`. */
export function ServiceSectionMessage(
  State: Exclude<ServiceSectionState, 'ok'>,
  Client: ClientView
): { Title: string; Body: string } {
  const Status = Client.ServiceStatus?.Status ?? null;
  switch (State) {
    case 'outdated':
      return {
        Title: 'Services Unsupported',
        Body: `Monitoring services needs ShowTrak Client ${MINIMUM_SERVICE_MONITORING_VERSION_LABEL} or newer${
          Client.Version ? ` (this client runs ${Client.Version})` : ''
        }. Update the client to monitor them.`,
      };
    case 'waiting':
      return {
        Title: 'Waiting for Services',
        // The first betas of that release do not report services, and their
        // version says nothing about it.
        Body: `This client has not reported its services yet.${
          Client.ServiceStatus
            ? ''
            : ' If this does not change, update ShowTrak Client to the newest version.'
        }`,
      };
    case 'offline':
      return {
        Title: 'Client Offline',
        Body: 'Services are reported while the client is connected.',
      };
    case 'unsupported':
      return {
        Title: 'Services Not Available',
        Body: Status?.Message || 'ShowTrak Client cannot read the services of this machine.',
      };
    case 'error':
    default:
      return {
        Title: 'Services Warning',
        Body: Status?.Message || 'The client failed to read its services.',
      };
  }
}

/** Whether there is a list to ask for: the live one, or the last one seen. */
export function HasServiceList(Client: ClientView, State: ServiceSectionState): boolean {
  return !!Client.ServiceStatus && State !== 'outdated' && State !== 'unsupported';
}

/** The system hides its state from an ordinary account, so nothing can be judged. */
function IsUnread(Service: ClientServiceView): boolean {
  return !!Service.NeedsAdministrator && Service.State === 'unknown' && !Service.Missing;
}

/**
 * The card that says some services need administrator rights to be read, and
 * what to do about it. Null while nothing is hidden from the client.
 * `Warning`: a monitored service is among them.
 */
export function ServiceAdministratorNotice(
  Client: ClientView,
  State: ServiceSectionState
): { Title: string; Body: string; Warning: string | null } | null {
  const View = Client.ServiceStatus;
  if (State !== 'ok' || !View) return null;
  const Count = View.NeedsAdministratorCount;
  const Access = View.Administrator;
  if (!(Count > 0) || Access === 'not-needed' || Access === 'used') return null;
  const One = Count === 1;
  const Hidden = `${Count} ${One ? 'service' : 'services'} on this machine can't be read without administrator rights.`;
  let Title: string;
  let Help: string;
  if (Access === 'not-installed') {
    Title = One
      ? 'One service needs the administrator helper'
      : 'Some services need the administrator helper';
    // The names of the tray item and of the button in ShowTrak Client.
    Help = `Install the administrator helper on that machine: choose Install Administrator Helper from the ShowTrak Client tray menu, or Install Helper on the Access tab of its window.`;
  } else if (Access === 'start-failed') {
    Title = "The administrator helper isn't starting";
    Help =
      'The administrator helper is installed, but it did not start. The client keeps trying on its own; its log says why.';
  } else {
    Title = One ? "One service can't be read" : "Some services can't be read";
    Help =
      'The administrator helper cannot be used there: the Access tab of the ShowTrak Client window on that machine says why.';
  }
  const Unwatched = View.Monitored.filter(IsUnread);
  const [First] = Unwatched;
  const Warning = !First
    ? null
    : Unwatched.length === 1
      ? `${ServiceTitle(First)} is monitored, but isn't being watched.`
      : `${Unwatched.length} monitored services aren't being watched.`;
  return { Title, Body: `${Hidden} ${Help}`, Warning };
}

// --- Cards --------------------------------------------------------------------

/** The card's title: what the system calls the service on screen, else its own name. */
export function ServiceTitle(Service: ClientServiceView): string {
  return Service.DisplayName || Service.Name;
}

/** The system's own name, where the title is not already it. */
export function ServiceSystemName(Service: ClientServiceView): string {
  return ServiceTitle(Service).toLowerCase() === Service.Name.toLowerCase() ? '' : Service.Name;
}

const STATE_LABELS: Record<ServiceState, string> = {
  running: 'Running',
  stopped: 'Stopped',
  starting: 'Starting',
  stopping: 'Stopping',
  paused: 'Paused',
  failed: 'Failed',
  unknown: 'State unknown',
};

const STARTUP_LABELS: Record<NonNullable<ClientServiceView['Startup']>, string> = {
  automatic: 'Automatic',
  delayed: 'Automatic (delayed)',
  manual: 'Manual',
  disabled: 'Disabled',
};

/** What a service is doing: "Running", "Failed (exit code 1)", "Not installed". */
export function ServiceStateLabel(Service: ClientServiceView): string {
  if (Service.Missing) return 'Not installed';
  if (Service.State === 'failed' && Service.ExitCode) {
    // macOS counts the signal that ended a service below zero.
    const Ending =
      Service.ExitCode < 0 ? `signal ${-Service.ExitCode}` : `exit code ${Service.ExitCode}`;
    return `${STATE_LABELS.failed} (${Ending})`;
  }
  return STATE_LABELS[Service.State] ?? STATE_LABELS.unknown;
}

/** The card's subtitle: "Running · Automatic · Spooler · User service". */
export function ServiceSummary(Service: ClientServiceView): string {
  const Parts = [ServiceStateLabel(Service)];
  if (Service.Startup && !Service.Missing) Parts.push(STARTUP_LABELS[Service.Startup] ?? '');
  Parts.push(ServiceSystemName(Service));
  if (Service.Scope === 'user') Parts.push('User service');
  return Parts.filter(Boolean).join(' · ');
}

/** What a card adds about a service that is not fully read for want of administrator rights. */
export function ServiceAdministratorNote(Service: ClientServiceView): string | null {
  if (!Service.NeedsAdministrator || Service.Missing) return null;
  if (!IsUnread(Service)) return "Some of it can't be read without administrator rights.";
  return `Can't be read without administrator rights${Service.IsCritical ? ", so it isn't being watched" : ''}.`;
}

export type ServiceBadgeState = 'healthy' | 'issue' | 'missing' | 'unread' | 'plain';

/** The badge the Monitor toggle shows, and what clicking it will do. */
export function ServiceBadge(Service: ClientServiceView): {
  State: ServiceBadgeState;
  Label: string;
  Icon: string;
  Title: string;
} {
  if (!Service.IsCritical) {
    return {
      State: 'plain',
      Label: 'Monitor',
      Icon: 'bi-check-circle',
      Title: 'Monitor this service',
    };
  }
  if (Service.Issues.length) {
    return Service.Missing
      ? {
          State: 'missing',
          Label: 'Missing',
          Icon: 'bi-x-circle',
          Title: 'Stop monitoring (service not installed)',
        }
      : {
          State: 'issue',
          Label: 'Alarm',
          Icon: 'bi-exclamation-triangle',
          Title: 'Stop monitoring (condition not met)',
        };
  }
  if (Service.State === 'unknown' && !Service.Missing) {
    return {
      State: 'unread',
      Label: 'Monitored',
      Icon: 'bi-question-circle',
      Title: 'Stop monitoring (state unknown)',
    };
  }
  return {
    State: 'healthy',
    Label: 'Monitored',
    Icon: 'bi-check-circle',
    Title: 'Stop monitoring',
  };
}

// --- Start, stop and restart ----------------------------------------------------

/** One button on a service's card. */
export interface ServiceControl {
  Action: ServiceAction;
  Icon: string;
  /** Names the service: there is one on every card. */
  Label: string;
  /** Why it cannot be pressed, for the popover. */
  Blocked: string | null;
  /** Asked for, and not answered yet. */
  Busy: boolean;
}

const CONTROLS: Record<ServiceAction, { Icon: string; Verb: string; Doing: string; Done: string }> =
  {
    start: { Icon: 'bi-play-fill', Verb: 'Start', Doing: 'Starting', Done: 'started' },
    restart: {
      Icon: 'bi-arrow-clockwise',
      Verb: 'Restart',
      Doing: 'Restarting',
      Done: 'restarted',
    },
    stop: { Icon: 'bi-stop-fill', Verb: 'Stop', Doing: 'Stopping', Done: 'stopped' },
  };

function ActionsFor(Service: ClientServiceView): ServiceAction[] {
  if (Service.Missing || Service.BuiltIn) return [];
  if (Service.State === 'stopped' || Service.State === 'failed') return ['start'];
  if (Service.State === 'running' || Service.State === 'paused') return ['restart', 'stop'];
  return [];
}

/**
 * The buttons a service's card offers. One that is asked for (`Pending`) stays,
 * alone, until its answer is in, whatever the service is reported to do
 * meanwhile. One that cannot be carried out stays too, and says why.
 */
export function ServiceControls(
  Client: ClientView,
  Service: ClientServiceView,
  Pending: ServiceAction | null = null
): ServiceControl[] {
  const Status = Client.ServiceStatus;
  if (!Client.Online || !Status || Status.SampledAt == null) return [];
  return (Pending ? [Pending] : ActionsFor(Service)).map((Action) => ({
    Action,
    Icon: CONTROLS[Action].Icon,
    Label: `${Pending ? CONTROLS[Action].Doing : CONTROLS[Action].Verb} ${ServiceTitle(Service)}`,
    Blocked: Pending
      ? null
      : GetServiceControlBlock(Client, Status.Status.Platform, Service, Action),
    Busy: !!Pending,
  }));
}

function ClientName(Client: ClientView): string {
  return Client.Nickname || Client.Hostname || Client.UUID;
}

/** What is asked before it is done, or null for what needs no question. */
export function ServiceControlQuestion(
  Client: ClientView,
  Service: ClientServiceView,
  Action: ServiceAction
): { Message: string; ConfirmLabel: string } | null {
  if (Action === 'start') return null;
  const { Verb } = CONTROLS[Action];
  const Alert =
    Action === 'stop' && Service.IsCritical && Service.Expected !== 'stopped'
      ? ' It is monitored, so stopping it raises an alert.'
      : '';
  return {
    Message: `${Verb} "${ServiceTitle(Service)}" on "${ClientName(Client)}"?${Alert}`,
    ConfirmLabel: `${Verb} Service`,
  };
}

/** What is said once the client has answered. */
export function ServiceControlOutcome(
  Client: ClientView,
  Service: ClientServiceView,
  Action: ServiceAction,
  Err: string | null
): string {
  const Name = ServiceTitle(Service);
  const Where = `on ${ClientName(Client)}`;
  // The reason speaks for itself: it can also be that it is still under way.
  return Err ? `${Name} ${Where}: ${Err}` : `${Name} ${CONTROLS[Action].Done} ${Where}.`;
}

export type ServiceExpected = NonNullable<CriticalServicePayload['Expected']>;

export const SERVICE_EXPECTED_OPTIONS: ReadonlyArray<{ Value: ServiceExpected; Label: string }> = [
  { Value: 'running', Label: 'Running' },
  { Value: 'stopped', Label: 'Stopped' },
];

/** The one condition of a monitored service, as a row of the conditions table. */
export interface ServiceConditionRow {
  Field: 'Expected';
  Label: string;
  Value: ServiceExpected;
  Supported: true;
  Checked: true;
  /** The issue this condition currently raises, when it is not met. */
  Failing: string | null;
}

export function ServiceConditionRows(Service: ClientServiceView): ServiceConditionRow[] {
  if (!Service.IsCritical) return [];
  return [
    {
      Field: 'Expected',
      Label: 'Should be',
      Value: Service.Expected === 'stopped' ? 'stopped' : 'running',
      Supported: true,
      Checked: true,
      Failing: Service.Issues[0] ?? null,
    },
  ];
}

/** For a row that already carries its name: what it is doing, or what it should not be. */
function LiveLabel(Service: ClientServiceView): string {
  return Service.Issues.length && Service.Expected === 'stopped'
    ? 'Should be stopped'
    : ServiceStateLabel(Service);
}

/**
 * The live state of a monitored service's history row, as the server records it:
 * green while it is as it should be, red while it should be running and is not,
 * orange while it should be stopped and is not. Idle while the client is offline
 * or the state is not known.
 */
export function ServiceTimelineLiveState(
  Service: ClientServiceView,
  Online: boolean
): { State: 'IDLE' | 'ONLINE' | 'DEGRADED' | 'OFFLINE'; Label: string } {
  if (!Online) return { State: 'IDLE', Label: 'Idle' };
  if (Service.Issues.length) {
    return {
      State: Service.Expected === 'stopped' ? 'DEGRADED' : 'OFFLINE',
      Label: LiveLabel(Service),
    };
  }
  if (Service.State === 'unknown' && !Service.Missing) {
    return { State: 'IDLE', Label: IsUnread(Service) ? "Can't Be Read" : 'Not Reported' };
  }
  return { State: 'ONLINE', Label: LiveLabel(Service) };
}

/**
 * The monitored services of a client, in the order the server sent them. One
 * that has reported nothing since the server started has only the entries
 * themselves to show, with nothing known of their state.
 */
export function MonitoredServicesOf(Client: Partial<ClientView>): ClientServiceView[] {
  if (Client.ServiceStatus) return [...ArrayOrEmpty(Client.ServiceStatus.Monitored)];
  return ArrayOrEmpty(Client.CriticalServices).map((Service) => ({
    Key: Service.Key,
    Name: Service.Name,
    Scope: Service.Scope,
    DisplayName: Service.DisplayName,
    State: 'unknown',
    Startup: null,
    Pid: null,
    ExitCode: null,
    IsCritical: true,
    Expected: Service.Expected,
    Issues: [],
  }));
}

// --- The rest of the list -----------------------------------------------------

const ByTitle = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** A list in the order it is shown. */
export function SortServices(Services: readonly ClientServiceView[]): ClientServiceView[] {
  return [...Services].sort(
    (A, B) => ByTitle.compare(ServiceTitle(A), ServiceTitle(B)) || (A.Key < B.Key ? -1 : 1)
  );
}

export interface ServiceFilter {
  Search: string;
  ShowBuiltIn: boolean;
}

function MatchesSearch(Service: ClientServiceView, Search: string): boolean {
  return (
    !Search ||
    Service.Name.toLowerCase().includes(Search) ||
    (Service.DisplayName || '').toLowerCase().includes(Search)
  );
}

/**
 * The services below the monitored ones, narrowed by the search and the
 * built-in switch. What is monitored is `Monitored`'s to say, as it is newer
 * than the list: one that just stopped being monitored is drawn as such, and
 * one that was only listed for being monitored is gone.
 */
export function OtherServices(
  List: readonly ClientServiceView[],
  Monitored: readonly ClientServiceView[],
  Filter: ServiceFilter
): {
  Shown: ClientServiceView[];
  /** How many there are before narrowing. */
  Total: number;
  HasBuiltIn: boolean;
  /** Said in place of the list when nothing is left of it. */
  Empty: { Title: string; Body: string } | null;
} {
  const MonitoredKeys = new Set(Monitored.map((Service) => Service.Key));
  const Search = Filter.Search.trim().toLowerCase();
  const Shown: ClientServiceView[] = [];
  let Total = 0;
  let BuiltIn = 0;
  let HiddenMatches = 0;
  for (const Service of List) {
    if (Service.Missing || MonitoredKeys.has(Service.Key)) continue;
    Total += 1;
    if (Service.BuiltIn) BuiltIn += 1;
    if (!MatchesSearch(Service, Search)) continue;
    if (Service.BuiltIn && !Filter.ShowBuiltIn) HiddenMatches += 1;
    else Shown.push(Service.IsCritical ? { ...Service, IsCritical: false, Issues: [] } : Service);
  }
  let Empty: { Title: string; Body: string } | null = null;
  if (!Shown.length && HiddenMatches) {
    const Many = HiddenMatches > 1;
    Empty = {
      Title: Search ? 'No Match' : 'Only Built-In Services',
      Body: `${HiddenMatches} built-in ${Many ? 'services' : 'service'} ${Search ? (Many ? 'match' : 'matches') : 'not shown'}. Switch on Show built-in services to see ${Many ? 'them' : 'it'}.`,
    };
  } else if (!Shown.length && Search && Total) {
    Empty = {
      Title: 'No Match',
      Body: Monitored.some((Service) => MatchesSearch(Service, Search))
        ? 'No other service matches. What is monitored is listed above.'
        : 'No service matches.',
    };
  } else if (!Total && !Monitored.length) {
    Empty = { Title: 'No Services', Body: 'This client reports no services.' };
  }
  return { Shown, Total, HasBuiltIn: BuiltIn > 0, Empty };
}

// --- Asking for the list ------------------------------------------------------

export interface ServiceListLoader {
  /**
   * The section is open on this client, at this revision: asks for the list
   * when the one held is not it. Called on every redraw, so a failed request
   * is made again at the next one.
   */
  Want(UUID: string, Revision: ServiceStatusView['Revision']): void;
  /** Ask again at the next Want, keeping what is shown until the answer (the section was reopened). */
  Stale(): void;
  /** Let go of the list; an answer still under way is dropped. */
  Reset(): void;
  /** The list held, sorted; null until the first answer. */
  List(): readonly ClientServiceView[] | null;
  /** The last request failed. */
  Failed(): boolean;
}

/** Requests never overlap, and an answer for a client no longer shown is dropped. */
export function CreateServiceListLoader(Options: {
  Fetch(UUID: string): Promise<readonly ClientServiceView[] | null>;
  /** The list (or whether it failed) changed. */
  Changed(): void;
  Failed(Err: unknown): void;
}): ServiceListLoader {
  let Wanted: { UUID: string; Revision: number } | null = null;
  let HeldRevision: number | null = null;
  let Held: ClientServiceView[] | null = null;
  let Failed = false;
  let InFlight = false;

  async function Load(): Promise<void> {
    InFlight = true;
    try {
      while (Wanted && HeldRevision !== Wanted.Revision) {
        const Asked = Wanted;
        let Answer: readonly ClientServiceView[] | null = null;
        let Err: unknown = null;
        try {
          Answer = await Options.Fetch(Asked.UUID);
        } catch (Caught) {
          Err = Caught || new Error('No answer');
        }
        // Closed, or on another client since: the loop asks for that one.
        if (!Wanted || Wanted.UUID !== Asked.UUID) continue;
        Failed = Err !== null;
        if (Err === null) {
          Held = SortServices(Array.isArray(Answer) ? Answer : []);
          HeldRevision = Asked.Revision;
        }
        Options.Changed();
        if (Err !== null) return Options.Failed(Err);
      }
    } finally {
      InFlight = false;
    }
  }

  function Reset(): void {
    Wanted = null;
    HeldRevision = null;
    Held = null;
    Failed = false;
  }

  return {
    Want(UUID, Revision) {
      if (Wanted && Wanted.UUID !== UUID) Reset();
      Wanted = { UUID, Revision };
      if (!InFlight && HeldRevision !== Revision) void Load();
    },
    Stale() {
      HeldRevision = null;
    },
    Reset,
    List: () => Held,
    Failed: () => Failed,
  };
}
