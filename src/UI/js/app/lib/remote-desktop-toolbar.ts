// Remote Desktop: the viewer's toolbar, drawn from what the model says. The view
// (remote-desktop-view.ts) decides when, and does what its buttons ask for.
import type { RemoteDesktopPreset, RemoteDesktopQuality } from '@showtrak/protocol';
import { SetIconButton, type ViewerParts } from './remote-desktop-markup';
import { ShowMenu } from './remote-desktop-menu';
import { SECURE_ATTENTION, type Shortcut } from './remote-desktop-shortcuts';
import { QualityLabel, type ScreenOption, type ViewerModel } from './remote-desktop-model';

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
  CanEnlarge: boolean;
  Enlarged: boolean;
  FullScreen: boolean;
  /** Control was asked for, and the client has not answered yet. */
  Asked: boolean;
  /** What the keys that let go of control are called here. */
  LetGoKeys: string;
}

// Only when they differ: a list that is open closes when its choices are replaced.
function FillScreens(List: HTMLSelectElement, Screens: readonly ScreenOption[]): void {
  const Here = Array.from(List.options);
  const Same = (Option: HTMLOptionElement | undefined, Screen: ScreenOption) =>
    Option?.value === String(Screen.Number) && Option.title === Screen.Title;
  if (Here.length === Screens.length && Screens.every((Each, At) => Same(Here[At], Each))) return;
  List.replaceChildren(
    ...Screens.map((Screen) => {
      const Option = document.createElement('option');
      Option.value = String(Screen.Number);
      Option.textContent = Screen.Label;
      Option.title = Screen.Title;
      return Option;
    })
  );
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

export function DrawToolbar(Parts: ViewerParts, Model: ViewerModel, Extra: ToolbarState): void {
  const { Screens } = Extra;
  FillScreens(Parts.Screen, Screens);
  if (Extra.Shown) Parts.Screen.value = String(Extra.Shown);
  Parts.Screen.title = Screens.find((Screen) => Screen.Number === Extra.Shown)?.Title ?? '';
  Parts.Screen.classList.toggle('d-none', Screens.length === 0);
  Parts.Screen.disabled = Model.Blocked !== null;

  Parts.Quality.textContent = QualityLabel(Extra.Quality, Extra.Preset);
  Parts.Quality.title = `Quality: ${Parts.Quality.textContent}`;
  for (const Item of Parts.QualityMenu.querySelectorAll('[data-quality]')) {
    const Chosen = Item.getAttribute('data-quality') === Extra.Quality;
    Item.setAttribute('aria-checked', Chosen ? 'true' : 'false');
  }

  const Wanted = Model.InControl || Extra.Asked;
  Parts.View.classList.toggle('is-active', Model.Live && !Wanted);
  Parts.View.setAttribute('aria-pressed', Model.Live && !Wanted ? 'true' : 'false');
  Parts.View.disabled = !Model.Live;
  Parts.Control.classList.toggle('is-active', Wanted);
  Parts.Control.setAttribute('aria-pressed', Wanted ? 'true' : 'false');
  Parts.Control.disabled = !Wanted && !Model.CanTakeControl;
  Parts.Control.title = Model.ControlHelp;
  // A disabled button has no tooltip of its own.
  Parts.Control.parentElement!.title = Parts.Control.disabled ? Model.ControlHelp : '';
  Parts.View.title = `Let go of control (${Extra.LetGoKeys})`;

  FillShortcuts(Parts.KeysMenu, Extra.Shortcuts, Model);
  Parts.Keys.classList.toggle('d-none', Extra.Shortcuts.length === 0);
  Parts.Keys.disabled = !Model.InControl;
  if (!Model.InControl) ShowMenu(Parts.Keys, Parts.KeysMenu, false);
  Parts.Paste.disabled = !Model.InControl;
  Parts.Identify.textContent = Extra.Identifying ? 'Stop Identifying' : 'Identify';
  Parts.Identify.disabled = !Extra.Online;

  Parts.Enlarge.classList.toggle('d-none', !Extra.CanEnlarge || Extra.FullScreen);
  if (Extra.Enlarged)
    SetIconButton(Parts.Enlarge, 'bi-arrows-angle-contract', 'Back to the Dialog');
  else SetIconButton(Parts.Enlarge, 'bi-arrows-angle-expand', 'Fill the Window');
  if (Extra.FullScreen) SetIconButton(Parts.FullScreen, 'bi-fullscreen-exit', 'Leave Full Screen');
  else SetIconButton(Parts.FullScreen, 'bi-fullscreen', 'Full Screen');
  Parts.FullScreen.disabled = !Model.Live && !Extra.FullScreen;

  Parts.Toggle.textContent = Model.Button.Label;
  Parts.Toggle.disabled = Model.Button.Disabled;
  Parts.Toggle.title = Model.Blocked ?? '';
}
