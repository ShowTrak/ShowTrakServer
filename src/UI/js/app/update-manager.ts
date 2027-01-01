// Update Manager modal (renderer). Extracted verbatim from modals.ts.
//
// Owns the remote client-update flow: release/version eligibility, selection,
// download + deploy orchestration, and the live progress/status rendering. The
// single former call to modals' CloseAllModals is inlined here as
// closeAllModals()+Wait so this module has no back-reference into modals. The
// decisions behind the flow (eligibility, the client list's markup and how to
// patch it) are in update-manager-model.
import { closeAllModals, openModal } from './lib/modal';
import { BuildCriteriaHtml } from '@showtrak/protocol/ui/app-updates';
import { ErrorMessage, HandleNonFatalError, Safe } from './utils';
import { CriticalConfirmationDialog, Notify, Wait } from './selection-init';
import {
  GetReleaseOptionLabel,
  IsPrereleaseTag,
  IsReleaseOptionSelectable,
  PickDefaultReleaseTag,
} from './lib/update-release-options';
import {
  AppMode,
  UpdateManagerClientProgress,
  UpdateManagerDownloadInProgress,
  UpdateManagerReleaseOptions,
  UpdateManagerReleaseStatus,
  UpdateManagerRunning,
  UpdateManagerSelectedClients,
  UpdateManagerSelectedReleaseTag,
  __LastClients,
  setUpdateManagerClientProgress,
  setUpdateManagerDownloadInProgress,
  setUpdateManagerReleaseOptions,
  setUpdateManagerReleaseStatus,
  setUpdateManagerRunning,
  setUpdateManagerSelectedClients,
  setUpdateManagerSelectedReleaseTag,
} from './state';
import type { ClientView, ScriptExecutionView } from '@showtrak/protocol';
import {
  BuildDeployCriteria,
  BuildUpdateManagerListModel,
  EDIT_MODE_CRITERION,
  IsClientEligibleForSelectedRelease,
  ListDefaultUpdateTargets,
  PlanUpdateManagerListPatch,
  UpdateManagerRenderedFrom,
  UpdateManagerRowHtml,
} from './update-manager-model';
import type { UpdateManagerRenderedList } from './update-manager-model';

// The script name the server gives a client-update execution. Its progress is
// shown per client in the Update Manager, never in the script executions panel.
export const UPDATE_EXECUTION_SCRIPT_NAME = 'Updating Client Software';

// Re-exported so everything this module exported before still resolves from it
// (and from modals).
export {
  FindClientExecutionForUpdate,
  GetUpdateStatusClass,
  GetUpdateProgressPercent,
  GetUpdateStatusText,
  NormalizeVersionToken,
  ParseSemverTuple,
  IsVersionAtLeast,
  MINIMUM_REMOTE_UPDATE_VERSION,
  IsClientEligibleForSelectedRelease,
  IsClientNewerThanRelease,
  ListDefaultUpdateTargets,
  GetUpdateVersionHint,
  UpdateManagerRowHtml,
  BuildDeployCriteria,
  BuildUpdateManagerListModel,
  UpdateManagerLayoutKey,
  UpdateManagerRenderedFrom,
  PlanUpdateManagerListPatch,
} from './update-manager-model';
export type {
  ManualUpdateCause,
  UpdateEligibility,
  UpdateManagerRowModel,
  UpdateManagerListModel,
  UpdateManagerRenderedList,
} from './update-manager-model';

export function ResetUpdateManagerClientSelectionDefaults() {
  const selectedTag = GetSelectedUpdateManagerReleaseTag();
  const Clients = Array.isArray(__LastClients) ? __LastClients : [];
  setUpdateManagerSelectedClients(new Set(ListDefaultUpdateTargets(Clients, selectedTag)));
}

export function GetSelectedUpdateManagerDeployTargets() {
  const selectedTag = GetSelectedUpdateManagerReleaseTag();
  const selectedSet =
    UpdateManagerSelectedClients instanceof Set
      ? UpdateManagerSelectedClients
      : new Set(UpdateManagerSelectedClients || []);

  const Clients = Array.isArray(__LastClients) ? __LastClients : [];
  const targets: string[] = [];

  for (const Client of Clients) {
    if (!Client || !Client.UUID) continue;
    if (!selectedSet.has(Client.UUID)) continue;
    const eligibility = IsClientEligibleForSelectedRelease(Client, selectedTag);
    if (!eligibility.eligible) continue;
    targets.push(Client.UUID);
  }

  return targets;
}

export function SetUpdateManagerDownloadProgress(Percent = 0, Message = '') {
  const safePercent = Math.max(0, Math.min(100, Math.round(Number(Percent) || 0)));
  $('#UPDATE_MANAGER_DOWNLOAD_PROGRESS_WRAPPER').removeClass('d-none');
  $('#UPDATE_MANAGER_DOWNLOAD_PROGRESS_BAR')
    .css('width', `${safePercent}%`)
    .attr('aria-valuenow', safePercent);
  $('#UPDATE_MANAGER_DOWNLOAD_PROGRESS_TEXT').text(Message || `Downloading... ${safePercent}%`);
}

export function GetSelectedUpdateManagerReleaseTag() {
  return String($('#UPDATE_MANAGER_RELEASE_SELECT').val() || '').trim();
}

/** Whether the release picked in the list is the one downloaded and ready to deploy. */
function IsSelectedReleaseDownloaded(selectedTag: string): boolean {
  return !!(
    selectedTag &&
    UpdateManagerReleaseStatus &&
    UpdateManagerReleaseStatus.Ready &&
    String(UpdateManagerReleaseStatus.ReleaseVersion || '') === selectedTag
  );
}

function RenderPrereleaseFlag(selectedTag: string) {
  // Flag a pre-release selection, so nobody deploys one without noticing.
  const options = Array.isArray(UpdateManagerReleaseOptions) ? UpdateManagerReleaseOptions : [];
  $('#UPDATE_MANAGER_PRERELEASE_FLAG').toggleClass(
    'd-none',
    !(selectedTag && IsPrereleaseTag(options, selectedTag))
  );
}

// The update channel the release picker was last drawn for.
let PickerChannel: string | null = null;

export function RenderUpdateManagerReleaseOptions() {
  const $select = $('#UPDATE_MANAGER_RELEASE_SELECT');
  if (!$select.length) return;

  const options = Array.isArray(UpdateManagerReleaseOptions) ? UpdateManagerReleaseOptions : [];
  const downloadedTag =
    UpdateManagerReleaseStatus && UpdateManagerReleaseStatus.ReleaseVersion
      ? String(UpdateManagerReleaseStatus.ReleaseVersion)
      : '';

  // Pre-releases are listed either way, but on the Stable channel they are
  // disabled: the server would refuse them (see UpdateManager:DeployRelease).
  let html = '';
  for (const item of options) {
    const tag = String(item && item.tag ? item.tag : '').trim();
    if (!tag) continue;
    const disabled = IsReleaseOptionSelectable(item) ? '' : ' disabled';
    html += `<option value="${Safe(tag)}"${disabled}>${Safe(GetReleaseOptionLabel(item, downloadedTag))}</option>`;
  }

  $select.html(html);

  // After a channel switch the earlier selection (and download) no longer
  // reflect the operator's intent: default to the new channel's newest release.
  const channel =
    UpdateManagerReleaseStatus && UpdateManagerReleaseStatus.Channel
      ? UpdateManagerReleaseStatus.Channel
      : 'stable';
  const channelChanged = PickerChannel !== null && PickerChannel !== channel;
  PickerChannel = channel;
  const targetTag = PickDefaultReleaseTag(
    options,
    channelChanged ? '' : UpdateManagerSelectedReleaseTag || '',
    channelChanged ? '' : downloadedTag
  );
  if (targetTag) {
    $select.val(targetTag);
    setUpdateManagerSelectedReleaseTag(String($select.val() || targetTag));
  }

  // The release picked may have changed, and with it which button belongs here.
  ApplyUpdateManagerButtonLocks();
}

export async function RefreshUpdateManagerReleaseOptions() {
  const [Err, List] = await window.API.GetUpdateManagerReleases();
  if (Err) {
    $('#UPDATE_MANAGER_STATUS').text(String(Err));
    return;
  }

  setUpdateManagerReleaseOptions(Array.isArray(List) ? List : []);
  RenderUpdateManagerReleaseOptions();
}

// The checklist as last drawn. Download progress and every redraw of the client
// list come through here, and a click on its button must not land on a row that
// was just replaced by the same one.
let DrawnCriteriaHtml: string | null = null;

/** Draw what a deployment needs above the button, and say whether all of it is met. */
function RenderDeployCriteria(SelectedTag: string, Downloaded: boolean): boolean {
  const Clients = Array.isArray(__LastClients) ? __LastClients : [];
  const Criteria = BuildDeployCriteria({
    SelectedTag,
    Downloaded,
    EligibleCount: Clients.filter(
      (Client) => IsClientEligibleForSelectedRelease(Client, SelectedTag).eligible
    ).length,
    TargetCount: GetSelectedUpdateManagerDeployTargets().length,
    EditMode: AppMode === 'EDIT',
  });
  const Html = BuildCriteriaHtml(Criteria, {
    [EDIT_MODE_CRITERION]: { Label: 'Switch to Edit Mode', Run: SwitchToEditMode },
  });
  if (Html !== DrawnCriteriaHtml) {
    $('#UPDATE_MANAGER_CRITERIA').html(Html);
    DrawnCriteriaHtml = Html;
  }
  return Criteria.every((Criterion) => Criterion.Met);
}

// The mode's own push (see InitMode) then ticks the row.
async function SwitchToEditMode() {
  try {
    await window.API.SetMode('EDIT');
  } catch (Err) {
    HandleNonFatalError('UpdateManager:SwitchToEditMode', Err);
  }
}

export function ApplyUpdateManagerButtonLocks() {
  const selectedTag = GetSelectedUpdateManagerReleaseTag();
  setUpdateManagerSelectedReleaseTag(selectedTag);
  const HasReadyBuild = IsSelectedReleaseDownloaded(selectedTag);
  const CriteriaMet = RenderDeployCriteria(selectedTag, HasReadyBuild);
  const Busy = UpdateManagerDownloadInProgress || UpdateManagerRunning;

  // One button at a time: download the release picked, or deploy it once it is here.
  $('#UPDATE_MANAGER_DOWNLOAD_LATEST').toggleClass('d-none', HasReadyBuild).prop('disabled', Busy);
  $('#UPDATE_MANAGER_DEPLOY_ALL')
    .toggleClass('d-none', !HasReadyBuild)
    .prop('disabled', Busy || !CriteriaMet);
  RenderPrereleaseFlag(selectedTag);
}

// The list as last drawn into #UPDATE_MANAGER_CLIENT_LIST, and when.
let RenderedList: UpdateManagerRenderedList | null = null;
let LastListRenderAt = 0;
let ListRenderTimer: ReturnType<typeof setTimeout> | null = null;

// Live updates (every client heartbeat, every execution push) redraw the open
// list at most this often. Each used to sort and rebuild every row, so with N
// clients heartbeating each second the list was rebuilt N times a second, and
// a click landing between mousedown and mouseup on a just-replaced checkbox
// was lost.
export const UPDATE_MANAGER_LIVE_RENDER_INTERVAL_MS = 1000;

/**
 * Redraw the client list for a live change. Coalesced: the first call after a
 * quiet spell draws on the next tick, later ones at most once per
 * UPDATE_MANAGER_LIVE_RENDER_INTERVAL_MS, and only rows whose markup changed
 * are touched. A redraw that must land at once (opening the modal, picking a
 * release) uses RenderUpdateManagerClientListNow.
 */
export function RenderUpdateManagerClientList() {
  if (ListRenderTimer) return;
  const Delay = Math.max(0, LastListRenderAt + UPDATE_MANAGER_LIVE_RENDER_INTERVAL_MS - Date.now());
  ListRenderTimer = setTimeout(() => {
    ListRenderTimer = null;
    // Closed in the meantime: the next opening draws it fresh.
    if (!$('#SHOWTRAK_MODAL_UPDATE_MANAGER').hasClass('show')) return;
    RenderUpdateManagerClientListNow();
  }, Delay);
}

/** Draw the client list now, replacing only the rows that changed. */
export function RenderUpdateManagerClientListNow() {
  const $list = $('#UPDATE_MANAGER_CLIENT_LIST');
  if (!$list.length) return;
  const List = $list[0] as HTMLElement;
  LastListRenderAt = Date.now();

  if (!(UpdateManagerSelectedClients instanceof Set)) {
    setUpdateManagerSelectedClients(new Set(UpdateManagerSelectedClients || []));
  }
  const Model = BuildUpdateManagerListModel(
    __LastClients,
    GetSelectedUpdateManagerReleaseTag(),
    UpdateManagerSelectedClients
  );

  const Plan = PlanUpdateManagerListPatch(RenderedList, Model);
  const RowOffset = Model.WarningHtml ? 1 : 0;
  // A patch addresses rows by position, so the list on screen must still be
  // the one recorded; anything else is redrawn rather than patched blind.
  const DrawnIntact =
    !Plan.Full &&
    List.childElementCount === Model.Rows.length + RowOffset &&
    Model.Rows.every(
      (Row, Index) => List.children[Index + RowOffset]?.getAttribute('data-uuid') === Row.UUID
    );

  if (Plan.Full || !DrawnIntact) {
    List.innerHTML =
      Model.EmptyHtml != null
        ? Model.EmptyHtml
        : Model.WarningHtml + Model.Rows.map(UpdateManagerRowHtml).join('');
  } else {
    for (const Index of Plan.Changed) {
      const El = List.children[Index + RowOffset];
      if (El) El.outerHTML = UpdateManagerRowHtml(Model.Rows[Index]!);
    }
    // Ticks are synced in place rather than by redrawing the row, which would
    // take focus off a checkbox just clicked.
    Model.Rows.forEach((Row, Index) => {
      const Box = List.children[Index + RowOffset]?.querySelector<HTMLInputElement>(
        '.UPDATE_MANAGER_CLIENT_SELECT'
      );
      if (Box && Box.checked !== Row.Checked) Box.checked = Row.Checked;
    });
  }

  RenderedList = UpdateManagerRenderedFrom(Model);
  // A client that went offline is no longer one to deploy to.
  ApplyUpdateManagerButtonLocks();
}

export function UpdateManagerHandleExecutions(Executions: ScriptExecutionView[] = []) {
  if (!(UpdateManagerClientProgress instanceof Map)) {
    setUpdateManagerClientProgress(new Map());
  }

  UpdateManagerClientProgress.clear();

  for (const Execution of Executions) {
    if (!Execution || !Execution.Client || !Execution.Script) continue;
    if (String(Execution.Script.Name || '') !== UPDATE_EXECUTION_SCRIPT_NAME) continue;
    if (!Execution.Client.UUID) continue;
    UpdateManagerClientProgress.set(Execution.Client.UUID, Execution);
  }

  if ($('#SHOWTRAK_MODAL_UPDATE_MANAGER').hasClass('show')) {
    RenderUpdateManagerClientList();
  }
}

export async function RefreshUpdateManagerStatus() {
  const [Err, Status] = await window.API.GetUpdateManagerStatus();
  if (Err) {
    $('#UPDATE_MANAGER_RELEASE').text('Release: unavailable');
    $('#UPDATE_MANAGER_STATUS').text(String(Err));
    ApplyUpdateManagerButtonLocks();
    return;
  }

  setUpdateManagerReleaseStatus(Status || null);
  const Version = Status && Status.ReleaseVersion ? Status.ReleaseVersion : 'none downloaded';

  $('#UPDATE_MANAGER_RELEASE').text(`Release: ${Version}`);
  $('#UPDATE_MANAGER_STATUS').text(
    Status && Status.ReleaseVersion
      ? ''
      : 'No cached release yet. Run update to download the latest release.'
  );

  if (!UpdateManagerDownloadInProgress) {
    if (Status && Status.Ready) {
      $('#UPDATE_MANAGER_DOWNLOAD_PROGRESS_WRAPPER').addClass('d-none');
    } else {
      SetUpdateManagerDownloadProgress(0, 'No downloaded build yet');
    }
  }

  ApplyUpdateManagerButtonLocks();
}

export async function RunUpdateManagerDownloadLatest() {
  if (UpdateManagerDownloadInProgress || UpdateManagerRunning) return;

  const selectedTag = GetSelectedUpdateManagerReleaseTag();
  if (!selectedTag) {
    await Notify('Select a release first.', 'error');
    return;
  }

  setUpdateManagerDownloadInProgress(true);
  ApplyUpdateManagerButtonLocks();
  SetUpdateManagerDownloadProgress(0, `Preparing download for ${selectedTag}...`);
  $('#UPDATE_MANAGER_STATUS').text(`Downloading ${selectedTag} to ShowTrakServer...`);

  try {
    const [Err, Result] = await window.API.DownloadUpdateManagerRelease(selectedTag);
    if (Err || !Result) {
      await Notify(String(Err), 'error');
      $('#UPDATE_MANAGER_STATUS').text(String(Err));
      return;
    }

    SetUpdateManagerDownloadProgress(100, `Downloaded ${Result.ReleaseVersion}`);
    await Notify(`Downloaded build ${Result.ReleaseVersion}.`, 'success');
    await RefreshUpdateManagerStatus();
    await RefreshUpdateManagerReleaseOptions();
  } catch (Err) {
    const Message = ErrorMessage(Err);
    $('#UPDATE_MANAGER_STATUS').text(Message);
    await Notify(Message, 'error');
  } finally {
    setUpdateManagerDownloadInProgress(false);
    ApplyUpdateManagerButtonLocks();
  }
}

export async function RunUpdateManagerDeployAll() {
  if (UpdateManagerRunning) return;

  const selectedTag = GetSelectedUpdateManagerReleaseTag();
  if (!selectedTag) {
    await Notify('Select a release to deploy.', 'error');
    return;
  }

  const SelectedTargets = GetSelectedUpdateManagerDeployTargets();
  if (SelectedTargets.length === 0) {
    await Notify('Select at least one eligible online client.', 'error');
    return;
  }

  // Always asked first: it restarts every one of them. (A pre-release the server also
  // refuses without this, and refuses outright on the Stable channel.)
  const options = Array.isArray(UpdateManagerReleaseOptions) ? UpdateManagerReleaseOptions : [];
  const IsPrerelease =
    IsPrereleaseTag(options, selectedTag) ||
    !!(
      UpdateManagerReleaseStatus &&
      UpdateManagerReleaseStatus.Prerelease &&
      String(UpdateManagerReleaseStatus.ReleaseVersion) === selectedTag
    );
  const Count = `${SelectedTargets.length} client${SelectedTargets.length === 1 ? '' : 's'}`;
  const Confirmed = await CriticalConfirmationDialog({
    title: IsPrerelease ? 'Deploy a pre-release?' : `Update ${Count}?`,
    message: IsPrerelease
      ? `${selectedTag} is a pre-release build of ShowTrak Client. It has not had the testing a full release gets. Deploy it to ${Count}?`
      : `ShowTrak Client ${selectedTag} is installed on ${Count}, and ShowTrak Client restarts on each of them.`,
    items: SelectedTargets.map((UUID) => {
      const Client = (Array.isArray(__LastClients) ? __LastClients : []).find(
        (Entry: ClientView) => Entry.UUID === UUID
      );
      return (Client && (Client.Nickname || Client.Hostname)) || UUID;
    }),
    confirmLabel: IsPrerelease ? 'Deploy Pre-release' : 'Deploy Release',
  });
  if (!Confirmed) return;

  setUpdateManagerRunning(true);
  ApplyUpdateManagerButtonLocks();
  $('#UPDATE_MANAGER_STATUS').text(`Deploying ${selectedTag} to online clients...`);

  try {
    const [Err, Result] = await window.API.DeployUpdateManagerRelease(
      selectedTag,
      SelectedTargets,
      IsPrerelease
    );
    if (Err || !Result) {
      await Notify(String(Err), 'error');
      $('#UPDATE_MANAGER_STATUS').text(String(Err));
      return;
    }

    await Notify(`Update sent to ${Result.TargetCount} online clients.`, 'success');
    $('#UPDATE_MANAGER_STATUS').text(
      `Updating ${Result.TargetCount} online clients to ${Result.ReleaseVersion}.`
    );
    RenderUpdateManagerClientListNow();
  } catch (Err) {
    const Message = ErrorMessage(Err);
    $('#UPDATE_MANAGER_STATUS').text(Message);
    await Notify(Message, 'error');
  } finally {
    setUpdateManagerRunning(false);
    ApplyUpdateManagerButtonLocks();
  }
}

export async function OpenUpdateManagerModal() {
  closeAllModals();
  await Wait(300);
  await RefreshUpdateManagerStatus();
  await RefreshUpdateManagerReleaseOptions();
  ResetUpdateManagerClientSelectionDefaults();
  // Drawn from scratch: a patch against the list from an earlier opening could
  // miss whatever changed while it was closed.
  RenderedList = null;
  RenderUpdateManagerClientListNow();

  $('#UPDATE_MANAGER_REFRESH')
    .off('click')
    .on('click', async () => {
      await RefreshUpdateManagerStatus();
      RenderUpdateManagerClientListNow();
    });

  $('#UPDATE_MANAGER_DOWNLOAD_LATEST')
    .off('click')
    .on('click', async () => {
      await RunUpdateManagerDownloadLatest();
    });

  $('#UPDATE_MANAGER_DEPLOY_ALL')
    .off('click')
    .on('click', async () => {
      await RunUpdateManagerDeployAll();
    });

  $('#UPDATE_MANAGER_CRITERIA')
    .off('click')
    .on('click', `[data-criterion="${EDIT_MODE_CRITERION}"]`, () => void SwitchToEditMode());

  $('#UPDATE_MANAGER_RELEASE_SELECT')
    .off('change')
    .on('change', function () {
      setUpdateManagerSelectedReleaseTag(String($(this).val() || '').trim());
      ResetUpdateManagerClientSelectionDefaults();
      RenderUpdateManagerClientListNow();
    });

  $('#UPDATE_MANAGER_CLIENT_LIST')
    .off('change', '.UPDATE_MANAGER_CLIENT_SELECT')
    .on('change', '.UPDATE_MANAGER_CLIENT_SELECT', function () {
      const uuid = String($(this).attr('data-uuid') || '').trim();
      if (!uuid) return;
      if (!(UpdateManagerSelectedClients instanceof Set)) {
        setUpdateManagerSelectedClients(new Set(UpdateManagerSelectedClients || []));
      }
      if ($(this).is(':checked')) {
        UpdateManagerSelectedClients.add(uuid);
      } else {
        UpdateManagerSelectedClients.delete(uuid);
      }
      ApplyUpdateManagerButtonLocks();
    });

  ApplyUpdateManagerButtonLocks();

  openModal('SHOWTRAK_MODAL_UPDATE_MANAGER');
}
