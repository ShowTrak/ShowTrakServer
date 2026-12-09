// Export and import of the server's identity (File menu), for moving a show to
// a replacement server machine. The work is main's (registrars/identity.ts);
// this is the two dialogs: one asks for a passphrase to protect the exported
// file, the other shows what a chosen file is, asks for its passphrase, and
// then offers the restart that an import needs.
import { closeModal, openModal } from './lib/modal';
import { ConfirmationDialog, Notify } from './lib/toasts';
import type { ServerIdentityFileInfo } from '@showtrak/protocol';

const EXPORT_MODAL = 'SHOWTRAK_MODAL_IDENTITY_EXPORT';
const IMPORT_MODAL = 'SHOWTRAK_MODAL_IDENTITY_IMPORT';
const MIN_PASSPHRASE_LENGTH = 8;

const Cancelled = (Err: unknown): boolean => /cancelled by user/i.test(String(Err));

function Field(ID: string): HTMLInputElement | null {
  return document.getElementById(ID) as HTMLInputElement | null;
}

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

// A passphrase is not left sitting in a hidden dialog.
function ClearPassphrases(): void {
  for (const ID of [
    'IDENTITY_EXPORT_PASSPHRASE',
    'IDENTITY_EXPORT_CONFIRM',
    'IDENTITY_IMPORT_PASSPHRASE',
  ]) {
    const Input = Field(ID);
    if (Input) Input.value = '';
  }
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
  ClearPassphrases();
  ShowError('IDENTITY_EXPORT_ERROR', null);
  $('#IDENTITY_EXPORT_FINGERPRINT').text(State ? State.Fingerprint : '');
  openModal(EXPORT_MODAL);
}

async function RunExport(): Promise<void> {
  const Passphrase = Field('IDENTITY_EXPORT_PASSPHRASE')?.value || '';
  const Repeat = Field('IDENTITY_EXPORT_CONFIRM')?.value || '';
  if (Passphrase.length < MIN_PASSPHRASE_LENGTH) {
    ShowError(
      'IDENTITY_EXPORT_ERROR',
      `The passphrase needs at least ${MIN_PASSPHRASE_LENGTH} characters.`
    );
    return;
  }
  if (Passphrase !== Repeat) {
    ShowError('IDENTITY_EXPORT_ERROR', 'The two passphrases are not the same.');
    return;
  }
  ShowError('IDENTITY_EXPORT_ERROR', null);
  SetBusy('IDENTITY_EXPORT_GO', true);
  try {
    const [Err, Result] = await window.API.ExportServerIdentity(Passphrase);
    if (Err) {
      // Backing out of the file picker returns to the dialog as it was.
      if (!Cancelled(Err)) ShowError('IDENTITY_EXPORT_ERROR', String(Err));
      return;
    }
    ClearPassphrases();
    closeModal(EXPORT_MODAL);
    await Notify(
      Result && Result.FilePath
        ? 'Exported the server identity. Keep the file and its passphrase safe.'
        : 'Exported the server identity.',
      'success'
    );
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
    ]
      .filter(Boolean)
      .join(' - ')
  );
  $('#IDENTITY_IMPORT_FINGERPRINT').text(Info.Fingerprint);
  $('#IDENTITY_IMPORT_NOTE').text(
    Info.IsCurrent
      ? 'This is the identity this server already has. Importing it changes nothing but the record of client keys.'
      : "Importing replaces this server's own identity with the one in the file, after a restart. Clients adopted by this server as it is now will need their encryption reset or to be adopted again. The identity being replaced is kept in the Storage folder. Do not run the old and the new server at the same time."
  );
}

export async function OpenServerIdentityImport(): Promise<void> {
  ClearPassphrases();
  ShowError('IDENTITY_IMPORT_ERROR', null);
  const State = await window.API.GetServerIdentityState();
  if (State && State.PendingImportFingerprint) {
    $('#IDENTITY_IMPORT_PENDING_FINGERPRINT').text(State.PendingImportFingerprint);
    ShowImportPane(true);
    openModal(IMPORT_MODAL);
    return;
  }
  // The file first: there is nothing to say or ask until one is chosen.
  const [Err, Info] = await window.API.PickServerIdentityImport();
  if (Err || !Info) {
    if (Err && !Cancelled(Err)) await Notify(String(Err), 'error');
    return;
  }
  DescribeFile(Info);
  ShowImportPane(false);
  openModal(IMPORT_MODAL);
  setTimeout(() => Field('IDENTITY_IMPORT_PASSPHRASE')?.focus(), 300);
}

async function RunImport(): Promise<void> {
  if (ImportPending) {
    closeModal(IMPORT_MODAL);
    await window.API.RestartForServerIdentity();
    return;
  }
  const Passphrase = Field('IDENTITY_IMPORT_PASSPHRASE')?.value || '';
  if (!Passphrase) {
    ShowError('IDENTITY_IMPORT_ERROR', 'Enter the passphrase this file was exported with.');
    return;
  }
  ShowError('IDENTITY_IMPORT_ERROR', null);
  SetBusy('IDENTITY_IMPORT_GO', true);
  try {
    const [Err] = await window.API.ImportServerIdentity(Passphrase);
    if (Err) {
      ShowError('IDENTITY_IMPORT_ERROR', String(Err));
      const Input = Field('IDENTITY_IMPORT_PASSPHRASE');
      if (Input) {
        Input.value = '';
        Input.focus();
      }
      return;
    }
    ClearPassphrases();
    closeModal(IMPORT_MODAL);
    await OfferRestart();
  } finally {
    SetBusy('IDENTITY_IMPORT_GO', false);
  }
}

async function CancelImport(): Promise<void> {
  closeModal(IMPORT_MODAL);
  ClearPassphrases();
  const WasPending = ImportPending;
  const [Err] = await window.API.CancelServerIdentityImport();
  if (Err) {
    await Notify(String(Err), 'error');
    return;
  }
  if (WasPending) await Notify('The imported identity was discarded.', 'info');
}

/** Wire the File menu entries and the two dialogs. Does it once, however often it is called. */
let Wired = false;
export function InitServerIdentity(): void {
  if (Wired) return;
  Wired = true;
  $('#SHOWTRAK_MODEL_CORE_IDENTITY_EXPORT').on('click', () => void OpenServerIdentityExport());
  $('#SHOWTRAK_MODEL_CORE_IDENTITY_IMPORT').on('click', () => void OpenServerIdentityImport());
  $('#IDENTITY_EXPORT_GO').on('click', () => void RunExport());
  $('#IDENTITY_IMPORT_GO').on('click', () => void RunImport());
  $('#IDENTITY_IMPORT_CANCEL').on('click', () => void CancelImport());
  // Enter in a passphrase box is the dialog's own button.
  $('#IDENTITY_EXPORT_PASSPHRASE, #IDENTITY_EXPORT_CONFIRM').on('keydown', (Event) => {
    if (Event.key === 'Enter') void RunExport();
  });
  $('#IDENTITY_IMPORT_PASSPHRASE').on('keydown', (Event) => {
    if (Event.key === 'Enter') void RunImport();
  });
  $(`#${EXPORT_MODAL}, #${IMPORT_MODAL}`).on('hidden.bs.modal', () => ClearPassphrases());
}
