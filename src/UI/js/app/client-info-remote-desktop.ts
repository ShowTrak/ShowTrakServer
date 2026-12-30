// The Remote Desktop tab of a client's view modal: that client's screen, live
// (desktop only). The viewer itself is lib/remote-desktop-view; this gives it
// its place in the dialog, and room: the dialog is wider for this tab, and can
// be made to fill the window.
//
// Opening the tab connects, as the Terminal does. Leaving it ends the session:
// unlike a shell, a screen nobody is looking at is nothing but work for the
// client. Coming back connects again. A client that was popped out is shown by its
// own window, whatever becomes of the dialog: the tab brings that to the front.
//
// The menu item that opens the wall of client screens is wired here too: it
// comes and goes with the same setting.
import type { ClientView } from '@showtrak/protocol';
import { REMOTE_DESKTOP_SETTING_KEY } from '../../../common/remote-desktop';
import {
  GetActiveClientInfoTab,
  OnClientInfoTabShown,
  SetClientInfoTabHidden,
} from './client-info-nav';
import { closeModal } from './lib/modal';
import { RemoteDesktopFit } from './lib/remote-desktop-fit';
import { GetClientRemoteDesktopDisplay } from './lib/remote-desktop-model';
import { RemoteDesktopView } from './lib/remote-desktop-view';
import { ConfirmationDialog, Notify } from './lib/toasts';
import { IsModalResizing, MODAL_RESIZED_EVENT } from './modal-resize';
import { OnSettingsChanged, Settings } from './state';
import { Capabilities } from './state/capabilities';
import { HandleNonFatalError } from './utils';

const MODAL_ID = 'SHOWTRAK_CLIENT_INFO';
const TAB_CLASS = 'is-remote-desktop-tab';
const ENLARGED_CLASS = 'is-remote-desktop-enlarged';
// On the page: what lies behind the dialog is not blurred while the tab is open.
// The blur is worked out again for every picture that is drawn in front of it.
const PAGE_CLASS = 'is-showing-remote-desktop';

// Made when the tab is first opened for a client, gone when the dialog closes.
let View: RemoteDesktopView | null = null;
let Fit: RemoteDesktopFit | null = null;
// The client the dialog is showing, as last rendered.
let Shown: ClientView | null = null;
// The tab was opened for a client that could not be shown yet: one that has only just come
// online says a moment later what it can do.
let Awaited = false;

export function RemoteDesktopEnabled(): boolean {
  const Setting = Settings.find((Entry) => Entry && Entry.Key === REMOTE_DESKTOP_SETTING_KEY);
  return !Setting || Setting.Value !== false;
}

function Modal(): HTMLElement | null {
  return document.getElementById(MODAL_ID);
}

function IsTabActive(): boolean {
  return GetActiveClientInfoTab() === 'remote-desktop';
}

function IsEnlarged(): boolean {
  return Modal()?.classList.contains(ENLARGED_CLASS) ?? false;
}

function SetEnlarged(Enlarged: boolean): void {
  if (IsEnlarged() === Enlarged) return;
  Modal()?.classList.toggle(ENLARGED_CLASS, Enlarged);
  View?.Refresh();
}

// With Remote Desktop switched off in Settings the tab is not there at all,
// like the menu item. (The server ends any open session itself.)
function SyncFeature(): void {
  SetClientInfoTabHidden('remote-desktop', !RemoteDesktopEnabled());
  $('#REMOTE_DESKTOP_WALL_ITEM').toggleClass('d-none', !RemoteDesktopEnabled());
}

function EnsureView(): RemoteDesktopView | null {
  if (View) return View;
  const Host = document.getElementById('CLIENT_INFO_REMOTE_DESKTOP_SECTION');
  const Around = Modal();
  if (!Host || !Around) return null;
  Fit = new RemoteDesktopFit({
    Modal: Around,
    Dialog: Around.querySelector<HTMLElement>('.modal-dialog')!,
    Body: Around.querySelector<HTMLElement>('.modal-body')!,
    Place: Host,
    IsBusy: () => IsEnlarged() || IsModalResizing(Host),
  });
  View = new RemoteDesktopView(Host, {
    FeatureEnabled: RemoteDesktopEnabled,
    Enlarge: { IsEnlarged, Toggle: () => SetEnlarged(!IsEnlarged()) },
    // Popped out: what stays behind is one line, which needs no whole window.
    OnMoved: () => SetEnlarged(false),
    OnMonitor: (Pixels) => Fit?.SetMonitor(Pixels),
  });
  return View;
}

// The dialog closed, or moved to another client: nothing of this one remains.
function Teardown(): void {
  View?.Dispose();
  View = null;
  Fit?.Dispose();
  Fit = null;
  Shown = null;
  Awaited = false;
  Modal()?.classList.remove(TAB_CLASS, ENLARGED_CLASS);
  document.body.classList.remove(PAGE_CLASS);
}

/** Bring the client's own Remote Desktop window to the front, or give it one. */
export function ShowRemoteDesktopWindow(UUID: string): void {
  window.API.PopOutRemoteDesktop(UUID)
    .then(([Err]) => {
      if (Err) Notify(String(Err), 'error');
    })
    .catch((Err: unknown) => HandleNonFatalError('RemoteDesktop:PopOut', Err));
}

function ConnectOnce(Viewer: RemoteDesktopView): void {
  if (!Awaited || Viewer.IsBlocked) return;
  Awaited = false;
  Viewer.Connect();
}

function OnTabShown(Active: boolean): void {
  Modal()?.classList.toggle(TAB_CLASS, Active);
  document.body.classList.toggle(PAGE_CLASS, Active);
  if (!Active) {
    Awaited = false;
    Modal()?.classList.remove(ENLARGED_CLASS);
    View?.Pause();
    return;
  }
  if (!Shown) return;
  const Viewer = EnsureView();
  if (!Viewer) return;
  Viewer.SetClient(Shown);
  if (Shown.RemoteDesktop?.Popout) {
    ShowRemoteDesktopWindow(Shown.UUID);
    return;
  }
  // Opening the tab is asking for the picture. A session that has ended waits
  // to be asked again, so a refused or closed one is not retried on its own.
  Awaited = !Viewer.HasStarted;
  ConnectOnce(Viewer);
}

// The Info tab's line on what Remote Desktop can do here.
function RenderInfoField(Client: ClientView): void {
  const { Text, Title } = GetClientRemoteDesktopDisplay(Client, RemoteDesktopEnabled());
  $('#CLIENT_INFO_REMOTE_DESKTOP').val(Text).attr('title', Title);
  $('#CLIENT_INFO_REMOTE_DESKTOP_WRAPPER').toggleClass('d-none', !!Client.Integrated);
}

/** Follow the client the view modal is showing (called on every render of it). */
export function RenderClientInfoRemoteDesktop(Client: ClientView): void {
  if (Capabilities.isWeb) return;
  if (Shown && Shown.UUID !== Client.UUID) Teardown();
  const First = !Shown;
  Shown = Client;
  SyncFeature();
  RenderInfoField(Client);
  View?.SetClient(Client);
  // Opened straight onto this tab (the Remote Desktop menu item): the tab was
  // shown before there was a client to connect to.
  if (First && IsTabActive()) OnTabShown(true);
  else if (View) ConnectOnce(View);
}

// A click beside the dialog, or Escape, while the client is being controlled:
// asked first, or somebody at work on that machine loses it to a slip. Answers
// whether the dialog must stay open for now. (The close button is no accident,
// and looking without touching has nothing to lose.)
let Asking = false;
function AskBeforeClosing(): boolean {
  if (!View?.IsInControl) return false;
  if (Asking) return true;
  Asking = true;
  ConfirmationDialog('You are in control of this client. Closing this window disconnects it.', {
    ConfirmLabel: 'Disconnect',
  })
    .then((Confirmed) => {
      if (Confirmed) closeModal(MODAL_ID);
    })
    .catch((Err: unknown) => HandleNonFatalError('RemoteDesktop:AskBeforeClosing', Err))
    .finally(() => {
      Asking = false;
    });
  return true;
}

// Before the dialog's own handlers, which are added when it first opens.
function WireClosing(): void {
  const Dialog = Modal();
  if (!Dialog) return;
  Dialog.addEventListener('click', (Event) => {
    if (Event.target === Dialog && AskBeforeClosing()) Event.stopImmediatePropagation();
  });
  Dialog.addEventListener('keydown', (Event) => {
    if (Event.key !== 'Escape') return;
    if (!AskBeforeClosing()) {
      // Escape first undoes the last thing done: making it fill the window.
      if (!IsEnlarged()) return;
      SetEnlarged(false);
    }
    Event.preventDefault();
    Event.stopImmediatePropagation();
  });
}

// The wall of client screens, from the cogs menu.
async function OpenWall(): Promise<void> {
  const [Err] = await window.API.OpenRemoteDesktopWall();
  if (Err) Notify(String(Err), 'error');
}

export function InitClientInfoRemoteDesktop(): void {
  if (Capabilities.isWeb) return;
  WireClosing();
  $('#SHOWTRAK_REMOTE_DESKTOP_WALL_BUTTON').on('click', () => {
    OpenWall().catch((Err: unknown) => HandleNonFatalError('RemoteDesktop:OpenWall', Err));
  });
  OnClientInfoTabShown((Key) => OnTabShown(Key === 'remote-desktop'));
  OnSettingsChanged(() => {
    SyncFeature();
    View?.Refresh();
  });
  SyncFeature();
  $(`#${MODAL_ID}`)
    .on('hidden.bs.modal.remoteDesktop', () => Teardown())
    .on(MODAL_RESIZED_EVENT, () => {
      Fit?.Apply();
      View?.Refresh();
    });
}
