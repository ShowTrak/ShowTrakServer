import { closeAllModals, closeModal, isModalOpen, openModal } from './lib/modal';
import { CancelConfirmation } from './lib/toasts';
import { buildModalHeader } from '@showtrak/protocol/ui/modal-header';
import { ClientInfoHelpPage, HELP_PAGES, SettingsHelpPage } from './lib/help-links';
import { OpenHelp } from './help';
import { GetActiveClientInfoTab, GetClientInfoKind } from './client-info-nav';
import { GetActiveSettingsTab } from './settings-nav';
import { Config, PendingAdoption, ScriptList, CompactMode } from './state';
import { SetCompactMode, SetViewMode } from './mode';
import { ParseViewMode } from './lib/list-view';
import { OpenClientInfo } from './client-info-modal';
import {
  OpenMonitoringTargetHistory,
  OpenDummyClientHistory,
  OpenFreeKioskTerminalHistory,
} from './monitoring';
import { Safe } from './utils';
import { ConfirmationDialog, Notify, ShowExecutionToastIfActive, Wait } from './selection-init';
import { ClearTagPicker } from './tag-picker';
import type { ClientView, ShowFileOpenOutcome, ShowFileUpgrade } from '@showtrak/protocol';

// The former Update Manager and Group Manager god-sections now live in their own
// modules; re-export them so existing `./modals` importers keep working.
export * from './group-manager';
export * from './update-manager';

export async function ExecuteScript(
  Script: string | null,
  Targets: string[],
  _ResetList?: unknown
) {
  const ScriptTarget = ScriptList.find((s) => s.ID === Script);
  if (!ScriptTarget) return Notify('Script not found.', 'error');
  await window.API.ExecuteScript(Script, Targets, true);
  ShowExecutionToastIfActive();
}

// Trigger an integrated client event (declared by an integrated client) on the
// given targets. Mirrors ExecuteScript but uses the integrated event protocol.
export async function TriggerIntegratedEvent(EventID: string, Targets: string[]) {
  await window.API.TriggerIntegratedEvent(EventID, Targets);
  ShowExecutionToastIfActive('Integrated Events');
}

// Build the shared header (title, help and close) for the simpler single-panel modals.
// Titles that change at runtime keep their id via `titleId` so the existing
// `$('#id').text(...)` calls still update them. Run once at boot: the modals'
// placeholder divs are static markup, and every open path runs after this.
export function InitSimpleModalHeaders() {
  const dismiss = (ModalID: string) => () => closeModal(ModalID);
  const build = (PlaceholderID: string, opts: Parameters<typeof buildModalHeader>[0]) =>
    $('#' + PlaceholderID)
      .empty()
      .append(buildModalHeader(opts).$el);

  build('SHORTCUTS_HEADER', {
    title: 'Keyboard Shortcuts',
    onClose: dismiss('SHOWTRAK_MODAL_SHORTCUTS'),
  });
  build('ABOUT_HEADER', { title: 'About', onClose: dismiss('SHOWTRAK_MODAL_ABOUT') });
  build('APP_UPDATE_HEADER', {
    title: 'Software Update',
    onHelp: () => void OpenHelp(HELP_PAGES.ServerUpdate),
    onClose: dismiss('SHOWTRAK_MODAL_APP_UPDATE'),
  });
  build('GROUP_MANAGER_HEADER', {
    title: 'Group Manager',
    onHelp: () => void OpenHelp(HELP_PAGES.GroupManager),
    onClose: dismiss('SHOWTRAK_MODAL_GROUPMANAGER'),
  });
  build('UPDATE_MANAGER_HEADER', {
    title: 'Update Manager',
    onHelp: () => void OpenHelp(HELP_PAGES.UpdateManager),
    onClose: dismiss('SHOWTRAK_MODAL_UPDATE_MANAGER'),
  });
  build('SETTINGS_HEADER', {
    title: 'ShowTrak Preferences',
    // The section for the tab that is open.
    onHelp: () => void OpenHelp(SettingsHelpPage(GetActiveSettingsTab())),
    onClose: dismiss('SHOWTRAK_MODAL_SETTINGS'),
  });
  build('FOG_TASK_HEADER', {
    title: 'Schedule FOG Task',
    onHelp: () => void OpenHelp(HELP_PAGES.FogTask),
    onClose: dismiss('SHOWTRAK_MODAL_FOG_TASK'),
  });
  build('EXECUTIONQUEUE_HEADER', {
    title: 'Executing Scripts',
    onClose: dismiss('SHOWTRAK_MODEL_EXECUTIONQUEUE'),
  });
  build('CLIENT_REPLACE_HEADER', {
    title: 'Replace Client',
    titleId: 'CLIENT_REPLACE_MODAL_TITLE',
    onHelp: () => void OpenHelp(HELP_PAGES.ReplaceClient),
    onClose: dismiss('SHOWTRAK_MODAL_CLIENT_REPLACE'),
  });
  build('CLIENT_INFO_HEADER', {
    title: 'Client Info',
    titleId: 'CLIENT_INFO_TITLE',
    onHelp: () => void OpenHelp(ClientInfoHelpPage(GetClientInfoKind(), GetActiveClientInfoTab())),
    onClose: dismiss('SHOWTRAK_CLIENT_INFO'),
  });
  build('GROUP_CREATION_HEADER', {
    title: 'Create New Group',
    onHelp: () => void OpenHelp(HELP_PAGES.GroupCreation),
    onClose: dismiss('SHOWTRAK_MODAL_GROUPCREATION'),
  });
  build('UNASSIGNED_CLIENT_CREATION_HEADER', {
    title: 'Create Unassigned Clients',
    onHelp: () => void OpenHelp(HELP_PAGES.UnassignedClients),
    onClose: dismiss('SHOWTRAK_MODAL_UNASSIGNED_CLIENT_CREATION'),
  });
  build('DUMMY_CLIENT_HEADER', {
    title: 'Add Dummy Client',
    titleId: 'SHOWTRAK_MODAL_DUMMY_CLIENT_Label',
    onHelp: () => void OpenHelp(HELP_PAGES.DummyClient),
    onClose: dismiss('SHOWTRAK_MODAL_DUMMY_CLIENT'),
  });
  build('FREEKIOSK_TERMINAL_HEADER', {
    title: 'Add FreeKiosk Terminal',
    titleId: 'SHOWTRAK_MODAL_FREEKIOSK_TERMINAL_Label',
    onHelp: () => void OpenHelp(HELP_PAGES.FreeKioskTerminal),
    onClose: dismiss('SHOWTRAK_MODAL_FREEKIOSK_TERMINAL'),
  });
  build('IDENTITY_EXPORT_HEADER', {
    title: 'Export Server Identity',
    titleId: 'IDENTITY_EXPORT_TITLE',
    onHelp: () => void OpenHelp(HELP_PAGES.IdentityExport),
    onClose: dismiss('SHOWTRAK_MODAL_IDENTITY_EXPORT'),
  });
  // Closing only closes: an import waiting for a restart is discarded by its
  // own button (Discard Import), never by this one.
  build('IDENTITY_IMPORT_HEADER', {
    title: 'Import Server Identity',
    titleId: 'IDENTITY_IMPORT_TITLE',
    onHelp: () => void OpenHelp(HELP_PAGES.IdentityImport),
    onClose: dismiss('SHOWTRAK_MODAL_IDENTITY_IMPORT'),
  });

  // No-Show, Upgrade and Migrate are intentionally left out: they are static-backdrop
  // prompts that must be answered, and the shared title bar reads as a
  // dismissible/manageable panel, so they keep their plain centred titles.
}

// Called by the bootstrap orchestrator in main.ts, never at import time.
export function InitModals() {
  InitSimpleModalHeaders();

  window.API.OSCBulkAction(async (Type, Targets, Args = null) => {
    if (Type == 'ExecuteScript') return await ExecuteScript(Args, Targets);
    if (Type == 'WOL') {
      window.API.WakeOnLan(Targets);
      ShowExecutionToastIfActive();
      return;
    }
    if (Type == 'InternalScript') return;
    // SDK control API: open the view modal for a client, monitor, dummy or
    // FreeKiosk terminal. The entity type rides in Args (set by
    // ControlService.OpenClientModal); each type has its own renderer view.
    // Missing/unknown Args defaults to a client for backward compatibility with
    // older callers.
    if (Type == 'OpenClientModal') {
      const Id = Array.isArray(Targets) ? Targets[0] : null;
      if (!Id) return;
      if (Args === 'monitor') return await OpenMonitoringTargetHistory(Number(Id));
      if (Args === 'dummy') return await OpenDummyClientHistory(String(Id));
      if (Args === 'freekiosk') return await OpenFreeKioskTerminalHistory(String(Id));
      return await OpenClientInfo(String(Id));
    }
    // SDK control API: dismiss whatever is open. Like OpenClientModal this only
    // reaches the desktop window; the web namespace suppresses both types.
    if (Type == 'CloseModals') return closeAllModals();
    // SDK control API: drive the client-list layout (persisted, like the UI).
    // SetViewMode names grid / compact / list; the compact pair predates it.
    if (Type == 'SetViewMode') {
      const Mode = ParseViewMode(Args);
      return Mode ? SetViewMode(Mode, { persist: true }) : undefined;
    }
    if (Type == 'SetCompactView') return SetCompactMode(!!Args, { persist: true });
    if (Type == 'ToggleCompactView') return SetCompactMode(!CompactMode, { persist: true });
  });
}

// The longest a close is waited for (Bootstrap's fade is about 300 ms).
const MODAL_HIDE_WAIT_MS = 700;

/**
 * Close every modal and any confirmation waiting in one, and resolve once they
 * have finished closing. It waits for Bootstrap's 'hidden' event rather than a
 * fixed 300 ms: a modal reopened while its own close was still finishing would
 * otherwise get that late event and reset what it had just opened. That event
 * comes only once the backdrop has faded too, when the modal itself is already
 * gone. Resolves at once when nothing was open.
 */
export async function CloseAllModals() {
  CancelConfirmation();
  const Closing = Array.from(document.querySelectorAll<HTMLElement>('.modal')).filter(
    (El) => El.style.display === 'block' || isModalOpen(El.id)
  );
  const Hidden = Closing.map(
    (El) => new Promise<void>((resolve) => $(El).one('hidden.bs.modal', () => resolve()))
  );
  closeAllModals();
  // Forget which entity the tag picker was editing; a tag push arriving after
  // the editor closed would otherwise redraw chips into a hidden modal.
  ClearTagPicker();
  if (Hidden.length) await Promise.race([Promise.all(Hidden), Wait(MODAL_HIDE_WAIT_MS)]);
}

export function FormatDependencyVersion(Version: unknown) {
  const RawVersion = Version ? String(Version) : '';
  const SemverMatch = RawVersion.match(/(\d+)\.(\d+)/);
  if (SemverMatch) return `${SemverMatch[1]}.${SemverMatch[2]}`;
  return RawVersion.replace(/^[~^<>=\s]+/, '') || '-';
}

export function RenderAboutDependencyList(Dependencies: unknown[] = []) {
  const Group = $('<div class="SHOWTRAK_ABOUT_DEPENDENCY_GROUP"></div>');

  if (!Dependencies.length) {
    Group.append($('<div class="text-muted"></div>').text('None'));
    return Group;
  }

  for (const Dependency of Dependencies) {
    const Entry: { name?: unknown; version?: unknown } =
      Dependency && typeof Dependency === 'object'
        ? (Dependency as { name?: unknown; version?: unknown })
        : {};
    const Name = Entry.name ? String(Entry.name) : 'unknown';
    const Version = FormatDependencyVersion(Entry.version);
    const Item = $('<div class="SHOWTRAK_ABOUT_DEPENDENCY_ITEM"></div>');
    const PackageLink = $(
      '<button type="button" class="btn btn-link p-0 SHOWTRAK_ABOUT_DEPENDENCY_LINK"></button>'
    )
      .text(Name)
      .attr('data-package-name', Name);

    Item.append($('<span class="SHOWTRAK_ABOUT_DEPENDENCY_NAME"></span>').append(PackageLink));
    Item.append($('<span class="SHOWTRAK_ABOUT_DEPENDENCY_VERSION"></span>').text(Version));
    Group.append(Item);
  }

  return Group;
}

export async function OpenAboutModal() {
  await CloseAllModals();
  try {
    const Version = Config && Config.Application ? Config.Application.Version : null;
    $('#SHOWTRAK_ABOUT_VERSION').text(Version ? `Version ${Version}` : '');
  } catch {
    $('#SHOWTRAK_ABOUT_VERSION').text('');
  }

  const DependenciesContainer = $('#SHOWTRAK_ABOUT_DEPENDENCIES');
  const DependenciesCount = $('#SHOWTRAK_ABOUT_DEPENDENCY_COUNT');
  DependenciesContainer.empty().text('Loading dependencies...');
  DependenciesCount.text('');

  try {
    const [Err, Payload] = await window.API.GetProjectDependencies();
    if (Err) throw new Error(Err);

    const RuntimeDependencies =
      Payload && Array.isArray(Payload.dependencies) ? Payload.dependencies : [];

    DependenciesContainer.empty();
    DependenciesContainer.append(RenderAboutDependencyList(RuntimeDependencies));
    DependenciesCount.text(`${RuntimeDependencies.length} total`);
  } catch {
    DependenciesContainer.empty().text('Failed to load dependencies.');
    DependenciesCount.text('Unavailable');
  }

  const LicenseText = $('#SHOWTRAK_ABOUT_LICENSE');
  const LicenseToggle = $('#SHOWTRAK_ABOUT_LICENSE_TOGGLE');
  LicenseText.addClass('d-none').text('Loading licence...');
  LicenseToggle.text('Show full licence');
  LicenseToggle.off('click').on('click', () => {
    const Hidden = LicenseText.hasClass('d-none');
    LicenseText.toggleClass('d-none', !Hidden);
    LicenseToggle.text(Hidden ? 'Hide full licence' : 'Show full licence');
  });

  try {
    const [Err, Payload] = await window.API.GetLicense();
    if (Err) throw new Error(Err);

    const License = Payload && typeof Payload.license === 'string' ? Payload.license : '';
    if (!License.trim()) throw new Error('Empty licence');

    LicenseText.text(License);
  } catch {
    LicenseText.text('Failed to load the licence text.');
  }

  openModal('SHOWTRAK_MODAL_ABOUT');
}

// Longer than any field waits before it saves what was typed.
const EDIT_SETTLE_MS = 700;
// The windows that ask for a show file hold no edits.
const SHOW_FILE_PROMPTS =
  ':not(#SHOWTRAK_MODAL_NO_SHOW):not(#SHOWTRAK_MODAL_MIGRATE):not(#SHOWTRAK_MODAL_UPGRADE_SHOW)';

// Another show is about to be opened: let an editor that is open finish saving, so
// that what was just typed is in the show it was typed for.
async function SettleOpenEdits(): Promise<void> {
  if (!document.querySelector(`.modal.show${SHOW_FILE_PROMPTS}`)) return;
  const Focused = document.activeElement;
  if (Focused instanceof HTMLElement) Focused.blur();
  await Wait(EDIT_SETTLE_MS);
}

export async function OpenShow() {
  console.log('Opening ShowTrak file');
  await SettleOpenEdits();
  const [Err, Outcome] = await window.API.OpenShow();
  if (Err) {
    if (/cancelled by user/i.test(String(Err))) return;
    await Notify(String(Err), 'error');
    return;
  }
  if (Outcome && Outcome.Status === 'UpgradeRequired') {
    await PromptShowFileUpgrade(Outcome.Upgrade);
    return;
  }
  await Notify('Opened show file.', 'success');
}

// Open the show file the operating system asked for (double-clicked, or Open
// With). Main asks before it replaces the open show. Calls run one after
// another, as the start-up check and a ShowOpenRequested push can overlap.
// Resolves to the outcome, or null when nothing was opened; an upgrade is left
// to the caller to put to the operator.
let RequestedShowQueue: Promise<unknown> = Promise.resolve();
export function OpenRequestedShow(): Promise<ShowFileOpenOutcome | null> {
  const Run = RequestedShowQueue.then(async () => {
    await SettleOpenEdits();
    const [Err, Outcome] = await window.API.OpenRequestedShow();
    if (Err) {
      if (!/cancelled by user/i.test(String(Err))) await Notify(String(Err), 'error');
      return null;
    }
    if (Outcome && Outcome.Status === 'Opened') {
      closeModal('SHOWTRAK_MODAL_NO_SHOW');
      closeModal('SHOWTRAK_MODAL_MIGRATE');
      closeModal('SHOWTRAK_MODAL_MISSING_SHOW');
      closeModal('SHOWTRAK_MODAL_UPGRADE_SHOW');
      await Notify(`Opened ${GetShowFileDisplayName(Outcome.FilePath)}.`, 'success');
    }
    return Outcome || null;
  });
  RequestedShowQueue = Run.catch(() => null);
  return Run;
}

// The empty state: no show file is open, so ask for one.
function OpenNoShowPrompt() {
  openModal('SHOWTRAK_MODAL_NO_SHOW');
}

// Ask what the open show needs an answer on, at start-up and again whenever an
// answer leaves things as they were: its file is not there, there is no show
// file, or an older version saved it. Resolves with the question up.
export async function CheckOpenShow(): Promise<void> {
  const [, File] = (await window.API.EnsureShowFileExists()) || [];
  if (File && File.Missing) {
    $('#MISSING_SHOW_MESSAGE').text(`The show file could not be found at ${File.FilePath}.`);
    openModal('SHOWTRAK_MODAL_MISSING_SHOW');
    return;
  }
  closeModal('SHOWTRAK_MODAL_MISSING_SHOW');
  if (!(await window.API.GetCurrentShowFile())) {
    if (await window.API.HasUnsavedShowData()) openModal('SHOWTRAK_MODAL_MIGRATE');
    else OpenNoShowPrompt();
    return;
  }
  const [, Upgrade] = (await window.API.CheckShowFileUpgrade()) || [];
  if (Upgrade) void PromptShowFileUpgrade(Upgrade, { IsOpenShow: true });
}

// The answers to "Show File Not Found". The show carries on as it is until one
// of them settles it.
export function WireMissingShowPrompt() {
  const Answer = (ID: string, Do: () => Promise<unknown>) =>
    $(ID).on('click', async () => {
      await Do();
      await CheckOpenShow();
    });
  Answer('#MISSING_SHOW_RETRY', async () => {
    const [, File] = (await window.API.EnsureShowFileExists()) || [];
    if (File && File.Missing) await Notify('The show file is still not there.', 'error');
  });
  Answer('#MISSING_SHOW_FIND', OpenShow);
  Answer('#MISSING_SHOW_SAVE_AS', SaveShowAs);
  Answer('#MISSING_SHOW_EMPTY', async () => {
    const Confirmed = await ConfirmationDialog(
      'Start empty? The show that is running now is cleared, with any changes its file does not have.',
      { ConfirmLabel: 'Start Empty' }
    );
    if (!Confirmed) return;
    const [Err] = await window.API.StartEmptyShow();
    if (Err) await Notify(String(Err), 'error');
  });
}

// Ask the operator whether to upgrade a show file an older ShowTrak Server
// saved. Accepting backs the original up and upgrades it. Creating a new show
// file leaves it untouched, as does Cancel, which carries on with the open show.
// IsOpenShow: it is the show left open last session, so there is no other to
// carry on with and no Cancel. Resolves once they answer.
export async function PromptShowFileUpgrade(
  Upgrade: ShowFileUpgrade,
  { IsOpenShow = false }: { IsOpenShow?: boolean } = {}
): Promise<void> {
  const SavedWith = Upgrade.FileVersion
    ? `ShowTrak Server v${Upgrade.FileVersion}`
    : 'an earlier version of ShowTrak Server';
  const ClosesShow = !IsOpenShow && !!(await window.API.GetCurrentShowFile());
  $('#UPGRADE_SHOW_MESSAGE').text(
    `${Upgrade.FileName} was last saved with ${SavedWith}. Opening it in v${Upgrade.CurrentVersion} ` +
      'upgrades the file, and older versions may not be able to open it afterwards.' +
      (ClosesShow ? ' It takes the place of the show that is running now.' : '')
  );
  closeModal('SHOWTRAK_MODAL_NO_SHOW');
  closeModal('SHOWTRAK_MODAL_MISSING_SHOW');
  $('#UPGRADE_SHOW_CANCEL').toggleClass('d-none', IsOpenShow);
  openModal('SHOWTRAK_MODAL_UPGRADE_SHOW');

  const Buttons = $('#UPGRADE_SHOW_ACCEPT, #UPGRADE_SHOW_DECLINE, #UPGRADE_SHOW_CANCEL');
  return new Promise((resolve) => {
    // Do answers whether the question is settled; if not it stays up.
    const Answer = async (Do: () => Promise<boolean>) => {
      Buttons.prop('disabled', true);
      const Settled = await Do().finally(() => Buttons.prop('disabled', false));
      if (!Settled) return;
      Buttons.off('click.showUpgrade');
      closeModal('SHOWTRAK_MODAL_UPGRADE_SHOW');
      await CheckOpenShow();
      resolve();
    };
    const Resolve = async (Accept: boolean) => {
      const [Err] = await window.API.ResolveShowFileUpgrade(Accept);
      if (!Err) {
        if (Accept) {
          await Notify(`Backed up ${Upgrade.FileName} and opened the show.`, 'success');
        }
        return true;
      }
      if (!/cancelled by user/i.test(String(Err))) await Notify(String(Err), 'error');
      // Still waiting on an answer (the backup failed, say): let them retry.
      const [, StillPending] = await window.API.CheckShowFileUpgrade();
      return !StillPending;
    };
    const On = (ID: string, Do: () => Promise<boolean>) =>
      $(ID).on('click.showUpgrade', () => void Answer(Do));
    Buttons.off('click.showUpgrade');
    On('#UPGRADE_SHOW_ACCEPT', () => Resolve(true));
    On('#UPGRADE_SHOW_DECLINE', async () => {
      // The open show stays until there is a new one to take its place. Last
      // session's older show is let go first: it is not to be saved.
      if (IsOpenShow && !(await Resolve(false))) return false;
      return (await CreateNewShowFile()) || IsOpenShow;
    });
    On('#UPGRADE_SHOW_CANCEL', () => Resolve(false));
  });
}

// Create a new show file, choosing where it is saved first. False when the
// operator cancelled the location prompt (nothing has changed) or it failed.
export async function CreateNewShowFile(): Promise<boolean> {
  await SettleOpenEdits();
  const [Err] = await window.API.NewShow();
  if (Err) {
    if (!/cancelled by user/i.test(String(Err))) await Notify(String(Err), 'error');
    return false;
  }
  await Notify('Created new show file.', 'success');
  return true;
}

// Derive a display name from a .ShowTrak path: basename without the extension.
export function GetShowFileDisplayName(Path: unknown) {
  if (!Path) return '';
  const Base = String(Path).split(/[\\/]/).pop() || '';
  return Base.replace(/\.showtrak$/i, '');
}

// Show the currently open file name in the navbar (empty when none is open).
export function RenderShowFileName(Path: unknown) {
  $('#APPLICATION_NAVBAR_FILE').text(GetShowFileDisplayName(Path));
}

// The banner under the title bar while the open show file is read-only.
export function RenderReadOnlyBanner(FileName: string | null) {
  $('#READ_ONLY_BANNER_FILE').text(GetShowFileDisplayName(FileName));
  $('#READ_ONLY_BANNER').toggleClass('d-none', !FileName);
  document.body.classList.toggle('show-file-read-only', !!FileName);
}

export async function SaveShow() {
  console.log('Saving ShowTrak file');
  const [Err] = await window.API.SaveShow();
  if (Err) {
    if (/cancelled by user/i.test(String(Err))) return;
    await Notify(String(Err), 'error');
    return;
  }
  await Notify('Saved show file.', 'success');
}

export async function SaveShowAs() {
  console.log('Saving ShowTrak file');
  const [Err] = await window.API.SaveShowAs();
  if (Err) {
    if (/cancelled by user/i.test(String(Err))) return;
    await Notify(String(Err), 'error');
    return;
  }
  await Notify('Saved show file.', 'success');
}

export async function NewShow() {
  const Confirmed = await ConfirmationDialog(
    'Create a new show file? You choose where to save it, then the current working data is cleared.',
    { ConfirmLabel: 'New Show File' }
  );
  if (!Confirmed) return;
  await CreateNewShowFile();
}

export async function OpenClientReplacementModal(Client: ClientView) {
  if (!Client || !Client.UUID) return;
  const currentUUID = String(Client.UUID);
  const currentName = Client.Nickname || Client.Hostname || currentUUID;
  const candidates = (Array.isArray(PendingAdoption) ? PendingAdoption : []).filter(
    (Device) => Device && Device.UUID && String(Device.UUID) !== currentUUID
  );

  $('#CLIENT_REPLACE_MODAL_TITLE').text(`Replace ${currentName}`);

  if (!candidates.length) {
    $('#CLIENT_REPLACE_LIST').html(`
      <div class="rounded-3 p-3 bg-ghost text-muted text-center">
        No devices are pending adoption.
      </div>
    `);
  } else {
    let html = '';
    for (const Device of candidates) {
      const Name = Device.Hostname || 'Unknown Host';
      const IP = Device.IP || 'Unknown IP';
      const ReplacementUUID = String(Device.UUID);
      html += `
        <div class="SHOWTRAK_CLIENT_PENDING_ADOPTION rounded-3 d-flex justify-content-between align-items-center p-3">
          <div class="text-start">
            <h6 class="mb-1">${Safe(Name)}</h6>
            <small class="text-sm text-light">${Safe(IP)}</small>
          </div>
          <button
            type="button"
            class="btn btn-sm btn-warning SHOWTRAK_BTN_ROUNDED REPLACE_CLIENT_BTN"
            data-current-uuid="${Safe(currentUUID)}"
            data-replacement-uuid="${Safe(ReplacementUUID)}"
          >
            Replace
          </button>
        </div>
      `;
    }
    $('#CLIENT_REPLACE_LIST').html(html);
  }

  $('#CLIENT_REPLACE_LIST')
    .off('click.replace', '.REPLACE_CLIENT_BTN')
    .on('click.replace', '.REPLACE_CLIENT_BTN', async function () {
      const CurrentUUID = String($(this).attr('data-current-uuid') || '').trim();
      const ReplacementUUID = String($(this).attr('data-replacement-uuid') || '').trim();
      if (!CurrentUUID || !ReplacementUUID) return;

      const [, FogLink] = await window.API.GetFogHostLink(CurrentUUID);
      if (FogLink) {
        const Confirmed = await ConfirmationDialog(
          `${currentName} is linked to the FOG host ${FogLink.FogHostName || FogLink.FogHostID}. ` +
            'That is the old machine, so the link is removed. Link the new machine to its own FOG host afterwards.',
          { ConfirmLabel: 'Replace Client' }
        );
        if (!Confirmed) return;
      }

      $('#CLIENT_REPLACE_LIST .REPLACE_CLIENT_BTN').prop('disabled', true);
      const [Err] = await window.API.ReplaceClient(CurrentUUID, ReplacementUUID);
      if (Err) {
        await Notify(String(Err), 'error');
        $('#CLIENT_REPLACE_LIST .REPLACE_CLIENT_BTN').prop('disabled', false);
        return;
      }

      await CloseAllModals();
      await Notify('Client replaced successfully.', 'success');
    });

  await CloseAllModals();
  openModal('SHOWTRAK_MODAL_CLIENT_REPLACE');
}

export async function AdoptDevice(UUID: string) {
  await window.API.AdoptDevice(UUID);
}
