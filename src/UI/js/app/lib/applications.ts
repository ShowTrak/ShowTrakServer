// The Applications section of the client info modal, as decisions only: one
// card per application, styled like every other monitored-hardware card: a
// summary line, the Monitor toggle, the issues it raises, and (once monitored)
// a conditions table: running, responding, in the foreground. A condition this
// client cannot detect reads "Unsupported" in its row. The markup lives in
// ../client-info-applications.
import type {
  ApplicationAction,
  ApplicationControlResult,
  ClientView,
  RunningApplicationViewItem,
} from '@showtrak/protocol';
import { GetApplicationControlBlock } from '../../../../common/application-control';
import {
  CONTROL_WORDS,
  ControlledClientName,
  LayOutControls,
  type ControlButton,
  type ControlFailure,
  type ControlState,
} from './control-buttons';

export type ApplicationConditionField =
  'RequireRunning' | 'RequireResponding' | 'RequireForeground';

export interface ApplicationConditionRow {
  Field: ApplicationConditionField;
  Label: string;
  /** What the application is doing now ("Yes", "No", "-"), or "Unsupported". */
  Value: string;
  /** Whether this client can detect it. Unsupported rows have no tick and are never sent. */
  Supported: boolean;
  Checked: boolean;
  /** Always on: monitoring an application is requiring it to run. Never sent. */
  Locked: boolean;
  /** The issue this condition currently raises, when it is not met. */
  Failing: string | null;
}

export type ApplicationState = 'plain' | 'healthy' | 'issue' | 'missing';

export interface ApplicationBadgeView {
  State: ApplicationState;
  Label: string;
  Icon: string;
  Title: string;
}

const YesNo = (Value: boolean | null | undefined) =>
  Value === true ? 'Yes' : Value === false ? 'No' : '-';

/** What the client's collector can detect: hung applications, the focused one. */
function Capable(Client: ClientView): { Responding: boolean; Foreground: boolean } {
  const Capabilities = Client.RunningApplications?.Capabilities;
  return {
    Responding: !!Capabilities?.Responding,
    Foreground: !!Capabilities?.Foreground,
  };
}

// Only a named owner is evidence that an application lost focus: nothing
// focused, or an unreadable window, is not.
function FocusKnown(Client: ClientView): boolean {
  const Foreground = Client.RunningApplications?.Foreground;
  return Capable(Client).Foreground && typeof Foreground === 'string' && !!Foreground;
}

/** The conditions a monitored application is failing, in an operator's words. */
export function ApplicationIssues(App: RunningApplicationViewItem, Client: ClientView): string[] {
  if (!App.IsCritical) return [];
  const Running = App.IsRunning !== false;
  const RequireResponding = App.RequireResponding !== false;
  const Issues: string[] = [];
  if (!Running) {
    Issues.push('Not running');
    return Issues;
  }
  if (RequireResponding && App.Responding === false) Issues.push('Not responding');
  if (App.RequireForeground && FocusKnown(Client) && !App.IsForeground) {
    const Front = Client.RunningApplications?.Foreground;
    Issues.push(`Not in the foreground${Front ? ` (${Front} is)` : ''}`);
  }
  return Issues;
}

/** "Running · 2 instances · In foreground", or "Not running". */
export function ApplicationSummary(App: RunningApplicationViewItem): string {
  if (App.IsRunning === false) return 'Not running';
  const Parts = ['Running'];
  const Count = Number(App.Count);
  if (Number.isFinite(Count) && Count > 1) Parts.push(`${Count} instances`);
  if (App.Responding === false) Parts.push('Not responding');
  if (App.IsForeground) Parts.push('In foreground');
  return Parts.join(' · ');
}

/** The badge the Monitor toggle shows, and what clicking it will do. */
export function ApplicationBadge(
  App: RunningApplicationViewItem,
  Client: ClientView
): ApplicationBadgeView {
  if (!App.IsCritical) {
    return {
      State: 'plain',
      Label: 'Monitor',
      Icon: 'bi-check-circle',
      Title: 'Monitor this application',
    };
  }
  if (App.IsRunning === false) {
    return {
      State: 'missing',
      Label: 'Not Running',
      Icon: 'bi-x-circle',
      Title: 'Stop monitoring (application not running)',
    };
  }
  if (ApplicationIssues(App, Client).length) {
    return {
      State: 'issue',
      Label: 'Issue',
      Icon: 'bi-exclamation-triangle',
      Title: 'Stop monitoring (conditions not met)',
    };
  }
  return {
    State: 'healthy',
    Label: 'Monitored',
    Icon: 'bi-check-circle',
    Title: 'Stop monitoring',
  };
}

// --- Start, stop, force stop and restart ------------------------------------------

/**
 * Whether anything can be asked of this client's applications. One that says
 * nothing of it is older and would not know the request; one that cannot read its
 * applications at the moment leaves nothing to go by.
 */
export function CanControlApplications(Client: ClientView): boolean {
  const View = Client.RunningApplications;
  return !!Client.Online && !!View?.Capabilities?.Control && View.Status?.State === 'ok';
}

const FOR_RUNNING: ApplicationAction[] = ['restart', 'stop', 'force-stop'];

/** What can be asked of an application as it is now. */
export function ApplicationActions(App: RunningApplicationViewItem): ApplicationAction[] {
  return App.IsRunning === false ? ['start'] : FOR_RUNNING;
}

/**
 * The buttons an application's card offers. The ones there when it was asked for
 * stay until its answer is in, whatever the application does meanwhile. One that
 * cannot be carried out stays too, and says why.
 */
export function ApplicationControls(
  Client: ClientView,
  App: RunningApplicationViewItem,
  State: ControlState<ApplicationAction> = { Pending: null, Failed: null }
): ControlButton<ApplicationAction>[] {
  if (!CanControlApplications(Client)) return [];
  let Actions = ApplicationActions(App);
  if (State.Pending) Actions = State.Pending === 'start' ? ['start'] : FOR_RUNNING;
  return LayOutControls(Actions, State, App.Name, () => GetApplicationControlBlock(Client, App));
}

/** What is asked before it is done, or null for what needs no question. */
export function ApplicationControlQuestion(
  Client: ClientView,
  App: RunningApplicationViewItem,
  Action: ApplicationAction
): { Message: string; ConfirmLabel: string } | null {
  if (Action === 'start') return null;
  const { Verb } = CONTROL_WORDS[Action];
  const Count = Number(App.Count);
  const What = Count > 1 ? `all ${Count} instances of "${App.Name}"` : `"${App.Name}"`;
  const Parts = [`${Verb} ${What} on "${ControlledClientName(Client)}"?`];
  if (Action === 'restart' && Count > 1) Parts.push('Only one is started again.');
  if (Action === 'force-stop') Parts.push('Unsaved work in it is lost.');
  if (App.IsCritical) {
    Parts.push(
      `It is monitored, so ${Action === 'restart' ? 'restarting' : 'stopping'} it raises an alert.`
    );
  }
  return {
    Message: Parts.join(' '),
    ConfirmLabel: Action === 'force-stop' ? Verb : `${Verb} Application`,
  };
}

/** What the button says of an answer that is not a success. */
export function ApplicationControlProblem(
  Name: string,
  Action: ApplicationAction,
  Result: ApplicationControlResult
): Omit<ControlFailure<ApplicationAction>, 'Action'> {
  if (!Result.StillRunning) return { Reason: Result.Error || 'The client did not say why' };
  // The client says what it saw: that it may be asking something, or hangs.
  const Told = (Result.Error || `${Name} did not stop`).replace(/\.$/, '');
  const Restart = Action === 'restart' ? ' It was not restarted.' : '';
  return {
    Reason: `${Told}.${Restart} Force Stop closes it anyway.`,
    StillRunning: true,
  };
}

/** A monitored application's conditions table, one row per condition. */
export function ApplicationConditionRows(
  App: RunningApplicationViewItem,
  Client: ClientView
): ApplicationConditionRow[] {
  if (!App.IsCritical) return [];
  const Running = App.IsRunning !== false;
  const Can = Capable(Client);
  const Issues = ApplicationIssues(App, Client);
  const Failing = (Prefix: string) => Issues.find((Issue) => Issue.startsWith(Prefix)) ?? null;
  return [
    {
      Field: 'RequireRunning',
      Label: 'Is running',
      Value: YesNo(Running),
      Supported: true,
      Checked: true,
      Locked: true,
      Failing: Failing('Not running'),
    },
    {
      Field: 'RequireResponding',
      Label: 'Is responding',
      Value: Can.Responding ? (Running ? YesNo(App.Responding) : '-') : 'Unsupported',
      Supported: Can.Responding,
      Checked: App.RequireResponding !== false,
      Locked: false,
      Failing: Failing('Not responding'),
    },
    {
      Field: 'RequireForeground',
      Label: 'Is in foreground',
      Value: Can.Foreground
        ? Running && FocusKnown(Client)
          ? YesNo(!!App.IsForeground)
          : '-'
        : 'Unsupported',
      Supported: Can.Foreground,
      Checked: !!App.RequireForeground,
      Locked: false,
      Failing: Failing('Not in the foreground'),
    },
  ];
}

/**
 * Read a conditions table back into a request. Unsupported rows are left out
 * so their stored value survives: responding is on by default, and a client
 * that cannot detect hangs must not quietly switch it off.
 */
export function ApplicationConditionsPayload(
  Name: string,
  Ticks: Partial<Record<ApplicationConditionField, boolean>>
): Record<string, unknown> {
  const Payload: Record<string, unknown> = { Name };
  for (const Field of ['RequireResponding', 'RequireForeground'] as const) {
    if (typeof Ticks[Field] === 'boolean') Payload[Field] = Ticks[Field];
  }
  return Payload;
}
