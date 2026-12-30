// The Files tab of a client's view modal: its drives, folders and files (desktop only).
// The file browser itself is lib/files-view; this gives it its place in the dialog.
//
// Nothing is asked of the client before the tab is opened, nor once another one is.
import type { ClientView } from '@showtrak/protocol';
import { FILES_SETTING_KEY } from '../../../common/files';
import {
  GetActiveClientInfoTab,
  OnClientInfoTabShown,
  SetClientInfoTabHidden,
} from './client-info-nav';
import { FilesView } from './lib/files-view';
import { OnSettingsChanged, Settings } from './state';
import { Capabilities } from './state/capabilities';

const MODAL_ID = 'SHOWTRAK_CLIENT_INFO';
const TAB_CLASS = 'is-files-tab';

// Made when the tab is first opened for a client, gone when the dialog closes.
let View: FilesView | null = null;
// The client the dialog is showing, as last rendered.
let Shown: ClientView | null = null;

function FilesEnabled(): boolean {
  const Setting = Settings.find((Entry) => Entry && Entry.Key === FILES_SETTING_KEY);
  return !Setting || Setting.Value !== false;
}

function Teardown(): void {
  View?.Dispose();
  View = null;
  Shown = null;
  document.getElementById(MODAL_ID)?.classList.remove(TAB_CLASS);
}

function OnTabShown(Active: boolean): void {
  document.getElementById(MODAL_ID)?.classList.toggle(TAB_CLASS, Active);
  if (Active && Shown && !View) {
    const Host = document.getElementById('CLIENT_INFO_FILES_SECTION');
    if (Host) View = new FilesView(Host, { FeatureEnabled: FilesEnabled });
  }
  if (Shown) View?.SetClient(Shown);
  View?.SetActive(Active);
}

/** Follow the client the view modal is showing (called on every render of it). */
export function RenderClientInfoFiles(Client: ClientView): void {
  if (Capabilities.isWeb) return;
  if (Shown && Shown.UUID !== Client.UUID) Teardown();
  const First = !Shown;
  Shown = Client;
  View?.SetClient(Client);
  // Opened straight onto this tab (the Files menu item): the tab was shown before there
  // was a client to ask.
  if (First && GetActiveClientInfoTab() === 'files') OnTabShown(true);
}

export function InitClientInfoFiles(): void {
  if (Capabilities.isWeb) return;
  // With File Management switched off in Settings the tab is not there at all.
  const SyncFeature = () => SetClientInfoTabHidden('files', !FilesEnabled());
  OnClientInfoTabShown((Key) => OnTabShown(Key === 'files'));
  OnSettingsChanged(() => {
    SyncFeature();
    View?.Refresh();
  });
  SyncFeature();
  $(`#${MODAL_ID}`)
    .on('hidden.bs.modal.files', () => Teardown())
    // The dialog takes the keyboard for itself once it has faded in.
    .on('shown.bs.modal.files', () => {
      if (GetActiveClientInfoTab() === 'files') View?.Focus();
    });
}
