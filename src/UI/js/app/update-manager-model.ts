// The Update Manager's decisions, apart from the DOM: which clients can take the
// selected release and why not, what each client row says, the client list as
// markup, and how to patch the list already on screen. Split out of
// update-manager.ts, which re-exports all of it.
import { Safe } from './utils';
import { FormatClientVersionLabel, UpdateManagerClientProgress } from './state';
import type { AppUpdateCriterion, ClientView, ScriptExecutionView } from '@showtrak/protocol';
import { ArrayOrEmpty, CompareLooseVersions } from '@showtrak/protocol/common';
import {
  IsManualUpdatePlatform,
  MANUAL_UPDATE_PLATFORM_MESSAGE,
} from '../../../common/client-platform';
import {
  IsClientVersionBefore,
  MINIMUM_CLIENT_VERSION,
  MINIMUM_CLIENT_VERSION_LABEL,
} from '../../../common/client-support';

export function FindClientExecutionForUpdate(UUID: string): ScriptExecutionView | null {
  if (!UpdateManagerClientProgress || !(UpdateManagerClientProgress instanceof Map)) return null;
  return UpdateManagerClientProgress.get(UUID) || null;
}

export function GetUpdateStatusClass(status: string) {
  const value = String(status || '').toLowerCase();
  if (value === 'online') return 'text-success';
  if (value === 'offline') return 'text-danger';
  return 'text-muted';
}

export function GetUpdateProgressPercent(Execution: ScriptExecutionView | null) {
  if (!Execution) return 0;
  if (Execution.Status === 'Completed') return 100;
  const raw = Number(Execution.Progress);
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

export function GetUpdateStatusText(Execution: ScriptExecutionView | null) {
  if (!Execution) return 'Ready to update';
  if (Execution.Status === 'Failed') return Execution.Error || Execution.StatusText || 'Failed';
  if (Execution.Status === 'Completed') return 'Updated';
  return Execution.StatusText || 'Pending';
}

export function NormalizeVersionToken(value: unknown) {
  return String(value || '')
    .trim()
    .replace(/^v/i, '')
    .toLowerCase();
}

export function ParseSemverTuple(value: unknown) {
  const match = String(value || '')
    .trim()
    // A pre-release suffix ("-beta.1") is allowed; only the core is compared.
    .match(/^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9a-z.-]+)?$/i);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function IsVersionAtLeast(value: unknown, minimumTuple: number[]) {
  const parsed = ParseSemverTuple(value);
  if (!parsed) return false;
  for (let i = 0; i < minimumTuple.length; i++) {
    const current = parsed[i] || 0;
    const minimum = minimumTuple[i] || 0;
    if (current > minimum) return true;
    if (current < minimum) return false;
  }
  // Exactly the minimum: a pre-release of it (3.4.0-rc1) came before it.
  return !/-/.test(String(value || '').trim());
}

export const MINIMUM_REMOTE_UPDATE_VERSION = [3, 4, 0];

/**
 * Why a client has to be updated by hand: it runs on a platform whose packages
 * cannot update themselves (Linux), or it predates remote updates (below
 * v3.4.0).
 */
export type ManualUpdateCause = 'platform' | 'version';

/** Whether a client can be sent the selected release, and why not. */
export interface UpdateEligibility {
  eligible: boolean;
  reason: string;
  /** Set when the client needs a manual update: the "Manual only" cases. */
  manual?: ManualUpdateCause;
}

export function IsClientEligibleForSelectedRelease(
  Client: ClientView,
  SelectedTag: string
): UpdateEligibility {
  if (!Client || !Client.UUID) {
    return { eligible: false, reason: 'Unknown client' };
  }
  if (!Client.Online) {
    return { eligible: false, reason: 'Offline' };
  }

  // Asked before the version: a Linux client below v3.4.0 is not one manual
  // update away from remote updates, as the version wording would suggest. A
  // client that reported no operating system is not held back by this (the
  // server's deploy applies the same rule, see main/registrars/updates).
  if (IsManualUpdatePlatform(Client.OperatingSystem)) {
    return { eligible: false, reason: 'Manual update required (Linux)', manual: 'platform' };
  }

  if (!IsVersionAtLeast(Client.Version, MINIMUM_REMOTE_UPDATE_VERSION)) {
    return { eligible: false, reason: 'Manual update required (< 3.4.0)', manual: 'version' };
  }

  const targetVersion = NormalizeVersionToken(SelectedTag);
  if (!targetVersion) {
    return { eligible: false, reason: 'Select a release' };
  }

  const clientVersion = NormalizeVersionToken(Client.Version);
  if (clientVersion && clientVersion === targetVersion) {
    return { eligible: false, reason: 'Already on selected version' };
  }

  return { eligible: true, reason: 'Ready to deploy' };
}

/** Whether the selected release would take a client back to an older version. */
export function IsClientNewerThanRelease(Client: ClientView, SelectedTag: string): boolean {
  if (!Client?.Version || !SelectedTag) return false;
  return CompareLooseVersions(Client.Version, SelectedTag) > 0;
}

/**
 * The clients ticked when a release is picked: every one it is an update for. A
 * newer one can be taken back to it (rolling back is a real operation), but only
 * by ticking it.
 */
export function ListDefaultUpdateTargets(
  Clients: readonly ClientView[],
  SelectedTag: string
): string[] {
  return Clients.filter(
    (Client) =>
      IsClientEligibleForSelectedRelease(Client, SelectedTag).eligible &&
      !IsClientNewerThanRelease(Client, SelectedTag)
  ).map((Client) => Client.UUID);
}

/** The row with a button of its own: it switches this server to Edit mode. */
export const EDIT_MODE_CRITERION = 'edit-mode';

/** How things are, as far as deploying the selected release goes. */
export interface DeployConditions {
  SelectedTag: string;
  /** The selected release is on this server, ready to be sent. */
  Downloaded: boolean;
  /** How many clients could be sent it, and how many of those are ticked. */
  EligibleCount: number;
  TargetCount: number;
  EditMode: boolean;
}

/**
 * What a deployment needs, as the rows with checkboxes above the button (the
 * same as an update of the server has, see main/update-criteria). It can start
 * once every one is met.
 */
export function BuildDeployCriteria(Conditions: DeployConditions): AppUpdateCriterion[] {
  const { SelectedTag, Downloaded, EligibleCount, TargetCount, EditMode } = Conditions;
  const Unsupported = IsClientVersionBefore(SelectedTag, MINIMUM_CLIENT_VERSION);

  let Clients = `${ClientCount(TargetCount)} will be updated.`;
  if (!EligibleCount) Clients = 'No connected client can be updated to this release.';
  else if (!TargetCount) Clients = 'Tick at least one client in the list below.';

  const Row = (Id: string, Label: string, Met: boolean, Detail = ''): AppUpdateCriterion => ({
    Id,
    Label,
    Met,
    ...(Detail ? { Detail } : {}),
  });
  return [
    Row(
      'downloaded',
      'Release downloaded',
      Downloaded,
      Downloaded ? '' : SelectedTag ? `Download ${SelectedTag} first.` : 'Select a release first.'
    ),
    // An older one would leave its clients outdated: all this server could still
    // do with them is update them again.
    Row(
      'supported',
      'Release supported by this server',
      !!SelectedTag && !Unsupported,
      Unsupported ? `Clients have to be on ${MINIMUM_CLIENT_VERSION_LABEL} or newer.` : ''
    ),
    Row('clients', 'Clients selected', TargetCount > 0, Clients),
    Row(
      EDIT_MODE_CRITERION,
      'Edit mode',
      EditMode,
      EditMode ? '' : 'An update restarts ShowTrak Client, so it cannot be sent during a show.'
    ),
  ];
}

export function GetUpdateVersionHint(
  Client: ClientView,
  SelectedTag: string,
  Eligibility: UpdateEligibility
) {
  if (!SelectedTag) {
    return {
      text: 'Select release',
      className: 'MUTED',
      title: 'Pick a release to evaluate update compatibility',
    };
  }

  if (!Client || !Client.Online) {
    return {
      text: 'Offline',
      className: 'MUTED',
      title: 'Client must be online to receive updates',
    };
  }

  const reason = String((Eligibility && Eligibility.reason) || '').trim();
  if (Eligibility && Eligibility.manual === 'platform') {
    return { text: 'Manual only', className: 'WARNING', title: MANUAL_UPDATE_PLATFORM_MESSAGE };
  }
  if (reason.includes('Manual update required')) {
    return {
      text: 'Manual only',
      className: 'WARNING',
      title: 'Client is below v3.4.0 and needs a manual update first',
    };
  }

  if (reason === 'Already on selected version') {
    return {
      text: 'Current',
      className: 'SUCCESS',
      title: 'Client already matches the selected release',
    };
  }

  if (Eligibility && Eligibility.eligible) {
    if (IsClientNewerThanRelease(Client, SelectedTag)) {
      return {
        text: 'Newer',
        className: 'MUTED',
        title: 'Client is newer than the selected release. Tick it to go back to that one.',
      };
    }
    return { text: 'Ready', className: 'INFO', title: 'Client can receive the selected release' };
  }

  return { text: reason || 'Unavailable', className: 'MUTED', title: reason || 'Not eligible' };
}

// Stands in for a row checkbox's `checked` attribute in a row's template, so a
// row whose only change is its tick is not redrawn (see PlanUpdateManagerListPatch).
const ROW_CHECKED_TOKEN = '\u0000CHECKED\u0000';

/** One client row: the template it is drawn from and whether it is ticked. */
export interface UpdateManagerRowModel {
  UUID: string;
  /** The row's markup with ROW_CHECKED_TOKEN where `checked` goes. */
  Template: string;
  Checked: boolean;
}

/** "1 client" / "3 clients". */
function ClientCount(Count: number): string {
  return `${Count} ${Count === 1 ? 'client' : 'clients'}`;
}

/**
 * One line of the "Manual Update Required" note: how many clients, and why.
 * The clients are not named here: each one's row already says "Manual only".
 */
function ManualUpdateLineHtml(Count: number, Text: (Count: number) => string): string {
  if (!Count) return '';
  return `<div class="UPDATE_MANAGER_WARNING_TEXT">${Safe(Text(Count))}</div>`;
}

/** Everything the client list shows, as markup, in display order. */
export interface UpdateManagerListModel {
  /** Markup shown in place of the rows when there are none. */
  EmptyHtml: string | null;
  /** The "Manual Update Required" note above the rows ('' when not needed). */
  WarningHtml: string;
  Rows: UpdateManagerRowModel[];
}

let NameCollator: Intl.Collator | null = null;

/** Markup of one row, ticked or not. */
export function UpdateManagerRowHtml(Row: UpdateManagerRowModel): string {
  return Row.Template.replace(ROW_CHECKED_TOKEN, Row.Checked ? 'checked' : '');
}

/**
 * The client list as markup: rows sorted by name, each row's template and
 * tick, and the manual-update warning. Pure apart from reading its arguments.
 */
export function BuildUpdateManagerListModel(
  ClientsIn: readonly ClientView[] | null | undefined,
  SelectedTag: string,
  SelectedClients: ReadonlySet<unknown>,
  FindExecution: (UUID: string) => ScriptExecutionView | null = FindClientExecutionForUpdate
): UpdateManagerListModel {
  const Clients = ArrayOrEmpty(ClientsIn).filter(Boolean);
  if (!Clients.length) {
    return {
      EmptyHtml: '<div class="text-muted small">No clients found.</div>',
      WarningHtml: '',
      Rows: [],
    };
  }

  // The sort key is worked out once per client rather than twice per
  // comparison; a collator compares exactly as localeCompare() does.
  if (!NameCollator) NameCollator = new Intl.Collator();
  const Collator = NameCollator;
  const Sorted = Clients.map((Client) => ({
    Client,
    Key: String(Client.Nickname || Client.Hostname || Client.UUID || '').toLowerCase(),
  })).sort((A, B) => Collator.compare(A.Key, B.Key));

  // Counted apart, so neither group is described by what is true of the other:
  // a Linux client is not an old one.
  let manualUpdateCount = 0;
  let manualPlatformCount = 0;
  const Rows: UpdateManagerRowModel[] = [];

  for (const { Client } of Sorted) {
    const UUID = Client.UUID;
    const Name = Safe(Client.Nickname || Client.Hostname || UUID);
    const Version = Safe(FormatClientVersionLabel(Client));
    const Online = !!Client.Online;
    const Execution = FindExecution(UUID);
    const Percent = GetUpdateProgressPercent(Execution);
    const Status = Online ? 'Online' : 'Offline';
    const eligibility = IsClientEligibleForSelectedRelease(Client, SelectedTag);
    const versionHint = GetUpdateVersionHint(Client, SelectedTag, eligibility);
    const IsSelectable = !!eligibility.eligible;
    const IsChecked = IsSelectable && SelectedClients.has(UUID);

    if (!IsSelectable && eligibility.manual === 'platform') {
      manualPlatformCount++;
    } else if (
      !IsSelectable &&
      String(eligibility.reason || '').includes('Manual update required')
    ) {
      manualUpdateCount++;
    }

    // An eligible online client with nothing running has nothing to report, so
    // it gets no status line at all rather than a "Ready to update" filler. A
    // client already on the selected release gets none either: its "Current"
    // pill says so.
    // An offline client says so once, in the status on the right: the hint pill
    // and status line would only repeat it.
    const AlreadyCurrent = eligibility.reason === 'Already on selected version';
    const StatusText = Safe(
      !Online
        ? ''
        : IsSelectable
          ? Online
            ? Execution
              ? GetUpdateStatusText(Execution)
              : ''
            : eligibility.reason
          : AlreadyCurrent
            ? ''
            : eligibility.reason
    );

    Rows.push({
      UUID: String(UUID),
      Checked: IsChecked,
      Template: `<div class="UPDATE_MANAGER_CLIENT_ITEM ${Online ? 'ONLINE' : 'OFFLINE'}" data-uuid="${Safe(UUID)}">
        <div class="UPDATE_MANAGER_CLIENT_HEADER">
          <div class="UPDATE_MANAGER_CLIENT_SELECT_WRAP">
            <input
              class="form-check-input UPDATE_MANAGER_CLIENT_SELECT"
              type="checkbox"
              data-uuid="${Safe(UUID)}"
              ${ROW_CHECKED_TOKEN}
              ${IsSelectable ? '' : 'disabled'}
            />
          </div>
          <div class="UPDATE_MANAGER_CLIENT_MAIN">
            <div class="UPDATE_MANAGER_CLIENT_NAME">${Name}</div>
            ${
              Online
                ? `<div class="UPDATE_MANAGER_CLIENT_META">
              <span class="UPDATE_MANAGER_CLIENT_HINT ${Safe(versionHint.className)}" title="${Safe(versionHint.title)}">${Safe(versionHint.text)}</span>
            </div>`
                : ''
            }
          </div>
          <div class="UPDATE_MANAGER_CLIENT_RIGHT">
            <div class="UPDATE_MANAGER_CLIENT_STATUS_ROW">
              <span class="UPDATE_MANAGER_CLIENT_VERSION">${Version}</span>
              <div class="UPDATE_MANAGER_CLIENT_STATUS ${GetUpdateStatusClass(Status)}">${Safe(Status)}</div>
            </div>
            <div class="progress UPDATE_MANAGER_CLIENT_PROGRESS">
              <div class="progress-bar ${Execution && Execution.Status === 'Failed' ? 'bg-danger' : 'bg-success'}" role="progressbar" style="width: ${Percent}%" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Percent}"></div>
            </div>
          </div>
        </div>
        ${StatusText ? `<div class="UPDATE_MANAGER_CLIENT_STATUS_TEXT">${StatusText}</div>` : ''}
      </div>`,
    });
  }

  let WarningHtml = '';
  if (manualUpdateCount > 0 || manualPlatformCount > 0) {
    WarningHtml = `<div class="UPDATE_MANAGER_WARNING">
        <div class="UPDATE_MANAGER_WARNING_TITLE">Manual Update Required</div>
        ${ManualUpdateLineHtml(
          manualUpdateCount,
          (Count) =>
            `${ClientCount(Count)} ${Count === 1 ? 'is' : 'are'} below v3.4.0 and cannot be updated remotely.`
        )}
        ${ManualUpdateLineHtml(
          manualPlatformCount,
          (Count) =>
            `${ClientCount(Count)} on Linux ${Count === 1 ? 'needs' : 'need'} the new package from showtrak.co.uk installed by hand.`
        )}
      </div>`;
  }

  return { EmptyHtml: null, WarningHtml, Rows };
}

/** What the list on screen was drawn from, so the next draw can patch it. */
export interface UpdateManagerRenderedList {
  /** The warning plus the row order: any change to it redraws the whole list. */
  LayoutKey: string;
  /** Each row's template, by UUID. */
  Templates: Map<string, string>;
}

/** The layout key of a model (see UpdateManagerRenderedList.LayoutKey). */
export function UpdateManagerLayoutKey(Model: UpdateManagerListModel): string {
  if (Model.EmptyHtml != null) return `empty\u0000${Model.EmptyHtml}`;
  return `${Model.WarningHtml}\u0000${Model.Rows.map((Row) => Row.UUID).join('\u0000')}`;
}

/** Record a drawn model, for the next PlanUpdateManagerListPatch. */
export function UpdateManagerRenderedFrom(
  Model: UpdateManagerListModel
): UpdateManagerRenderedList {
  return {
    LayoutKey: UpdateManagerLayoutKey(Model),
    Templates: new Map(Model.Rows.map((Row) => [Row.UUID, Row.Template])),
  };
}

/**
 * How to bring the drawn list up to the model: redraw it all (the first draw,
 * a client added, removed or moved by a rename, the warning changing), or
 * replace just the rows whose markup changed. A heartbeat that changes nothing
 * the list shows (vitals, uptime) changes nothing on screen.
 */
export function PlanUpdateManagerListPatch(
  Previous: UpdateManagerRenderedList | null,
  Model: UpdateManagerListModel
): { Full: true } | { Full: false; Changed: number[] } {
  if (!Previous || Previous.LayoutKey !== UpdateManagerLayoutKey(Model)) return { Full: true };
  const Changed: number[] = [];
  Model.Rows.forEach((Row, Index) => {
    if (Previous.Templates.get(Row.UUID) !== Row.Template) Changed.push(Index);
  });
  return { Full: false, Changed };
}
