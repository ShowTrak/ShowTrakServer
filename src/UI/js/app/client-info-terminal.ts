// The Terminal tab of a client's view modal: a Live Terminal on that machine
// (Server 3.38.0+, Client 3.32.0+, desktop only).
//
// Opening the tab connects; the session then stays open while the operator
// looks at other tabs, and ends when the modal closes, when they disconnect,
// or when the server or the client ends it. The server decides whether a
// session may be opened at all; this pane asks the same question first
// (common/terminal) so it can explain a refusal without a round trip.
//
// Everything typed goes to the shell, so while the terminal has focus its keys
// are kept from the rest of the app: Escape does not close the modal, and no
// shortcut fires.
import type { ClientView, TerminalExitPush, TerminalOutputPush } from '@showtrak/protocol';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { DescribeTerminalExit, TERMINAL_SETTING_KEY } from '../../../common/terminal';
import {
  GetActiveClientInfoTab,
  OnClientInfoTabShown,
  SetClientInfoHiddenTabs,
} from './client-info-nav';
import {
  ACK_BATCH_CHARS,
  BuildTerminalTabModel,
  ShellOptionLabel,
  type TerminalSessionState,
} from './lib/terminal-view';
import { LoadXterm } from './lib/xterm-loader';
import { OnSettingsChanged, Settings } from './state';
import { Capabilities } from './state/capabilities';
import { closeModal } from './lib/modal';
import { ConfirmationDialog } from './lib/toasts';
import { HandleNonFatalError, Safe } from './utils';
import { IsModalResizing, MODAL_RESIZED_EVENT } from './modal-resize';

const ACK_DELAY_MS = 50;
const BELL_FLASH_MS = 220;

let Term: Terminal | null = null;
let Fit: FitAddon | null = null;
let Observer: ResizeObserver | null = null;

let State: TerminalSessionState = 'idle';
let Session: {
  ID: string;
  UUID: string;
  ShellID: string;
  ShellLabel: string;
  Elevated: boolean;
} | null = null;
// The client the pane is showing, as last rendered.
let Shown: ClientView | null = null;
let Notice: string | null = null;
// Bumped whenever what is on screen stops belonging to the request in flight.
let Token = 0;
// What arrives for a session between the server opening it and this window
// learning its id.
let Early: Array<{ Output?: TerminalOutputPush; Exit?: TerminalExitPush }> = [];
let AckPending = 0;
let AckTimer: ReturnType<typeof setTimeout> | null = null;
let RenderedSignature = '';
// The size the shell was last told, so it is told again only when it changes.
let ToldSize: { Cols: number; Rows: number } | null = null;
let BellTimer: ReturnType<typeof setTimeout> | null = null;

function FeatureEnabled(): boolean {
  const Setting = Settings.find((Entry) => Entry && Entry.Key === TERMINAL_SETTING_KEY);
  return !Setting || Setting.Value !== false;
}

// With Live Terminal switched off in Settings the tab is not there at all,
// like the menu item. (The server ends any open session itself.)
function SyncFeature(): void {
  SetClientInfoHiddenTabs(FeatureEnabled() ? [] : ['terminal']);
  if (Shown) Render();
}

function Screen(): HTMLElement | null {
  return document.getElementById('CLIENT_INFO_TERMINAL_SCREEN');
}

function IsTabActive(): boolean {
  return GetActiveClientInfoTab() === 'terminal';
}

/** Give the open session the keyboard, while its tab is the one showing. */
function FocusTerminal(): void {
  if (State === 'open' && Term && IsTabActive()) Term.focus();
}

function FlushAck(): void {
  if (AckTimer) {
    clearTimeout(AckTimer);
    AckTimer = null;
  }
  if (!Session || AckPending <= 0) {
    AckPending = 0;
    return;
  }
  const Chars = AckPending;
  AckPending = 0;
  window.API.AckTerminal(Session.ID, Chars).catch((Err: unknown) =>
    HandleNonFatalError('Terminal:Ack', Err)
  );
}

// Told once the screen has really drawn it, which is what lets the client hold
// a shell that prints faster than this.
function NoteDrawn(Chars: number): void {
  AckPending += Chars;
  if (AckPending >= ACK_BATCH_CHARS) {
    FlushAck();
    return;
  }
  if (!AckTimer) AckTimer = setTimeout(FlushAck, ACK_DELAY_MS);
}

function Render(): void {
  const Model = BuildTerminalTabModel({
    Client: Shown,
    FeatureEnabled: FeatureEnabled(),
    State,
    ShellLabel: Session ? Session.ShellLabel : null,
    Elevated: Session ? Session.Elevated : false,
    Notice,
  });
  const Signature = JSON.stringify(Model);
  if (Signature === RenderedSignature) return;
  RenderedSignature = Signature;

  $('#CLIENT_INFO_TERMINAL_STATUS').text(Model.Status).attr('title', Model.Status);
  $('#CLIENT_INFO_TERMINAL_NOTICE')
    .text(Model.Blocked || '')
    .toggleClass('d-none', !Model.Blocked);
  $('#CLIENT_INFO_TERMINAL_SCREEN')
    .toggleClass('d-none', !!Model.Blocked)
    .toggleClass('is-elevated', Model.Elevated);
  $('#CLIENT_INFO_TERMINAL_ELEVATED').toggleClass('d-none', !Model.Elevated);
  $('#CLIENT_INFO_TERMINAL_TOGGLE')
    .text(Model.Button.Label)
    .prop('disabled', Model.Button.Disabled)
    .attr('data-terminal-action', Model.Button.Action);

  const $shell = $('#CLIENT_INFO_TERMINAL_SHELL');
  const Chosen = String($shell.val() || '');
  $shell
    .html(
      Model.Shells.map(
        (Shell) => `<option value="${Safe(Shell.ID)}">${Safe(ShellOptionLabel(Shell))}</option>`
      ).join('')
    )
    .prop('disabled', Model.ShellsDisabled)
    .attr(
      'title',
      Model.ShellsDisabled && Model.Shells.length > 1 ? 'Disconnect to choose another shell' : ''
    )
    .toggleClass('d-none', Model.Shells.length < 2);
  // While a session is open the picker shows the shell it is running.
  const Showing = State === 'open' && Session ? Session.ShellID : Chosen;
  if (Model.Shells.some((Shell) => Shell.ID === Showing)) $shell.val(Showing);
}

function FitToPane(): void {
  const Element = Screen();
  // A hidden pane has no size to fit to.
  if (!Term || !Fit || !Element || Element.offsetParent === null) return;
  // The dialog is easing to a new size: fitted once it gets there
  // (MODAL_RESIZED_EVENT), not to every size on the way, each of which the
  // shell would be told.
  if (IsModalResizing(Element)) return;
  try {
    Fit.fit();
  } catch (Err) {
    HandleNonFatalError('Terminal:Fit', Err);
  }
}

// The shell draws to the size it was last told, so a size it never heard of
// shows as lines wrapping in the wrong place and a completion list that runs
// off the screen.
function TellSize(Cols: number, Rows: number): void {
  if (!Session || State !== 'open') return;
  if (ToldSize && ToldSize.Cols === Cols && ToldSize.Rows === Rows) return;
  ToldSize = { Cols, Rows };
  window.API.ResizeTerminal(Session.ID, Cols, Rows).catch((Err: unknown) =>
    HandleNonFatalError('Terminal:Resize', Err)
  );
}

// A shell rings the bell when it has nothing to do with a key: Tab on a name
// that could be completed several ways, Backspace on an empty line. Shown, not
// played: this window may be feeding a show's sound.
function FlashBell(): void {
  const Element = Screen();
  if (!Element) return;
  Element.classList.remove('is-bell');
  // Read back so a second bell straight after the first starts the flash again.
  void Element.offsetWidth;
  Element.classList.add('is-bell');
  if (BellTimer) clearTimeout(BellTimer);
  BellTimer = setTimeout(() => {
    BellTimer = null;
    Element.classList.remove('is-bell');
  }, BELL_FLASH_MS);
}

async function EnsureTerminal(): Promise<Terminal | null> {
  if (Term) return Term;
  const Element = Screen();
  if (!Element) return null;
  const Library = await LoadXterm();
  if (Term) return Term;
  const Created = new Library.Terminal({
    cursorBlink: true,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
    fontSize: 13,
    scrollback: 5000,
    theme: { background: '#0c0e11', foreground: '#e6e8eb', cursor: '#e6e8eb' },
  });
  const Fitter = new Library.FitAddon();
  Created.loadAddon(Fitter);
  Created.open(Element);
  Term = Created;
  Fit = Fitter;

  Created.onData((Data) => {
    if (!Session || State !== 'open') return;
    window.API.WriteTerminal(Session.ID, Data).catch((Err: unknown) =>
      HandleNonFatalError('Terminal:Write', Err)
    );
  });
  Created.onResize(({ cols, rows }) => TellSize(cols, rows));
  Created.onBell(() => FlashBell());
  // Ctrl+C belongs to the shell, so copy and paste take Shift as well, as in
  // other terminals. (On macOS they are Cmd+C and Cmd+V, which never reach here.)
  Created.attachCustomKeyEventHandler((Event) => {
    if (Event.type !== 'keydown' || !Event.ctrlKey || !Event.shiftKey) return true;
    const Key = Event.key.toLowerCase();
    if (Key === 'c') {
      document.execCommand('copy');
      Event.preventDefault();
      return false;
    }
    // Not prevented: the browser's own paste then reaches the terminal.
    if (Key === 'v') return false;
    return true;
  });

  Observer = new ResizeObserver(() => FitToPane());
  Observer.observe(Element);
  FitToPane();
  return Created;
}

function WriteOutput(Data: string): void {
  if (!Term) return;
  Term.write(Data, () => NoteDrawn(Data.length));
}

function HandleExit(Exit: TerminalExitPush): void {
  if (!Session || Exit.SessionID !== Session.ID) return;
  FlushAck();
  Session = null;
  State = 'ended';
  Notice = DescribeTerminalExit(Exit);
  if (Term) Term.write(`\r\n\x1b[90m[${Notice}]\x1b[0m\r\n`);
  Render();
}

// `Chosen` when the operator pressed Connect with a shell picked. Opening the
// tab is not that: it only ever starts the client's default shell, so a shell
// with administrator rights picked earlier is never opened without being asked.
async function Connect(Chosen: boolean): Promise<void> {
  const Client = Shown;
  if (!Client || State === 'connecting' || State === 'open') return;
  const Mine = ++Token;
  State = 'connecting';
  Notice = null;
  Early = [];
  Render();
  try {
    const Terminal = await EnsureTerminal();
    if (Mine !== Token) return;
    if (!Terminal) throw new Error('The terminal could not be shown.');
    Terminal.reset();
    FitToPane();
    const Shell = Chosen ? String($('#CLIENT_INFO_TERMINAL_SHELL').val() || '') || null : null;
    const Asked = { Cols: Terminal.cols, Rows: Terminal.rows };
    ToldSize = null;
    const [Err, Opened] = await window.API.OpenTerminal(Client.UUID, {
      Shell,
      Cols: Asked.Cols,
      Rows: Asked.Rows,
    });
    if (Mine !== Token) {
      // The modal moved on while this was opening: do not leave a shell behind.
      if (Opened) window.API.CloseTerminal(Opened.SessionID).catch(() => {});
      return;
    }
    if (Err || !Opened) throw new Error(Err ? String(Err) : 'The terminal did not open.');
    Session = {
      ID: Opened.SessionID,
      UUID: Opened.UUID,
      ShellID: Opened.Shell.ID,
      ShellLabel: ShellOptionLabel(Opened.Shell),
      Elevated: Opened.Shell.Elevated === true,
    };
    State = 'open';
    // The pane can change size while the shell is starting (the dialog widens
    // for this tab, the window is resized): the shell started at the size
    // asked for, and is told the one the screen has now.
    ToldSize = Asked;
    FitToPane();
    TellSize(Terminal.cols, Terminal.rows);
    const Held = Early;
    Early = [];
    for (const Entry of Held) {
      if (Entry.Output && Entry.Output.SessionID === Session.ID) WriteOutput(Entry.Output.Data);
      if (Entry.Exit) HandleExit(Entry.Exit);
    }
    Render();
    FocusTerminal();
  } catch (Err) {
    if (Mine !== Token) return;
    Early = [];
    Session = null;
    State = 'ended';
    Notice = Err instanceof Error ? Err.message : String(Err);
    Render();
  }
}

function Disconnect(): void {
  if (!Session) return;
  // The server answers with the session's exit, which is what updates the pane.
  window.API.CloseTerminal(Session.ID).catch((Err: unknown) =>
    HandleNonFatalError('Terminal:Close', Err)
  );
}

// The modal closed, or moved to another client: nothing of this one remains.
function Teardown(): void {
  Token += 1;
  FlushAck();
  if (Session) window.API.CloseTerminal(Session.ID).catch(() => {});
  Session = null;
  State = 'idle';
  Notice = null;
  Early = [];
  Shown = null;
  RenderedSignature = '';
  ToldSize = null;
  if (BellTimer) {
    clearTimeout(BellTimer);
    BellTimer = null;
  }
  if (Observer) {
    Observer.disconnect();
    Observer = null;
  }
  if (Term) {
    try {
      Term.dispose();
    } catch (Err) {
      HandleNonFatalError('Terminal:Dispose', Err);
    }
  }
  Term = null;
  Fit = null;
  $('#CLIENT_INFO_TERMINAL_SCREEN').empty().removeClass('is-bell is-elevated');
  $('#CLIENT_INFO_TERMINAL_ELEVATED').addClass('d-none');
  // What was picked for one client is not a choice made for the next.
  $('#CLIENT_INFO_TERMINAL_SHELL').empty();
  $('#SHOWTRAK_CLIENT_INFO').removeClass('is-terminal-tab');
}

function OnTabShown(Active: boolean): void {
  $('#SHOWTRAK_CLIENT_INFO').toggleClass('is-terminal-tab', Active);
  if (!Active || !Shown) return;
  Render();
  const Model = BuildTerminalTabModel({
    Client: Shown,
    FeatureEnabled: FeatureEnabled(),
    State,
    ShellLabel: null,
    Notice,
  });
  // Opening the tab is asking for a terminal. One that has ended waits to be
  // asked again, so a refused or closed session is not retried on its own.
  if (!Model.Blocked && State === 'idle') {
    Connect(false).catch((Err) => HandleNonFatalError('Terminal:Connect', Err));
    return;
  }
  // The dialog changes width for this tab; fit once it has.
  requestAnimationFrame(() => {
    FitToPane();
    FocusTerminal();
  });
}

/** Follow the client the view modal is showing (called on every render of it). */
export function RenderClientInfoTerminal(Client: ClientView): void {
  if (Capabilities.isWeb) return;
  if (Shown && Shown.UUID !== Client.UUID) Teardown();
  const First = !Shown;
  Shown = Client;
  SyncFeature();
  // Opened straight onto this tab (the Live Terminal menu item): the tab was
  // shown before there was a client to connect to.
  if (First && IsTabActive()) OnTabShown(true);
}

// A click beside the dialog, or Escape, while a session is connected: closing the
// dialog ends the shell and whatever runs in it, so that is asked first. Answers
// whether the dialog must stay open for now. (The close button is no accident.)
let Asking = false;
function AskBeforeClosing(): boolean {
  if (State !== 'open') return false;
  if (Asking) return true;
  Asking = true;
  ConfirmationDialog(
    'The Live Terminal is connected. Closing this window ends it, with anything still running in it.',
    { ConfirmLabel: 'End Terminal' }
  )
    .then((Confirmed) => {
      if (Confirmed) closeModal('SHOWTRAK_CLIENT_INFO');
      else FocusTerminal();
    })
    .catch((Err: unknown) => HandleNonFatalError('Terminal:AskBeforeClosing', Err))
    .finally(() => {
      Asking = false;
    });
  return true;
}

// Before the dialog's own handlers, which are added when it first opens.
function WireAskBeforeClosing(): void {
  const Modal = document.getElementById('SHOWTRAK_CLIENT_INFO');
  if (!Modal) return;
  Modal.addEventListener('click', (Event) => {
    if (Event.target === Modal && AskBeforeClosing()) Event.stopImmediatePropagation();
  });
  Modal.addEventListener('keydown', (Event) => {
    if (Event.key !== 'Escape' || !AskBeforeClosing()) return;
    Event.preventDefault();
    Event.stopImmediatePropagation();
  });
}

export function InitClientInfoTerminal(): void {
  if (Capabilities.isWeb) return;
  WireAskBeforeClosing();

  OnClientInfoTabShown((Key) => OnTabShown(Key === 'terminal'));
  OnSettingsChanged(SyncFeature);
  SyncFeature();

  $('#SHOWTRAK_CLIENT_INFO').on('hidden.bs.modal.terminal', () => Teardown());
  // The dialog takes the keyboard for itself once it has faded in. Opened
  // straight onto this tab (the Live Terminal menu item), the shell has usually
  // started by then and would lose it: typing went nowhere until a click.
  $('#SHOWTRAK_CLIENT_INFO').on('shown.bs.modal.terminal', () => FocusTerminal());
  // The dialog has finished easing to its Terminal-tab width (or back).
  document.getElementById('SHOWTRAK_CLIENT_INFO')?.addEventListener(MODAL_RESIZED_EVENT, () => {
    FitToPane();
    FocusTerminal();
  });

  $('#CLIENT_INFO_TERMINAL_TOGGLE').on('click', function (this: HTMLElement) {
    if (this.getAttribute('data-terminal-action') === 'disconnect') Disconnect();
    else Connect(true).catch((Err) => HandleNonFatalError('Terminal:Connect', Err));
  });

  // Keys typed into the terminal are the shell's alone.
  const Element = Screen();
  if (Element) {
    for (const Type of ['keydown', 'keyup', 'keypress', 'contextmenu'] as const) {
      Element.addEventListener(Type, (Event) => Event.stopPropagation());
    }
  }

  window.API.OnTerminalOutput((Output) => {
    if (!Output || typeof Output.Data !== 'string') return;
    if (Session && Output.SessionID === Session.ID) {
      WriteOutput(Output.Data);
      return;
    }
    if (State === 'connecting') Early.push({ Output });
  });
  window.API.OnTerminalExit((Exit) => {
    if (!Exit) return;
    if (Session && Exit.SessionID === Session.ID) {
      HandleExit(Exit);
      return;
    }
    if (State === 'connecting') Early.push({ Exit });
  });
}
