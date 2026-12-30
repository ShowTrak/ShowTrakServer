// The Files tab: its markup, and the parts of it by what they are for.
const Icon = (Part: string, Glyph: string, Words: string, More = ''): string =>
  `<button type="button" class="btn btn-sm btn-light remote-desktop-icon" data-files="${Part}" aria-label="${Words}"${More}><i class="bi ${Glyph}" aria-hidden="true"></i></button>`;

const Column = (Key: string, Words: string, Class = ''): string =>
  `<button type="button" class="files-head-cell${Class}" data-sort="${Key}" tabindex="-1"><span>${Words}</span><i class="bi" aria-hidden="true"></i></button>`;

const HTML = `
  <div class="files-top" data-files="top">
    <div class="remote-desktop-group">
      ${Icon('back', 'bi-chevron-left', 'Back')}
      ${Icon('forward', 'bi-chevron-right', 'Forward')}
      ${Icon('up', 'bi-arrow-up', 'Up')}
    </div>
    <div class="files-path" data-files="path"></div>
    <div class="remote-desktop-group">
      ${Icon('make', 'bi-folder-plus', 'New Folder')}
      ${Icon('upload', 'bi-upload', 'Send Files')}
      ${Icon('download', 'bi-download', 'Download')}
    </div>
    <div class="st-segmented-toggle remote-desktop-slider files-looks has-choice" data-files="looks" role="group" aria-label="View">
      <span class="remote-desktop-thumb" aria-hidden="true"></span>
      <button type="button" class="st-segmented-toggle-btn" data-look="list" data-icon-label aria-label="List"><i class="bi bi-list-ul" aria-hidden="true"></i></button>
      <button type="button" class="st-segmented-toggle-btn" data-look="grid" data-icon-label aria-label="Grid"><i class="bi bi-grid" aria-hidden="true"></i></button>
    </div>
    ${Icon('more', 'bi-three-dots', 'Options', ' aria-haspopup="menu"')}
  </div>
  <div class="files-main">
    <div class="files-places" data-files="places"></div>
    <div class="files-pane" data-files="pane">
      <div class="files-scroller" data-files="scroller" tabindex="0" role="listbox" aria-multiselectable="true" aria-label="Files">
        <div class="files-head" data-files="head" aria-hidden="true">
          ${Column('name', 'Name')}
          ${Column('type', 'Type')}
          ${Column('size', 'Size', ' is-size')}
          ${Column('modified', 'Modified')}
        </div>
        <div class="files-body" data-files="body"><div class="files-lasso d-none" data-files="lasso"></div></div>
      </div>
      <div class="files-overlay d-none" data-files="overlay" role="status">
        <div class="spinner-border" data-files="spinner" aria-hidden="true"></div>
        <i class="bi files-overlay-icon" data-files="overlay-icon" aria-hidden="true"></i>
        <div class="remote-desktop-line" data-files="overlay-text"></div>
        <button type="button" class="btn btn-sm btn-light d-none" data-files="retry">Try Again</button>
      </div>
      <div class="files-say d-none" data-files="say" role="status"></div>
    </div>
  </div>
  <div class="files-foot">
    <span class="files-count" data-files="count"></span>
    <span class="files-free" data-files="free"></span>
  </div>
  <input type="file" multiple class="d-none" data-files="picker" tabindex="-1" aria-hidden="true">
  <div class="files-blocked d-none" data-files="blocked" role="status"></div>
  <div class="remote-desktop-popover d-none" data-files="popover" role="tooltip"></div>`;

export interface FilesParts {
  Root: HTMLElement;
  Top: HTMLElement;
  Back: HTMLButtonElement;
  Forward: HTMLButtonElement;
  Up: HTMLButtonElement;
  Path: HTMLElement;
  Make: HTMLButtonElement;
  Upload: HTMLButtonElement;
  Download: HTMLButtonElement;
  Looks: HTMLElement;
  More: HTMLButtonElement;
  Places: HTMLElement;
  Pane: HTMLElement;
  Scroller: HTMLElement;
  Head: HTMLElement;
  Body: HTMLElement;
  Lasso: HTMLElement;
  Overlay: HTMLElement;
  Spinner: HTMLElement;
  OverlayIcon: HTMLElement;
  OverlayText: HTMLElement;
  Retry: HTMLButtonElement;
  Say: HTMLElement;
  Count: HTMLElement;
  Free: HTMLElement;
  Picker: HTMLInputElement;
  /** Why there are no files to be had of this client at all. */
  Blocked: HTMLElement;
  Popover: HTMLElement;
}

export function CreateFilesParts(): FilesParts {
  const Root = document.createElement('div');
  Root.className = 'files';
  Root.innerHTML = HTML;
  const Part = <T extends HTMLElement>(Name: string): T =>
    Root.querySelector<T>(`[data-files="${Name}"]`)!;
  return {
    Root,
    Top: Part('top'),
    Back: Part('back'),
    Forward: Part('forward'),
    Up: Part('up'),
    Path: Part('path'),
    Make: Part('make'),
    Upload: Part('upload'),
    Download: Part('download'),
    Looks: Part('looks'),
    More: Part('more'),
    Places: Part('places'),
    Pane: Part('pane'),
    Scroller: Part('scroller'),
    Head: Part('head'),
    Body: Part('body'),
    Lasso: Part('lasso'),
    Overlay: Part('overlay'),
    Spinner: Part('spinner'),
    OverlayIcon: Part('overlay-icon'),
    OverlayText: Part('overlay-text'),
    Retry: Part('retry'),
    Say: Part('say'),
    Count: Part('count'),
    Free: Part('free'),
    Picker: Part('picker'),
    Blocked: Part('blocked'),
    Popover: Part('popover'),
  };
}
