// One client's screen in a window of its own (remote-desktop-popout.html): the viewer
// (lib/remote-desktop-view) and nothing else. It goes on with the session the client
// has open in another window, and opens one if there is none.
//
// This is a page by itself, with none of the main window's modules: it hears of its own
// client and of the settings. The main process closes it when there is no more to show
// (main/remote-desktop-popout).
import type { ClientView } from '@showtrak/protocol';
import { HandleNonFatalError } from '@showtrak/protocol/ui/errors';
import {
  IsSettingOn,
  REMOTE_DESKTOP_PIN_SETTING_KEY,
  REMOTE_DESKTOP_SETTING_KEY,
} from '../../../common/remote-desktop';
import { ApplyClientPatch } from './lib/client-patches';
import { RemoteDesktopView } from './lib/remote-desktop-view';

const Query = new URLSearchParams(location.search);
const UUID = Query.get('client');
const FirstScreen = Number(Query.get('screen')) || null;

let Client: ClientView | null = null;
let FeatureEnabled = true;
let PinnedByDefault = true;
let Started = false;
let InControl = false;

const View = new RemoteDesktopView(document.getElementById('POPOUT_VIEW')!, {
  FeatureEnabled: () => FeatureEnabled,
  PinnedByDefault: () => PinnedByDefault,
  IsPopout: true,
  OnControl: (On) => {
    InControl = On;
    Render();
  },
});

function Render(): void {
  if (!Client) return;
  const Name = Client.Nickname || Client.Hostname || Client.UUID;
  const Title = `${Name} - ${InControl ? 'Remote Control' : 'View Only'}`;
  if (document.title !== Title) {
    // The window's own name, for the taskbar and the window list, follows.
    document.title = Title;
    document.getElementById('POPOUT_TITLE')!.textContent = Title;
  }
  View.SetClient(Client);
  if (Started) return;
  Started = true;
  View.TakeOver(FirstScreen);
}

window.API.SetFullClientList((Clients) => {
  Client = Clients.find((Entry) => Entry.UUID === UUID) ?? Client;
  Render();
});
window.API.ClientPatches((Patches) => {
  for (const Patch of Patches) {
    if (Client && Patch.UUID === Client.UUID) ApplyClientPatch(Client, Patch);
  }
  Render();
});
window.API.UpdateSettings((Settings) => {
  FeatureEnabled = IsSettingOn(Settings, REMOTE_DESKTOP_SETTING_KEY);
  PinnedByDefault = IsSettingOn(Settings, REMOTE_DESKTOP_PIN_SETTING_KEY);
  Render();
});
// Last: the server answers with the settings and the client.
window.API.Loaded().catch((Err: unknown) => HandleNonFatalError('RemoteDesktop:Loaded', Err));
