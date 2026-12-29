// Remote Desktop: the viewer's markup, and the small menu its quality button
// opens. The viewer is built here rather than in the page's HTML because two
// pages show it: a client's view modal, and the wall.
import { QUALITY_OPTIONS } from './remote-desktop-model';

const QUALITY_ITEMS = QUALITY_OPTIONS.map(
  (
    Option
  ) => `<button type="button" class="remote-desktop-menu-item" role="menuitemradio" aria-checked="false" data-quality="${Option.Value}">
        <span class="remote-desktop-menu-title">${Option.Label}</span>
        <span class="remote-desktop-menu-detail">${Option.Detail}</span>
      </button>`
).join('');

const VIEWER_HTML = `
  <div class="remote-desktop-top">
    <div class="remote-desktop-bar">
      <select class="form-select form-select-sm remote-desktop-screen" data-rd="screen" aria-label="Screen"></select>
      <div class="remote-desktop-dropdown remote-desktop-quality">
        <button type="button" class="form-select form-select-sm" data-rd="quality" aria-haspopup="menu" aria-expanded="false"></button>
        <div class="remote-desktop-menu d-none" data-rd="quality-menu" role="menu" aria-label="Quality">${QUALITY_ITEMS}</div>
      </div>
      <div class="st-segmented-toggle remote-desktop-control" role="group" aria-label="Control">
        <button type="button" class="st-segmented-toggle-btn" data-rd="view">View</button>
        <button type="button" class="st-segmented-toggle-btn" data-rd="control">Control</button>
      </div>
      <div class="remote-desktop-dropdown">
        <button type="button" class="btn btn-sm btn-light" data-rd="keys" aria-haspopup="menu" aria-expanded="false">Send Keys</button>
        <div class="remote-desktop-menu d-none" data-rd="keys-menu" role="menu" aria-label="Send Keys"></div>
      </div>
      <button type="button" class="btn btn-sm btn-light" data-rd="paste" title="Type the clipboard on the client">Paste as Text</button>
      <button type="button" class="btn btn-sm btn-light" data-rd="identify" title="Show each screen's number on the client"></button>
      <div class="remote-desktop-end">
        <button type="button" class="btn btn-sm btn-light" data-rd="enlarge"></button>
        <button type="button" class="btn btn-sm btn-light" data-rd="fullscreen"></button>
        <button type="button" class="btn btn-sm btn-light remote-desktop-toggle" data-rd="toggle"></button>
      </div>
    </div>
    <div class="remote-desktop-handle" data-rd="handle"></div>
  </div>
  <div class="remote-desktop-stage" data-rd="stage" role="group" tabindex="-1" aria-label="The client's screen">
    <div class="remote-desktop-pane" data-rd="pane">
      <canvas class="remote-desktop-canvas" data-rd="canvas" width="1" height="1"></canvas>
      <div class="remote-desktop-frame" data-rd="frame"></div>
    </div>
    <div class="remote-desktop-overlay d-none" data-rd="overlay" role="status">
      <div class="spinner-border" data-rd="spinner" aria-hidden="true"></div>
      <div class="remote-desktop-line" data-rd="overlay-text"></div>
      <button type="button" class="btn btn-sm btn-light" data-rd="reconnect">Connect</button>
    </div>
    <div class="remote-desktop-say d-none" data-rd="say" role="status"></div>
  </div>
  <div class="remote-desktop-foot">
    <span class="remote-desktop-status" data-rd="status"></span>
    <span class="remote-desktop-figures" data-rd="figures" title="Frame rate, data rate and delay"></span>
  </div>`;

/** The viewer's parts, by what they are for. */
export interface ViewerParts {
  Root: HTMLElement;
  Screen: HTMLSelectElement;
  Quality: HTMLButtonElement;
  QualityMenu: HTMLElement;
  View: HTMLButtonElement;
  Control: HTMLButtonElement;
  Keys: HTMLButtonElement;
  KeysMenu: HTMLElement;
  Paste: HTMLButtonElement;
  Identify: HTMLButtonElement;
  Enlarge: HTMLButtonElement;
  FullScreen: HTMLButtonElement;
  Toggle: HTMLButtonElement;
  Handle: HTMLElement;
  Stage: HTMLElement;
  Pane: HTMLElement;
  Canvas: HTMLCanvasElement;
  Frame: HTMLElement;
  Overlay: HTMLElement;
  Spinner: HTMLElement;
  OverlayText: HTMLElement;
  Reconnect: HTMLButtonElement;
  Say: HTMLElement;
  Status: HTMLElement;
  Figures: HTMLElement;
}

export function CreateViewerParts(): ViewerParts {
  const Root = document.createElement('div');
  Root.className = 'remote-desktop';
  Root.innerHTML = VIEWER_HTML;
  const Part = <T extends HTMLElement>(Name: string): T =>
    Root.querySelector<T>(`[data-rd="${Name}"]`)!;
  return {
    Root,
    Screen: Part('screen'),
    Quality: Part('quality'),
    QualityMenu: Part('quality-menu'),
    View: Part('view'),
    Control: Part('control'),
    Keys: Part('keys'),
    KeysMenu: Part('keys-menu'),
    Paste: Part('paste'),
    Identify: Part('identify'),
    Enlarge: Part('enlarge'),
    FullScreen: Part('fullscreen'),
    Toggle: Part('toggle'),
    Handle: Part('handle'),
    Stage: Part('stage'),
    Pane: Part('pane'),
    Canvas: Part('canvas'),
    Frame: Part('frame'),
    Overlay: Part('overlay'),
    Spinner: Part('spinner'),
    OverlayText: Part('overlay-text'),
    Reconnect: Part('reconnect'),
    Say: Part('say'),
    Status: Part('status'),
    Figures: Part('figures'),
  };
}

/**
 * A line saying whose screen this is and how things stand. Each part is cut off by
 * itself, so that a long name never hides which keys let go of control.
 */
export function SetStatusLine(Line: HTMLElement, Name: string, Status: string): void {
  const Part = (Class: string, Text: string): HTMLElement => {
    const Span = document.createElement('span');
    Span.className = Class;
    Span.textContent = Text;
    return Span;
  };
  const Parts: HTMLElement[] = [];
  if (Name) Parts.push(Part('remote-desktop-whose', Name));
  if (Status) Parts.push(Part('remote-desktop-words', Name ? ` - ${Status}` : Status));
  Line.replaceChildren(...Parts);
}

/** An icon button: the icon, and the words for its tooltip and screen readers. */
export function SetIconButton(Button: HTMLElement, Icon: string, Words: string): void {
  Button.innerHTML = `<i class="bi ${Icon}" aria-hidden="true"></i>`;
  Button.title = Words;
  Button.setAttribute('aria-label', Words);
}
