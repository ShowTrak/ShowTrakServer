// The Applications section of the client info modal: one card per application,
// styled like the audio, display and network cards: a summary line, the
// buttons that start and stop it, the Monitor toggle, the issues it raises and,
// once monitored, an auto-saving conditions table (running, responding, in the
// foreground). A redraw touches only the cards that changed. The decisions live
// in lib/applications.
import { CreateConditionSaveQueue } from './lib/condition-save-queue';
import type {
  ApplicationAction,
  ClientView,
  RunningApplicationViewItem,
  RunningApplicationsViewStatus,
} from '@showtrak/protocol';
import { HandleNonFatalError, Safe } from './utils';
import { ConditionsTableHtml, ConditionValueHtml, MessageCard } from './client-info-sections';
import { ControlsHtml, PressControl, type Notifier } from './client-info-controls';
import { ControlOutcome, CreateControlBoard, type ControlButton } from './lib/control-buttons';
import { ForgetKeyedCard, SyncKeyedCards, type KeyedCard } from './lib/keyed-cards';
import {
  ApplicationActions,
  ApplicationBadge,
  ApplicationConditionRows,
  ApplicationConditionsPayload,
  ApplicationControlProblem,
  ApplicationControlQuestion,
  ApplicationControls,
  ApplicationIssues,
  ApplicationSummary,
  CanControlApplications,
  type ApplicationConditionField,
} from './lib/applications';
import { Capabilities } from './state/capabilities';

const LIST = '#SHOWTRAK_CLIENT_INFO_RUNNING_APPLICATIONS';

// Saves of each application's conditions, chained so two quick ticks reach the
// server in the order they were made.
const Saves = CreateConditionSaveQueue();

// What was asked of an application and not answered yet, and what did not work.
const Board = CreateControlBoard<ApplicationAction>();

// The client last drawn, or null once the section is emptied.
let Current: ClientView | null = null;

// An application is its name. Encoded, as it goes into attributes.
const CardKey = (App: RunningApplicationViewItem) =>
  encodeURIComponent(App.Name ? String(App.Name) : 'Unknown Application');

function ApplicationsOf(Client: ClientView | null): RunningApplicationViewItem[] {
  const Items = Client?.RunningApplications?.Items;
  return Array.isArray(Items) ? Items : [];
}

function FindApplication(Key: string): RunningApplicationViewItem | null {
  return ApplicationsOf(Current).find((App) => CardKey(App) === Key) ?? null;
}

// What an application can be asked now, or null when that cannot be told. One that
// is not monitored leaves the list when it stops.
function OfferedOn(Key: string): ApplicationAction[] | null {
  if (!Current || !CanControlApplications(Current)) return null;
  const App = FindApplication(Key);
  return App ? ApplicationActions(App) : [];
}

// Like running a script, this takes the script permission on the Web UI.
function ControlsOf(
  Client: ClientView,
  App: RunningApplicationViewItem
): ControlButton<ApplicationAction>[] {
  if (!Capabilities.allowRemoteScripts) return [];
  return ApplicationControls(Client, App, Board.Get(Client.UUID, CardKey(App)));
}

function ConditionsTable(
  App: RunningApplicationViewItem,
  Client: ClientView,
  Token: string
): string {
  return ConditionsTableHtml(ApplicationConditionRows(App, Client), {
    Class: 'SHOWTRAK_APP_CONDITIONS',
    Attributes: `data-name="${Token}"`,
    Value: ConditionValueHtml,
  });
}

function ApplicationCard(App: RunningApplicationViewItem, Client: ClientView): string {
  const Token = CardKey(App);
  const Name = decodeURIComponent(Token);
  const Badge = ApplicationBadge(App, Client);
  const Classes = [
    'SHOWTRAK_TOGGLE_CRITICAL_USB',
    'SHOWTRAK_TOGGLE_CRITICAL_AUDIO',
    'SHOWTRAK_TOGGLE_CRITICAL_APP',
    App.IsCritical ? 'is-critical' : '',
    Badge.State === 'missing' ? 'is-disconnected-critical' : '',
    Badge.State === 'issue' ? 'is-mismatch-critical' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `
    <div class="rounded-3 p-2 bg-ghost SHOWTRAK_AUDIO_CARD SHOWTRAK_APP_CARD" data-name="${Token}">
      <div class="SHOWTRAK_AUDIO_CARD_HEADER">
        <div class="SHOWTRAK_AUDIO_TITLE text-start">
          <h6 class="mb-0">${Safe(Name)}</h6>
          <small class="text-light d-block mb-0 text-start">${Safe(ApplicationSummary(App))}</small>
        </div>
        ${ControlsHtml(ControlsOf(Client, App), Token)}
        <button type="button" class="${Classes}" data-control="monitor" data-name="${Token}" data-critical="${App.IsCritical ? '1' : '0'}"
          title="${Safe(Badge.Title)}" aria-label="${Safe(Badge.Title)}">
          <i class="bi ${Badge.Icon}"></i>
          <span>${Safe(Badge.Label)}</span>
        </button>
      </div>
      ${ApplicationIssues(App, Client)
        .map(
          (Issue) =>
            `<small class="d-block mt-1 text-start st-condition-failing"><i class="bi bi-exclamation-triangle me-1"></i>${Safe(Issue)}</small>`
        )
        .join('')}
      ${ConditionsTable(App, Client, Token)}
    </div>`;
}

/** The section's cards, a message among them where there is something to say. */
function BuildCards(Client: ClientView): KeyedCard[] {
  const Apps = ApplicationsOf(Client);
  const Status: Partial<RunningApplicationsViewStatus> = Client?.RunningApplications?.Status || {};
  const State = typeof Status.State === 'string' ? Status.State.trim().toLowerCase() : 'unknown';
  const Message =
    typeof Status.Message === 'string' && Status.Message.trim() ? Status.Message.trim() : null;
  const Cards: KeyedCard[] = [];
  if (State === 'permission_denied' || State === 'error') {
    Cards.push({
      Key: 'message:warning',
      Html: MessageCard(
        'Application Monitoring Warning',
        Message ||
          'The client cannot collect running applications because system permission was denied.',
        'danger'
      ),
    });
  }
  if (!Apps.length) {
    Cards.push({
      Key: 'message:empty',
      Html: MessageCard(
        'No applications reported',
        'The client has not sent an application snapshot yet.'
      ),
    });
  }
  for (const App of Apps) {
    Cards.push({ Key: `app:${CardKey(App)}`, Html: ApplicationCard(App, Client) });
  }
  return Cards;
}

function Redraw(): void {
  const List = $(LIST)[0];
  if (!List) return;
  Board.Settle(OfferedOn);
  SyncKeyedCards(List, Current ? BuildCards(Current) : []);
}

/** Render the section, touching only what changed. */
export function RenderClientInfoApplications(Client: ClientView): void {
  Current = Client;
  Board.Show(Client.UUID);
  Redraw();
}

export function ClearClientInfoApplications(): void {
  Current = null;
  Redraw();
}

/** Start or stop an application, and say how it went. */
async function ControlApplication(
  Key: string,
  Action: ApplicationAction,
  Refresh: () => Promise<void>,
  Notify: Notifier
): Promise<void> {
  const Client = Current;
  const App = FindApplication(Key);
  if (!Client || !App) return;
  const { Name } = App;
  await PressControl({
    Board,
    Section: $(LIST)[0],
    UUID: Client.UUID,
    Key,
    Action,
    Question: ApplicationControlQuestion(Client, App, Action),
    Send: async () => {
      const [Err, Result] = await window.API.ControlClientApplication(Client.UUID, {
        Name,
        Action,
      });
      if (Err || !Result) return { Reason: String(Err) };
      return Result.Success ? null : ApplicationControlProblem(Name, Action, Result);
    },
    Refresh: async () => {
      if (Current?.UUID === Client.UUID) await Refresh();
    },
    Redraw,
    Done: ControlOutcome(Client, Name, Action, null),
    Problem: (Reason) => ControlOutcome(Client, Name, Action, Reason),
    Notify,
  });
}

/** Wire the section's controls. `Refresh` re-fetches and re-renders the client. */
export function BindClientInfoApplicationHandlers(
  GetUUID: () => string | null,
  Refresh: () => Promise<void>,
  Notify: Notifier
): void {
  $(LIST)
    .off('.client-apps')
    .on('click.client-apps', '.SHOWTRAK_TOGGLE_CRITICAL_APP', async function () {
      try {
        const UUID = GetUUID();
        const Name = decodeURIComponent(String($(this).attr('data-name') || ''));
        if (!UUID || !Name) return;
        const IsCritical = String($(this).attr('data-critical') || '0') === '1';
        const [Err] = IsCritical
          ? await window.API.RemoveClientApplicationCritical(UUID, Name)
          : await window.API.MarkClientApplicationCritical(UUID, { Name });
        if (Err) return void Notify(String(Err), 'error');
        await Notify(
          IsCritical ? 'Application no longer monitored.' : 'Application is now monitored.',
          'success',
          1400
        );
        await Refresh();
      } catch (err) {
        HandleNonFatalError('ClientInfo:ToggleApplication', err);
      }
    })
    .on('click.client-apps', '.SHOWTRAK_CARD_CONTROL', function () {
      if ($(this).attr('aria-disabled') === 'true') return;
      const Key = String($(this).attr('data-key') || '');
      const Action = String($(this).attr('data-control')) as ApplicationAction;
      return ControlApplication(Key, Action, Refresh, Notify);
    })
    // Conditions save as they are ticked.
    .on('change.client-apps', '.SHOWTRAK_APP_CONDITIONS input[type="checkbox"]', function () {
      const UUID = GetUUID();
      const $Table = $(this).closest('.SHOWTRAK_APP_CONDITIONS');
      const Name = decodeURIComponent(String($Table.attr('data-name') || ''));
      if (!UUID || !Name) return;
      const Ticks: Partial<Record<ApplicationConditionField, boolean>> = {};
      $Table.find('input[type="checkbox"][data-rule]').each(function () {
        Ticks[String($(this).attr('data-rule')) as ApplicationConditionField] =
          $(this).is(':checked');
      });
      const Payload = ApplicationConditionsPayload(Name, Ticks);
      return Saves.Enqueue(Name, {
        Save: async () => (await window.API.MarkClientApplicationCritical(UUID, Payload))[0],
        Refresh,
        Notify,
        ResetRender: () => ForgetKeyedCard($(LIST)[0], `app:${encodeURIComponent(Name)}`),
        ErrorContext: 'ClientInfo:SaveApplicationConditions',
      });
    });
}

export const _internal = { SaveChains: Saves.Chains };
