// Services tab of the client info modal: the machine's background services.
// The monitored ones come first, each with the condition it is held to; the
// rest follow under a search box. A machine can have hundreds, so the whole list
// is only asked for while the tab is open, and a redraw touches only the cards
// that changed. The decisions live in lib/services.
import type {
  ClientServiceView,
  ClientView,
  CriticalServicePayload,
  ServiceAction,
} from '@showtrak/protocol';
import { GetElevationBlockReason } from '../../../common/elevation';
import { OnClientInfoTabShown } from './client-info-nav';
import { ConditionsTableHtml, MessageCard } from './client-info-sections';
import { CreateConditionSaveQueue } from './lib/condition-save-queue';
import { ForgetKeyedCard, SyncKeyedCards } from './lib/keyed-cards';
import { ClearRenderKeys, RenderKeyIs, SetRenderKey } from './lib/render-key';
import {
  CreateServiceListLoader,
  GetServiceSectionState,
  HasServiceList,
  MonitoredServicesOf,
  OtherServices,
  SERVICE_EXPECTED_OPTIONS,
  ServiceAdministratorNotice,
  ServiceAdministratorNote,
  ServiceBadge,
  ServiceConditionRows,
  ServiceControlOutcome,
  ServiceControlQuestion,
  ServiceControls,
  ServiceSectionMessage,
  ServiceSummary,
  ServiceTitle,
  type ServiceConditionRow,
  type ServiceControl,
  type ServiceExpected,
  type ServiceSectionState,
} from './lib/services';
import { ConfirmationDialog } from './lib/toasts';
import { Capabilities } from './state/capabilities';
import { HandleNonFatalError, Safe } from './utils';

const SECTION = '#CLIENT_INFO_SERVICES_SECTION';
const NOTICES = '#SHOWTRAK_CLIENT_INFO_SERVICES_NOTICES';
const MONITORED = '#SHOWTRAK_CLIENT_INFO_SERVICES_MONITORED';
const TOOLBAR = '#SHOWTRAK_CLIENT_INFO_SERVICES_TOOLBAR';
const SEARCH = '#SHOWTRAK_CLIENT_INFO_SERVICES_SEARCH';
const BUILT_IN = '#SHOWTRAK_CLIENT_INFO_SERVICES_BUILT_IN';
const BUILT_IN_SWITCH = '#SHOWTRAK_CLIENT_INFO_SERVICES_BUILT_IN_SWITCH';
const EMPTY = '#SHOWTRAK_CLIENT_INFO_SERVICES_EMPTY';
const LIST = '#SHOWTRAK_CLIENT_INFO_SERVICES';

// Saves of each service's condition, chained so two quick changes reach the
// server in the order they were made.
const Saves = CreateConditionSaveQueue();

// The client last rendered, and whether its Services tab is the one open.
let Current: ClientView | null = null;
let TabOpen = false;

const Loader = CreateServiceListLoader({
  Fetch: (UUID) => window.API.GetClientServices(UUID),
  Changed: () => RenderList(),
  Failed: (Err) => HandleNonFatalError('ClientInfo:LoadServices', Err),
});

// --- Markup --------------------------------------------------------------------

function ExpectedSelect(Row: ServiceConditionRow): string {
  return `
    <span class="SHOWTRAK_AUDIO_COND_BOUND SHOWTRAK_SYSTEM_COND_SELECT">
      <select data-rule="${Row.Field}" data-control="expected" aria-label="${Safe(Row.Label)}">
        ${SERVICE_EXPECTED_OPTIONS.map(
          (Option) =>
            `<option value="${Option.Value}" ${Option.Value === Row.Value ? 'selected' : ''}>${Option.Label}</option>`
        ).join('')}
      </select>
    </span>`;
}

// A button that cannot be pressed is not `disabled`: it could take no focus and
// not explain itself. The popover of monitoring-lock.ts reads the reason, and
// stops the press.
function ControlButton(Control: ServiceControl, Key: string): string {
  const Blocked = Control.Blocked ? Safe(Control.Blocked) : '';
  const Label = Safe(Control.Label);
  const State = Blocked
    ? `aria-disabled="true" data-blocked-reason="${Blocked}" aria-label="${Label}. ${Blocked}"`
    : `title="${Label}" aria-label="${Label}"${Control.Busy ? ' aria-disabled="true" aria-busy="true"' : ''}`;
  return `<button type="button" class="SHOWTRAK_SERVICE_CONTROL" data-key="${Key}"
          data-control="${Control.Action}" ${State}><i class="${Control.Busy ? 'exec-spinner' : `bi ${Control.Icon}`}"></i></button>`;
}

/** One service's card. Pure: a function of the service and its buttons alone. */
export function ServiceCardHtml(
  Service: ClientServiceView,
  Controls: readonly ServiceControl[] = []
): string {
  const Key = Safe(Service.Key);
  const Badge = ServiceBadge(Service);
  const Classes = [
    'SHOWTRAK_TOGGLE_CRITICAL_USB',
    'SHOWTRAK_TOGGLE_CRITICAL_AUDIO',
    'SHOWTRAK_TOGGLE_CRITICAL_SERVICE',
    Service.IsCritical ? 'is-critical' : '',
    Badge.State === 'missing' ? 'is-disconnected-critical' : '',
    Badge.State === 'issue' ? 'is-mismatch-critical' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const Note = ServiceAdministratorNote(Service);
  const Issues = Service.IsCritical ? Service.Issues : [];
  return `<div class="rounded-3 p-2 bg-ghost SHOWTRAK_AUDIO_CARD SHOWTRAK_SERVICE_CARD" data-key="${Key}">
      <div class="SHOWTRAK_AUDIO_CARD_HEADER">
        <div class="SHOWTRAK_AUDIO_TITLE text-start">
          <h6 class="mb-0">${Safe(ServiceTitle(Service))}</h6>
          <small class="text-light d-block mb-0 text-start">${Safe(ServiceSummary(Service))}</small>
        </div>
        ${
          Controls.length
            ? `<div class="SHOWTRAK_SERVICE_CONTROLS">${Controls.map((Control) => ControlButton(Control, Key)).join('')}</div>`
            : ''
        }
        <button type="button" class="${Classes}" data-key="${Key}" data-control="monitor"
          title="${Safe(Badge.Title)}" aria-label="${Safe(Badge.Title)}">
          <i class="bi ${Badge.Icon}"></i>
          <span>${Safe(Badge.Label)}</span>
        </button>
      </div>
      ${Issues.map(
        (Issue) =>
          `<small class="d-block mt-1 text-start st-condition-failing"><i class="bi bi-exclamation-triangle me-1"></i>${Safe(Issue)}</small>`
      ).join('')}
      ${
        Note
          ? `<small class="d-block text-start text-light"><i class="bi bi-shield-lock me-1"></i>${Safe(Note)}</small>`
          : ''
      }
      ${ConditionsTableHtml(ServiceConditionRows(Service), {
        Class: 'SHOWTRAK_SERVICE_CONDITIONS',
        Attributes: `data-key="${Key}"`,
        Value: ExpectedSelect,
        // Being monitored is being held to it: there is nothing to tick.
        Tickable: () => false,
      })}
    </div>`;
}

/** What the section says above the services: the administrator card, or why there is no live list. */
export function ServiceNoticesHtml(Client: ClientView, State: ServiceSectionState): string {
  if (State !== 'ok') {
    const Message = ServiceSectionMessage(State, Client);
    return MessageCard(Message.Title, Message.Body);
  }
  const Notice = ServiceAdministratorNotice(Client, State);
  if (!Notice) return '';
  return `
    <div class="rounded-3 p-2 bg-ghost">
      <h6 class="mb-0"><i class="bi bi-shield-lock me-1"></i>${Safe(Notice.Title)}</h6>
      ${
        Notice.Warning
          ? `<p class="text-sm mb-0 st-condition-failing"><i class="bi bi-exclamation-triangle me-1"></i>${Safe(Notice.Warning)}</p>`
          : ''
      }
      <p class="text-sm mb-0">${Safe(Notice.Body)}</p>
    </div>`;
}

// --- Drawing -------------------------------------------------------------------

function SetHtml(Selector: string, Html: string): void {
  const $Target = $(Selector);
  if (RenderKeyIs($Target[0], Html)) return;
  SetRenderKey($Target[0], Html);
  $Target.html(Html);
}

// What was asked of a service and not answered yet, by client and service: it
// outlives a redraw, and the window being closed and opened again.
const Pending = new Map<string, ServiceAction>();
const PendingKey = (UUID: string, Key: string) => `${UUID} ${Key}`;

// Like running a script, this takes the script permission on the Web UI.
function ControlsOf(Client: ClientView, Service: ClientServiceView): ServiceControl[] {
  if (!Capabilities.allowRemoteScripts) return [];
  return ServiceControls(
    Client,
    Service,
    Pending.get(PendingKey(Client.UUID, Service.Key)) ?? null
  );
}

function SyncCards(Selector: string, Services: readonly ClientServiceView[]): void {
  const Container = $(Selector)[0];
  if (!Container) return;
  SyncKeyedCards(
    Container,
    Services.map((Service) => ({
      Key: Service.Key,
      Html: ServiceCardHtml(Service, Current ? ControlsOf(Current, Service) : []),
    }))
  );
}

// What the list was last drawn from: it is looked at on every client update,
// and going through hundreds of services to find nothing changed is waste.
let DrawnFrom: { List: unknown; Key: string } | null = null;

/** The services that are not monitored. Only drawn while the tab is open. */
function RenderList(): void {
  if (!Current || !TabOpen) return;
  const State = GetServiceSectionState(Current);
  const Status = Current.ServiceStatus;
  const Wanted = !!Status && HasServiceList(Current, State);
  if (Wanted) Loader.Want(Current.UUID, Status.Revision);
  const List = Wanted ? Loader.List() : null;
  const Monitored = MonitoredServicesOf(Current);
  const Search = String($(SEARCH).val() ?? '');
  const ShowBuiltIn = $(BUILT_IN_SWITCH).is(':checked');
  const Key = JSON.stringify([
    State,
    Wanted,
    Loader.Failed(),
    Search,
    ShowBuiltIn,
    // What the buttons go by.
    GetElevationBlockReason(Current),
    [...Pending],
    Monitored.map((Service) => [Service.Key, Service.Name, Service.DisplayName]),
  ]);
  if (DrawnFrom && DrawnFrom.List === List && DrawnFrom.Key === Key) return;
  DrawnFrom = { List, Key };

  const Others = OtherServices(List ?? [], Monitored, { Search, ShowBuiltIn });
  $(TOOLBAR).toggleClass('d-none', !Others.Total);
  $(BUILT_IN).toggleClass('d-none', !Others.HasBuiltIn);
  // With nothing live, an empty list is not the news: the message above is.
  let Empty = List && (Others.Total || State === 'ok') ? Others.Empty : null;
  if (!List && Wanted && Status.TotalCount) {
    Empty = Loader.Failed()
      ? { Title: 'Services Not Loaded', Body: 'The list could not be loaded. Trying again.' }
      : { Title: 'Loading Services', Body: 'Getting the list of services.' };
  }
  SetHtml(EMPTY, Empty ? MessageCard(Empty.Title, Empty.Body) : '');
  SyncCards(LIST, Others.Shown);
}

/** Forget the client: its list, and what was searched for. */
function Reset(): void {
  Current = null;
  DrawnFrom = null;
  Loader.Reset();
  $(SEARCH).val('');
  $(BUILT_IN_SWITCH).prop('checked', false);
}

/** Render the section, touching only what changed. */
export function RenderClientInfoServices(Client: ClientView): void {
  if (Current && Current.UUID !== Client.UUID) ClearClientInfoServices();
  Current = Client;
  SetHtml(NOTICES, ServiceNoticesHtml(Client, GetServiceSectionState(Client)));
  SyncCards(MONITORED, MonitoredServicesOf(Client));
  RenderList();
}

/** Empty the section (an SDK client has no services to show). */
export function ClearClientInfoServices(): void {
  Reset();
  SetHtml(NOTICES, '');
  SetHtml(EMPTY, '');
  SyncCards(MONITORED, []);
  SyncCards(LIST, []);
  $(TOOLBAR).addClass('d-none');
}

// --- Controls ------------------------------------------------------------------

function RedrawCards(): void {
  if (!Current) return;
  SyncCards(MONITORED, MonitoredServicesOf(Current));
  RenderList();
}

type Notifier = (Message: string, Type?: string, Duration?: number) => unknown;

/** Start, stop or restart a service, and say how it went. */
async function ControlService(
  Key: string,
  Action: ServiceAction,
  Refresh: () => Promise<void>,
  Notify: Notifier
): Promise<void> {
  const Client = Current;
  const Service = FindService(Key);
  if (!Client || !Service) return;
  const Asked = PendingKey(Client.UUID, Key);
  if (Pending.has(Asked)) return;
  const Question = ServiceControlQuestion(Client, Service, Action);
  if (Question && !(await ConfirmationDialog(Question.Message, Question))) return;
  if (Pending.has(Asked)) return;
  Pending.set(Asked, Action);
  RedrawCards();
  let Err: string | null;
  try {
    [Err] = await window.API.ControlClientService(Client.UUID, {
      Name: Service.Name,
      Scope: Service.Scope,
      Action,
    });
  } catch (Caught) {
    HandleNonFatalError('ClientInfo:ControlService', Caught);
    Err = 'No answer from the server';
  } finally {
    Pending.delete(Asked);
  }
  // With what the service does now, or the button for what was just done shows once more.
  if (Current?.UUID === Client.UUID) {
    await Refresh().catch((Caught) => HandleNonFatalError('ClientInfo:ControlService', Caught));
  }
  RedrawCards();
  Notify(ServiceControlOutcome(Client, Service, Action, Err), Err ? 'error' : 'success');
}

function FindService(Key: string): ClientServiceView | null {
  const Is = (Service: ClientServiceView) => Service.Key === Key;
  return (
    (Current && MonitoredServicesOf(Current).find(Is)) || (Loader.List() ?? []).find(Is) || null
  );
}

/** Wire the section's controls. `Refresh` re-fetches and re-renders the client. */
export function BindClientInfoServiceHandlers(
  GetUUID: () => string | null,
  Refresh: () => Promise<void>,
  Notify: Notifier
): void {
  $(SECTION)
    .off('.client-services')
    .on('click.client-services', '.SHOWTRAK_TOGGLE_CRITICAL_SERVICE', async function () {
      try {
        const UUID = GetUUID();
        const Key = String($(this).attr('data-key') || '');
        const Service = FindService(Key);
        if (!UUID || !Service) return;
        // By what is monitored now: the held list can be a moment older.
        const IsMonitored =
          !!Current && MonitoredServicesOf(Current).some((Item) => Item.Key === Key);
        const [Err] = IsMonitored
          ? await window.API.RemoveClientServiceCritical(UUID, Key)
          : await window.API.MarkClientServiceCritical(UUID, {
              Name: Service.Name,
              Scope: Service.Scope,
            });
        if (Err) return void Notify(String(Err), 'error');
        await Notify(
          IsMonitored ? 'Service no longer monitored.' : 'Service is now monitored.',
          'success',
          1400
        );
        await Refresh();
      } catch (err) {
        HandleNonFatalError('ClientInfo:ToggleCriticalService', err);
      }
    })
    .on('click.client-services', '.SHOWTRAK_SERVICE_CONTROL', function () {
      if ($(this).attr('aria-disabled') === 'true') return;
      const Key = String($(this).attr('data-key') || '');
      const Action = String($(this).attr('data-control')) as ServiceAction;
      return ControlService(Key, Action, Refresh, Notify);
    })
    // The condition saves as it is changed.
    .on('change.client-services', '.SHOWTRAK_SERVICE_CONDITIONS select', function () {
      const UUID = GetUUID();
      const Key = String($(this).closest('.SHOWTRAK_SERVICE_CONDITIONS').attr('data-key') || '');
      const Service = FindService(Key);
      if (!UUID || !Service) return;
      const Payload: CriticalServicePayload = {
        Name: Service.Name,
        Scope: Service.Scope,
        Expected: String($(this).val()) as ServiceExpected,
      };
      return Saves.Enqueue(Key, {
        Save: async () => (await window.API.MarkClientServiceCritical(UUID, Payload))[0],
        Refresh,
        Notify,
        ResetRender: () => ForgetKeyedCard($(MONITORED)[0], Key),
        ErrorContext: 'ClientInfo:SaveServiceCondition',
      });
    });
}

/** Follow the tab and its search, once for the life of the page. */
export function InitClientInfoServices(): void {
  OnClientInfoTabShown((Key) => {
    const Open = Key === 'services';
    if (Open === TabOpen) return;
    TabOpen = Open;
    if (Open) Loader.Stale();
    RenderList();
  });
  $(SEARCH).on('input', RenderList);
  $(BUILT_IN_SWITCH).on('change', RenderList);
  $('#SHOWTRAK_CLIENT_INFO').on('hidden.bs.modal', () => {
    TabOpen = false;
    ClearClientInfoServices();
    ClearRenderKeys($(NOTICES).get());
  });
}

export const _internal = { SaveChains: Saves.Chains };
