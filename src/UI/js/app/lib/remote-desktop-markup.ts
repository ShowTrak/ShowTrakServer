// Remote Desktop: the viewer's markup. It is built here rather than in the page's
// HTML because three pages show it: a client's view modal, the wall, and a client's
// own window.
//
// Its controls are icons of one size, each named by a popover (./remote-desktop-popover). Only View and Control
// are words: that is the one choice nobody may mistake.
import { REMOTE_DESKTOP_QUALITY_NAMES } from '../../../../common/remote-desktop';
import { QUALITIES } from './remote-desktop-model';

const QUALITY_ITEMS = QUALITIES.map(
  (
    Quality
  ) => `<button type="button" class="remote-desktop-menu-item is-choice" role="menuitemradio" aria-checked="false" data-quality="${Quality}">
        <i class="bi bi-check-lg" aria-hidden="true"></i>
        <span class="remote-desktop-menu-title">${REMOTE_DESKTOP_QUALITY_NAMES[Quality]}</span>
        ${Quality === 'auto' ? '<span class="remote-desktop-menu-detail" data-rd="auto-now"></span>' : ''}
      </button>`
).join('');

const Icon = (Part: string, Glyph: string, Words: string, More = ''): string =>
  `<button type="button" class="btn btn-sm btn-light remote-desktop-icon" data-rd="${Part}" aria-label="${Words}"${More}><i class="bi ${Glyph}" aria-hidden="true"></i></button>`;
const MENU = ' aria-haspopup="menu" aria-expanded="false"';
// Which of them is chosen: one shape that slides from one to the next.
const THUMB = '<span class="remote-desktop-thumb" aria-hidden="true"></span>';

const VIEWER_HTML = `
  <div class="remote-desktop-top" data-rd="top">
    <div class="remote-desktop-bar">
      <div class="st-segmented-toggle remote-desktop-slider remote-desktop-control" data-rd="mode" role="group" aria-label="Control">
        ${THUMB}
        <button type="button" class="st-segmented-toggle-btn" data-rd="view">View</button>
        <button type="button" class="st-segmented-toggle-btn" data-rd="control">Control</button>
      </div>
      <div class="st-segmented-toggle remote-desktop-slider remote-desktop-screens" data-rd="screens" role="radiogroup" aria-label="Screen">
        ${THUMB}
      </div>
      <div class="remote-desktop-tools">
        <div class="remote-desktop-group">
          <div class="remote-desktop-dropdown">
            ${Icon('quality', 'bi-badge-hd', 'Quality', MENU)}
            <div class="remote-desktop-menu d-none" data-rd="quality-menu" role="menu" aria-label="Quality">${QUALITY_ITEMS}</div>
          </div>
          <div class="remote-desktop-dropdown">
            ${Icon('keys', 'bi-keyboard', 'Send Keys', MENU)}
            <div class="remote-desktop-menu d-none" data-rd="keys-menu" role="menu" aria-label="Send Keys"></div>
          </div>
          ${Icon('paste', 'bi-clipboard', 'Paste as Text')}
          ${Icon('identify', 'bi-broadcast-pin', 'Identify')}
        </div>
        <div class="remote-desktop-group remote-desktop-end">
          ${Icon('popout', 'bi-box-arrow-up-right', 'Pop Out')}
          ${Icon('enlarge', '', '')}
          ${Icon('fullscreen', '', '')}
          ${Icon('disconnect', 'bi-x-circle', 'Disconnect')}
        </div>
      </div>
    </div>
    <div class="remote-desktop-note">
      <span class="remote-desktop-note-text" data-rd="note" role="status"></span>
      <span class="remote-desktop-figures" data-rd="note-figures"></span>
    </div>
  </div>
  <div class="remote-desktop-handle" aria-hidden="true"></div>
  <div class="remote-desktop-screen">
    <div class="remote-desktop-stage" data-rd="stage" role="group" tabindex="-1" aria-label="The client's screen">
      <div class="remote-desktop-pane" data-rd="pane">
        <video class="remote-desktop-picture" data-rd="video" muted playsinline disablepictureinpicture disableremoteplayback tabindex="-1" hidden></video>
        <canvas class="remote-desktop-picture" data-rd="canvas" width="1" height="1" hidden></canvas>
        <div class="remote-desktop-frame" data-rd="frame"></div>
      </div>
      <div class="remote-desktop-overlay d-none" data-rd="overlay" role="status">
        <div class="spinner-border" data-rd="spinner" aria-hidden="true"></div>
        <div class="remote-desktop-line" data-rd="overlay-text"></div>
        <button type="button" class="btn btn-sm btn-light" data-rd="reconnect">Connect</button>
      </div>
      <div class="remote-desktop-say d-none" data-rd="say" role="status"></div>
    </div>
  </div>
  <div class="remote-desktop-foot">
    <span class="remote-desktop-status" data-rd="status"></span>
    <span class="remote-desktop-figures" data-rd="figures" title="Frame rate, data rate and delay"></span>
  </div>
  <div class="remote-desktop-popover d-none" data-rd="popover" role="tooltip"></div>`;

/** The viewer's parts, by what they are for. */
export interface ViewerParts {
  Root: HTMLElement;
  Top: HTMLElement;
  /** View and Control. */
  Mode: HTMLElement;
  View: HTMLButtonElement;
  Control: HTMLButtonElement;
  Screens: HTMLElement;
  Popover: HTMLElement;
  Quality: HTMLButtonElement;
  QualityMenu: HTMLElement;
  /** What Auto is using now, beside its name. */
  AutoNow: HTMLElement;
  Keys: HTMLButtonElement;
  KeysMenu: HTMLElement;
  Paste: HTMLButtonElement;
  Identify: HTMLButtonElement;
  PopOut: HTMLButtonElement;
  Enlarge: HTMLButtonElement;
  FullScreen: HTMLButtonElement;
  Disconnect: HTMLButtonElement;
  Note: HTMLElement;
  NoteFigures: HTMLElement;
  Stage: HTMLElement;
  Pane: HTMLElement;
  /** The picture is in one of these two (lib/remote-desktop-picture). */
  Video: HTMLVideoElement;
  Canvas: HTMLCanvasElement;
  /** Round it, and exactly where it is. */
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
    Top: Part('top'),
    Mode: Part('mode'),
    View: Part('view'),
    Control: Part('control'),
    Screens: Part('screens'),
    Popover: Part('popover'),
    Quality: Part('quality'),
    QualityMenu: Part('quality-menu'),
    AutoNow: Part('auto-now'),
    Keys: Part('keys'),
    KeysMenu: Part('keys-menu'),
    Paste: Part('paste'),
    Identify: Part('identify'),
    PopOut: Part('popout'),
    Enlarge: Part('enlarge'),
    FullScreen: Part('fullscreen'),
    Disconnect: Part('disconnect'),
    Note: Part('note'),
    NoteFigures: Part('note-figures'),
    Stage: Part('stage'),
    Pane: Part('pane'),
    Video: Part('video'),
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

/**
 * Words that come round every second, mostly the same ones. Written again they are laid
 * out and painted again, all day under a picture that stands still.
 */
export function SetText(Line: HTMLElement, Text: string): void {
  if (Line.textContent !== Text) Line.textContent = Text;
}

/** An icon button: the icon, and the words for its popover and screen readers. */
export function SetIconButton(Button: HTMLElement, Icon: string, Words: string): void {
  Button.innerHTML = `<i class="bi ${Icon}" aria-hidden="true"></i>`;
  Button.setAttribute('aria-label', Words);
}
