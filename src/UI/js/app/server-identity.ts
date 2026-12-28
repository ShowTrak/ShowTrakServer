// Export and import of the server's identity (save menu), for moving a show to
// a replacement server machine. The work is main's (registrars/identity.ts);
// this is the two dialogs. Export says what the file is and how to look after
// it. Import shows what a chosen file is and what importing it does, then
// offers the restart an import needs. A file reaches Import from the menu's
// picker, or by being opened from the operating system (double-clicked): that
// starts ShowTrak Server if it is not running and comes straight here.
import { closeAllModals, closeModal, isModalOpen, onceHidden, openModal } from './lib/modal';
import { ConfirmationDialog, Notify } from './lib/toasts';
import { AllClients } from './state';
import type { ServerIdentityFileInfo } from '@showtrak/protocol';

const EXPORT_MODAL = 'SHOWTRAK_MODAL_IDENTITY_EXPORT';
const IMPORT_MODAL = 'SHOWTRAK_MODAL_IDENTITY_IMPORT';

const Cancelled = (Err: unknown): boolean => /cancelled by user/i.test(String(Err));

function ShowError(ID: string, Message: string | null): void {
  const Box = document.getElementById(ID);
  if (!Box) return;
  Box.textContent = Message || '';
  Box.classList.toggle('d-none', !Message);
}

function SetBusy(ID: string, Busy: boolean): void {
  const Button = document.getElementById(ID) as HTMLButtonElement | null;
  if (Button) Button.disabled = Busy;
}

async function OfferRestart(): Promise<void> {
  const Now = await ConfirmationDialog(
    'The imported identity takes effect when ShowTrak Server restarts. Clients reconnect on their own afterwards. Restart now?',
    { ConfirmLabel: 'Restart Now' }
  );
  if (Now) {
    await window.API.RestartForServerIdentity();
    return;
  }
  await Notify('The imported identity will be used after the next restart.', 'info');
}

// --- Export -------------------------------------------------------------------

export async function OpenServerIdentityExport(): Promise<void> {
  const State = await window.API.GetServerIdentityState();
  if (State && State.PendingImportFingerprint) {
    // Nothing to export until the import has taken effect: say so where the
    // way out is.
    await OpenServerIdentityImport();
    return;
  }
  ShowError('IDENTITY_EXPORT_ERROR', null);
  $('#IDENTITY_EXPORT_FINGERPRINT').text(State ? State.Fingerprint : '');
  $('#IDENTITY_EXPORT_ENCRYPTION').text(
    State && State.ClientEncryption
      ? `The Client Encryption setting (${State.ClientEncryption}) goes with it, and is applied on the machine that imports the file.`
      : ''
  );
  openModal(EXPORT_MODAL);
}

async function RunExport(): Promise<void> {
  ShowError('IDENTITY_EXPORT_ERROR', null);
  SetBusy('IDENTITY_EXPORT_GO', true);
  try {
    const [Err] = await window.API.ExportServerIdentity();
    if (Err) {
      // Backing out of the file picker returns to the dialog as it was.
      if (!Cancelled(Err)) ShowError('IDENTITY_EXPORT_ERROR', String(Err));
      return;
    }
    closeModal(EXPORT_MODAL);
    await Notify('Exported the server identity. Keep the file safe.', 'success');
  } finally {
    SetBusy('IDENTITY_EXPORT_GO', false);
  }
}

// --- Import -------------------------------------------------------------------

// Which of the import dialog's two faces is showing.
let ImportPending = false;

function ShowImportPane(Pending: boolean): void {
  ImportPending = Pending;
  $('#IDENTITY_IMPORT_FILE_PANE').toggleClass('d-none', Pending);
  $('#IDENTITY_IMPORT_PENDING_PANE').toggleClass('d-none', !Pending);
  $('#IDENTITY_IMPORT_GO').text(Pending ? 'Restart Now' : 'Import');
  $('#IDENTITY_IMPORT_CANCEL').text(Pending ? 'Discard Import' : 'Cancel');
}

function DescribeFile(Info: ServerIdentityFileInfo): void {
  const When = new Date(Info.ExportedAt);
  const Date_ = Number.isNaN(When.getTime()) ? '' : When.toLocaleString();
  const Clients = `${Info.ClientKeyCount} client ${Info.ClientKeyCount === 1 ? 'key' : 'keys'}`;
  $('#IDENTITY_IMPORT_FILE_NAME').text(Info.FileName);
  $('#IDENTITY_IMPORT_FILE_ABOUT').text(
    [
      Info.ExportedFrom ? `From ${Info.ExportedFrom}` : '',
      Date_,
      Info.ServerVersion ? `ShowTrak Server ${Info.ServerVersion}` : '',
      Clients,
      Info.ClientEncryption ? `Client Encryption ${Info.ClientEncryption}` : '',
    ]
      .filter(Boolean)
      .join(' - ')
  );
  $('#IDENTITY_IMPORT_FINGERPRINT').text(Info.Fingerprint);
  // The Client Encryption setting comes with the identity: said only when
  // importing would change it.
  const Encryption =
    Info.ClientEncryption && Info.ClientEncryption !== Info.CurrentClientEncryption
      ? ` Client Encryption will be set to ${Info.ClientEncryption}, as it was on the server the file came from${
          Info.CurrentClientEncryption ? ` (it is ${Info.CurrentClientEncryption} here now)` : ''
        }.`
      : '';
  $('#IDENTITY_IMPORT_NOTE').text(
    (Info.IsCurrent
      ? 'This is the identity this server already has. Importing it changes nothing but the record of client keys, and the SDK API key and switch and the paired ShowTrak Remote devices if they are in the file.'
      : "Importing replaces this server's own identity with the one in the file, after a restart. Clients adopted by this server as it is now will refuse it until they are factory reset. If the SDK API key is in the file, it replaces the one here, and integrations have to use it. If paired ShowTrak Remote devices are in the file, they replace the ones here. The identity being replaced is kept in the Storage folder. Do not run the old and the new server at the same time.") +
      Encryption
  );
}

/**
 * What to say when the identity is about to be imported without the show it
 * goes with, or null. The identity brings its clients here, and a client that
 * is not in the open show is released from adoption when it connects.
 */
export function MissingShowWarning(
  Info: Pick<ServerIdentityFileInfo, 'IsCurrent'>,
  ShowOpen: boolean,
  ClientCount: number
): string | null {
  if (Info.IsCurrent || (ShowOpen && ClientCount > 0)) return null;
  return (
    `${ShowOpen ? 'The open show has no clients in it.' : 'No show file is open.'} ` +
    "Open the old server's show file before importing: until it is open, clients that connect are released from adoption."
  );
}

// Show the import dialog for a file main has read and is holding.
async function ShowChosenFile(Info: ServerIdentityFileInfo): Promise<void> {
  const ShowOpen = !!(await window.API.GetCurrentShowFile());
  const Warning = MissingShowWarning(Info, ShowOpen, AllClients.length);
  ShowError('IDENTITY_IMPORT_ERROR', null);
  $('#IDENTITY_IMPORT_SHOW_WARNING')
    .text(Warning || '')
    .toggleClass('d-none', !Warning);
  DescribeFile(Info);
  ShowImportPane(false);
  openModal(IMPORT_MODAL);
}

// An import already waiting for a restart is shown instead of anything else:
// true when it was.
async function ShowPendingImport(): Promise<boolean> {
  const State = await window.API.GetServerIdentityState();
  if (!State || !State.PendingImportFingerprint) return false;
  ShowError('IDENTITY_IMPORT_ERROR', null);
  $('#IDENTITY_IMPORT_PENDING_FINGERPRINT').text(State.PendingImportFingerprint);
  ShowImportPane(true);
  openModal(IMPORT_MODAL);
  return true;
}

/** Save menu > Import Server Identity: choose a file, then the dialog. */
export async function OpenServerIdentityImport(): Promise<void> {
  if (await ShowPendingImport()) return;
  // The file first: there is nothing to say or ask until one is chosen.
  const [Err, Info] = await window.API.PickServerIdentityImport();
  if (Err || !Info) {
    if (Err && !Cancelled(Err)) await Notify(String(Err), 'error');
    return;
  }
  await ShowChosenFile(Info);
}

// What ShowTrak asks when there is no show it can go on with. Each has to be
// answered, and which show is open matters to an import, so they come first.
const SHOW_PROMPTS = [
  'SHOWTRAK_MODAL_NO_SHOW',
  'SHOWTRAK_MODAL_MIGRATE',
  'SHOWTRAK_MODAL_UPGRADE_SHOW',
];

// Resolves once none of them is up. Answering one can bring up the next.
async function ShowPromptsAnswered(): Promise<void> {
  for (;;) {
    const Prompt = SHOW_PROMPTS.find(isModalOpen);
    if (!Prompt) return;
    $('#NO_SHOW_MESSAGE').text(
      "Open the old server's show file first. Importing the server identity comes next."
    );
    await new Promise<void>((Answered) => onceHidden(Prompt, Answered));
  }
}

// Counts the files opened from the operating system: only the latest is shown.
let RequestedFiles = 0;

/**
 * An identity file opened from the operating system: straight to the dialog
 * with that file chosen, once a show is open. Called at start-up (the file may
 * be what started the app) and whenever main says one has arrived. Does nothing
 * when none is waiting.
 */
export async function OpenRequestedServerIdentityImport(): Promise<void> {
  const [Err, Info] = await window.API.TakeRequestedServerIdentityImport();
  if (Err) {
    await Notify(String(Err), 'error');
    return;
  }
  if (!Info) return;
  const Request = ++RequestedFiles;
  await ShowPromptsAnswered();
  if (Request !== RequestedFiles) return;
  // Whatever else is open gives way: the operator has just asked for this.
  closeAllModals();
  // Replacing an import that is waiting is a choice to make knowingly, so the
  // one waiting is shown; discarding it is one button away.
  if (await ShowPendingImport()) {
    await Notify(
      'An imported identity is already waiting for a restart. Discard it first to import another.',
      'info'
    );
    return;
  }
  await ShowChosenFile(Info);
}

async function RunImport(): Promise<void> {
  if (ImportPending) {
    closeModal(IMPORT_MODAL);
    await window.API.RestartForServerIdentity();
    return;
  }
  ShowError('IDENTITY_IMPORT_ERROR', null);
  SetBusy('IDENTITY_IMPORT_GO', true);
  try {
    const [Err] = await window.API.ImportServerIdentity();
    if (Err) {
      ShowError('IDENTITY_IMPORT_ERROR', String(Err));
      return;
    }
    closeModal(IMPORT_MODAL);
    await OfferRestart();
  } finally {
    SetBusy('IDENTITY_IMPORT_GO', false);
  }
}

async function CancelImport(): Promise<void> {
  closeModal(IMPORT_MODAL);
  const WasPending = ImportPending;
  const [Err] = await window.API.CancelServerIdentityImport();
  if (Err) {
    await Notify(String(Err), 'error');
    return;
  }
  if (WasPending) await Notify('The imported identity was discarded.', 'info');
}

/** Wire the save menu entries and the two dialogs. Does it once, however often it is called. */
let Wired = false;
export function InitServerIdentity(): void {
  if (Wired) return;
  Wired = true;
  $('#SHOWTRAK_MODEL_CORE_IDENTITY_EXPORT').on('click', () => void OpenServerIdentityExport());
  $('#SHOWTRAK_MODEL_CORE_IDENTITY_IMPORT').on('click', () => void OpenServerIdentityImport());
  $('#IDENTITY_EXPORT_GO').on('click', () => void RunExport());
  $('#IDENTITY_IMPORT_GO').on('click', () => void RunImport());
  $('#IDENTITY_IMPORT_CANCEL').on('click', () => void CancelImport());
  window.API.OnServerIdentityImportRequested(() => void OpenRequestedServerIdentityImport());
}
