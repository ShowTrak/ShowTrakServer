// Remote Desktop: the viewer's toolbar, drawn from what the model says. The view
// (remote-desktop-view.ts) decides when, and does what its buttons ask for.
import type { RemoteDesktopPreset, RemoteDesktopQuality } from '@showtrak/protocol';
import { REMOTE_DESKTOP_QUALITY_NAMES } from '../../../../common/remote-desktop';
import { SetIconButton, type ViewerParts } from './remote-desktop-markup';
import { ShowMenu } from './remote-desktop-menu';
import { QualityLabel, type ScreenOption, type ViewerModel } from './remote-desktop-model';
import { Slide } from './remote-desktop-screens';
import { SECURE_ATTENTION, type Shortcut } from './remote-desktop-shortcuts';

/** What the toolbar shows beside the model. */
export interface ToolbarState {
  Screens: ScreenOption[];
  Shown: number | null;
  Quality: RemoteDesktopQuality;
  Preset: RemoteDesktopPreset | null;
  /** What Send Keys offers on this client. */
  Shortcuts: readonly Shortcut[];
  Online: boolean;
  Identifying: boolean;
  CanPopOut: boolean;
  CanEnlarge: boolean;
  Enlarged: boolean;
  FullScreen: boolean;
  /** The controls stay where they are. */
  Pinned: boolean;
  /** Control was asked for, and the client has not answered yet. */
  Asked: boolean;
  /** What the keys that let go of control are called here. */
  LetGoKeys: string;
}

// Made again only for another kind of client, or the entry in use would lose the
// keyboard.
function FillShortcuts(Menu: HTMLElement, Shortcuts: readonly Shortcut[], Model: ViewerModel) {
  const Codes = Shortcuts.map((Entry) => Entry.Codes).join();
  if (Menu.dataset.codes !== Codes) {
    Menu.dataset.codes = Codes;
    Menu.replaceChildren(
      ...Shortcuts.map((Entry) => {
        const Item = document.createElement('button');
        Item.type = 'button';
        Item.className = 'remote-desktop-menu-item is-shortcut';
        Item.setAttribute('role', 'menuitem');
        Item.dataset.codes = Entry.Codes;
        for (const [Class, Text] of [
          ['remote-desktop-menu-title', Entry.Keys],
          ['remote-desktop-menu-detail', Entry.Does],
        ] as const) {
          const Part = document.createElement('span');
          Part.className = Class;
          Part.textContent = Text;
          Item.append(Part);
        }
        return Item;
      })
    );
  }
  const Secure = Menu.querySelector<HTMLElement>(`[data-codes="${SECURE_ATTENTION}"]`);
  Secure?.setAttribute('aria-disabled', Model.SecureAttention.Enabled ? 'false' : 'true');
  if (Secure) Secure.title = Model.SecureAttention.Help;
}

function SetWords(Button: HTMLElement, Words: string): void {
  Button.setAttribute('aria-label', Words);
}

// Not for nothing: a click that is on its way loses the icon it went down on.
function SetIcon(Button: HTMLElement, Icon: string, Words: string): void {
  if (Button.ariaLabel !== Words) SetIconButton(Button, Icon, Words);
}

function SetPressed(Button: HTMLButtonElement, On: boolean): void {
  Button.classList.toggle('is-active', On);
  Button.setAttribute('aria-pressed', On ? 'true' : 'false');
}

function DrawControl(Parts: ViewerParts, Model: ViewerModel, Extra: ToolbarState): void {
  const Wanted = Model.InControl || Extra.Asked;
  const Viewing = Model.Live && !Wanted;
  Slide(Parts.Mode, Wanted ? 1 : Viewing ? 0 : -1);
  SetPressed(Parts.View, Viewing);
  Parts.View.disabled = !Model.Live;
  Parts.View.title = `Let go of control (${Extra.LetGoKeys})`;
  SetPressed(Parts.Control, Wanted);
  Parts.Control.disabled = !Wanted && !Model.CanTakeControl;
  Parts.Control.title = Model.ControlHelp;
  // A disabled button has no tooltip of its own.
  Parts.Mode.title = Parts.Control.disabled ? Model.ControlHelp : '';
}

export function DrawToolbar(Parts: ViewerParts, Model: ViewerModel, Extra: ToolbarState): void {
  DrawControl(Parts, Model, Extra);

  SetWords(Parts.Quality, `Quality: ${QualityLabel(Extra.Quality, Extra.Preset)}`);
  Parts.AutoNow.textContent =
    Extra.Quality === 'auto' && Extra.Preset ? REMOTE_DESKTOP_QUALITY_NAMES[Extra.Preset] : '';
  for (const Item of Parts.QualityMenu.querySelectorAll('[data-quality]')) {
    const Chosen = Item.getAttribute('data-quality') === Extra.Quality;
    Item.setAttribute('aria-checked', Chosen ? 'true' : 'false');
  }

  FillShortcuts(Parts.KeysMenu, Extra.Shortcuts, Model);
  Parts.Keys.classList.toggle('d-none', Extra.Shortcuts.length === 0);
  Parts.Keys.disabled = !Model.InControl;
  if (!Model.InControl) ShowMenu(Parts.Keys, Parts.KeysMenu, false);
  Parts.Paste.disabled = !Model.InControl;
  SetWords(Parts.Identify, Extra.Identifying ? 'Stop Identifying' : 'Identify');
  Parts.Identify.classList.toggle('is-on', Extra.Identifying);
  Parts.Identify.disabled = !Extra.Online;

  if (Extra.Pinned) SetIcon(Parts.Pin, 'bi-pin-angle-fill', 'Unpin');
  else SetIcon(Parts.Pin, 'bi-pin-angle', 'Pin');
  Parts.PopOut.classList.toggle('d-none', !Extra.CanPopOut);
  Parts.PopOut.disabled = Model.Blocked !== null;
  Parts.Enlarge.classList.toggle('d-none', !Extra.CanEnlarge || Extra.FullScreen);
  if (Extra.Enlarged) SetIcon(Parts.Enlarge, 'bi-arrows-angle-contract', 'Back to the Dialog');
  else SetIcon(Parts.Enlarge, 'bi-arrows-angle-expand', 'Fill the Window');
  if (Extra.FullScreen) SetIcon(Parts.FullScreen, 'bi-fullscreen-exit', 'Leave Full Screen');
  else SetIcon(Parts.FullScreen, 'bi-fullscreen', 'Full Screen');
  Parts.FullScreen.disabled = !Model.Live && !Extra.FullScreen;
  // Connecting is asked for on the picture's own place, by the one button there.
  Parts.Disconnect.disabled = !Model.CanDisconnect;
}
