// Remote Desktop: one client's screen, live, with its toolbar. Used by the
// client's view modal (client-info-remote-desktop.ts) and by the wall
// (remote-desktop-wall.ts), so it knows neither of them, nor the rest of the
// app: what it needs from its page comes in as hooks.
//
// A session opens showing the screen only. Control is a choice of the
// operator's, made again for every session, and while it is on nobody can miss
// it: the picture has a coloured frame, and the line under it says which keys
// let go. The decoder, the listeners and the last picture live as long as the
// viewer: Dispose leaves nothing running.
import type {
  RemoteDesktopControlBlock,
  RemoteDesktopEventPush,
  RemoteDesktopExitPush,
  RemoteDesktopFramePush,
  RemoteDesktopPreset,
  RemoteDesktopQuality,
  RemoteDesktopStreamState,
} from '@showtrak/protocol';
import { HandleNonFatalError } from '@showtrak/protocol/ui/errors';
import {
  DescribeRemoteDesktopControlBlock,
  DescribeRemoteDesktopExit,
} from '../../../../common/remote-desktop';
import { CaptureInput, HasKeyboard } from './remote-desktop-capture';
import type { Box } from './remote-desktop-geometry';
import { PASTE_LIMIT_CHARS, RemoteDesktopInput } from './remote-desktop-input';
import { DetectKeyPlatform, LetGoLabel } from './remote-desktop-keys';
import { CreateViewerParts, SetStatusLine, type ViewerParts } from './remote-desktop-markup';
import { WireMenu } from './remote-desktop-menu';
import {
  BuildViewerModel,
  FollowScreen,
  FormatFigures,
  ParseQuality,
  PickScreen,
  ScreenOptions,
  type RemoteDesktopClient,
  type RemoteDesktopControlState,
  type RemoteDesktopFigures,
  type RemoteDesktopSessionState,
  type ViewerModel,
} from './remote-desktop-model';
import { RemoteDesktopPlayer } from './remote-desktop-player';
import { SECURE_ATTENTION, ShortcutsFor } from './remote-desktop-shortcuts';
import { DrawToolbar, type ToolbarState } from './remote-desktop-toolbar';

const QUALITY_STORAGE_KEY = 'showtrak.ui.remoteDesktopQuality';
const SAY_MS = 5000;
const CONTROL_ANSWER_MS = 6000;
// How long a session goes on in a window nobody can see (minimised, or behind
// another): long enough to look something up elsewhere and come back.
const UNSEEN_MS = 30_000;

export interface RemoteDesktopViewHooks {
  /** Whether Remote Desktop is on in this server's settings. */
  FeatureEnabled(): boolean;
  /** Filling the window, where the viewer does not fill it already. */
  Enlarge?: { Toggle(): void; IsEnlarged(): boolean };
}

type Early =
  | { Frame: RemoteDesktopFramePush }
  | { Event: RemoteDesktopEventPush }
  | { Exit: RemoteDesktopExitPush };

function StoredQuality(): RemoteDesktopQuality {
  try {
    return ParseQuality(localStorage.getItem(QUALITY_STORAGE_KEY));
  } catch {
    return 'auto';
  }
}

/** The error of a `[error, result]` answer, if it has one. */
function ErrorOf(Answer: unknown): string | null {
  return Array.isArray(Answer) && Answer[0] ? String(Answer[0]) : null;
}

export class RemoteDesktopView {
  readonly Parts: ViewerParts = CreateViewerParts();
  private readonly Stop = new AbortController();
  private readonly Unsubscribe: Array<() => void> = [];
  private readonly Observer: ResizeObserver;
  private readonly Platform = DetectKeyPlatform(navigator.userAgent);

  private Client: RemoteDesktopClient | null = null;
  private State: RemoteDesktopSessionState = 'idle';
  private SessionID: string | null = null;
  private Control: RemoteDesktopControlState = 'off';
  private Refused: RemoteDesktopControlBlock | null = null;
  private WasAllowed = false;
  private Desktop: RemoteDesktopStreamState | null = null;
  private Notice: string | null = null;
  private Figures: RemoteDesktopFigures | null = null;
  private Quality = StoredQuality();
  private Preset: RemoteDesktopPreset | null = null;
  private Screen: number | null = null;
  /** The monitor that number stood for: it keeps being shown when the numbers change. */
  private ScreenID: string | null = null;

  private Player: RemoteDesktopPlayer | null = null;
  private Input: RemoteDesktopInput | null = null;
  private Release: (() => void) | null = null;
  private Picture: Box | null = null;
  // What arrives for a session between the server opening it and this window
  // learning its id.
  private EarlyArrivals: Early[] = [];
  // Bumped whenever what is on screen stops belonging to the request in flight.
  private Token = 0;
  private SayTimer: ReturnType<typeof setTimeout> | null = null;
  /** Runs while the window cannot be seen; null once it has run out, too. */
  private UnseenTimer: ReturnType<typeof setTimeout> | null = null;
  private EndedUnseen = false;
  private ControlTimer: ReturnType<typeof setTimeout> | null = null;
  private Rendered = '';
  private Disposed = false;

  constructor(
    Host: HTMLElement,
    private readonly Hooks: RemoteDesktopViewHooks
  ) {
    Host.appendChild(this.Parts.Root);
    this.Observer = new ResizeObserver((Entries) => {
      const Pixels = Entries[Entries.length - 1]?.devicePixelContentBoxSize?.[0];
      if (Pixels) this.Player?.Resize({ Width: Pixels.inlineSize, Height: Pixels.blockSize });
      this.Layout();
    });
    this.Observer.observe(this.Parts.Pane, { box: 'device-pixel-content-box' });
    this.WireToolbar();
    this.Unsubscribe.push(
      window.API.OnRemoteDesktopFrame((Frame) => this.Arrive({ Frame })),
      window.API.OnRemoteDesktopEvent((Event) => this.Arrive({ Event })),
      window.API.OnRemoteDesktopExit((Exit) => this.Arrive({ Exit }))
    );
    this.Render();
  }

  // --- What the page asks ------------------------------------------------------

  /** Follow the client as the server reports it. */
  SetClient(Client: RemoteDesktopClient): void {
    // Control was allowed again on the client: a refusal from before is over.
    // Kept apart, as the page changes the client it has rather than the object.
    const Allowed = Client.RemoteDesktop?.Control === true;
    if (Allowed && !this.WasAllowed) this.Refused = null;
    this.WasAllowed = Allowed;
    this.Client = Client;
    const Screens = ScreenOptions(Client.DisplayList);
    this.Screen = FollowScreen(Screens, { Number: this.Screen, ID: this.ScreenID });
    this.Render();
  }

  get HasStarted(): boolean {
    return this.State !== 'idle';
  }

  get IsBlocked(): boolean {
    return this.Model().Blocked !== null;
  }

  get IsInControl(): boolean {
    return this.Control === 'on';
  }

  /** Show a screen: the one given, the one shown last, or the primary one. */
  Connect(ScreenNumber: number | null = this.Screen): void {
    this.Open(ScreenNumber).catch((Err: unknown) =>
      HandleNonFatalError('RemoteDesktop:Connect', Err)
    );
  }

  /** Let go of control: the session goes on, showing the screen only. */
  LetGo(): void {
    const Before = this.Control;
    if (Before === 'off') return;
    this.LeaveControl();
    if (this.SessionID) this.Ask(window.API.SetRemoteDesktopControl(this.SessionID, false));
    this.Render();
  }

  /**
   * Nobody is looking at the viewer: the session ends, rather than keep a
   * client working for nothing. Connect goes on.
   */
  Pause(): void {
    this.EndedUnseen = false;
    if (this.State !== 'connecting' && !this.SessionID) return;
    this.Token += 1;
    this.LeaveControl();
    if (this.SessionID) this.Ask(window.API.CloseRemoteDesktop(this.SessionID));
    this.SessionID = null;
    this.State = 'idle';
    this.Figures = null;
    this.ClearPicture();
    this.Render();
  }

  /** The page moved the viewer or changed around it. */
  Refresh(): void {
    this.Rendered = '';
    this.Render();
    this.Layout();
  }

  /** The viewer goes: the session with it, and everything it had running. */
  Dispose(): void {
    if (this.Disposed) return;
    this.Disposed = true;
    this.Token += 1;
    this.LeaveControl();
    if (this.SessionID) this.Ask(window.API.CloseRemoteDesktop(this.SessionID));
    this.SessionID = null;
    this.EarlyArrivals = [];
    this.Player?.Close();
    this.Player = null;
    for (const Off of this.Unsubscribe) Off();
    this.Observer.disconnect();
    this.Stop.abort();
    if (this.SayTimer) clearTimeout(this.SayTimer);
    if (this.UnseenTimer) clearTimeout(this.UnseenTimer);
    if (document.fullscreenElement === this.Parts.Root) void document.exitFullscreen();
    this.Parts.Root.remove();
  }

  // --- The session ---------------------------------------------------------------

  private async Open(ScreenNumber: number | null): Promise<void> {
    const { Client } = this;
    if (!Client || this.Disposed) return;
    const Mine = ++this.Token;
    this.EndedUnseen = false;
    this.LeaveControl();
    // Opening another session ends the one before it, which is also how the
    // screen is changed.
    this.SessionID = null;
    this.ClearPicture();
    this.State = 'connecting';
    this.Remember(PickScreen(ScreenOptions(Client.DisplayList), ScreenNumber));
    this.Notice = null;
    this.Refused = null;
    this.Desktop = null;
    this.Figures = null;
    this.Preset = null;
    this.EarlyArrivals = [];
    const { Quality } = this;
    this.Render();
    try {
      const [Err, Session] = await window.API.OpenRemoteDesktop(Client.UUID, {
        ScreenNumber: this.Screen,
        Quality,
      });
      if (Mine !== this.Token) {
        // The page moved on while this was opening: do not leave it running.
        if (Session) this.Ask(window.API.CloseRemoteDesktop(Session.SessionID));
        return;
      }
      if (Err || !Session) throw new Error(Err ? String(Err) : 'The session did not open.');
      this.SessionID = Session.SessionID;
      this.Remember(Session.ScreenNumber);
      this.State = 'waiting';
      this.StartPlayer(Session.SessionID);
      // Picked while this was on its way.
      if (this.Quality !== Quality) {
        this.Ask(window.API.SetRemoteDesktopQuality(Session.SessionID, this.Quality));
      }
      this.Render();
      const Held = this.EarlyArrivals;
      this.EarlyArrivals = [];
      for (const Arrival of Held) this.Arrive(Arrival);
    } catch (Err) {
      if (Mine !== this.Token) return;
      this.End(Err instanceof Error ? Err.message : String(Err));
    }
  }

  /** The screen to show, by its number and by which monitor that is just now. */
  private Remember(Screen: number | null): void {
    const Screens = ScreenOptions(this.Client?.DisplayList);
    this.Screen = Screen;
    this.ScreenID = Screens.find((Option) => Option.Number === Screen)?.ID ?? null;
  }

  /** An ended session leaves nothing to look at, and nothing of it in memory. */
  private ClearPicture(): void {
    this.Player?.Close();
    this.Player = null;
    this.Picture = null;
    this.Parts.Canvas.width = 1;
    this.Parts.Canvas.height = 1;
  }

  private StartPlayer(SessionID: string): void {
    this.ClearPicture();
    const Player = new RemoteDesktopPlayer(this.Parts.Canvas, {
      Acknowledge: (Seq) => window.API.AckRemoteDesktopFrame(SessionID, Seq),
      RequestKeyFrame: () => window.API.RequestRemoteDesktopKeyframe(SessionID),
      OnFirstPicture: () => {
        if (this.State === 'waiting') this.State = 'open';
        this.Render();
      },
      OnPlaced: (Picture) => {
        this.Picture = Picture;
        this.Layout();
      },
      OnFailed: () => {
        if (this.SessionID !== SessionID) return;
        this.Ask(window.API.CloseRemoteDesktop(SessionID));
        this.End('This computer cannot decode the picture (H.264).');
      },
      OnError: (Err) => HandleNonFatalError('RemoteDesktop:Decoder', Err),
    });
    this.Player = Player;
    const Scale = window.devicePixelRatio || 1;
    Player.Resize({
      Width: Math.floor(this.Parts.Pane.clientWidth * Scale),
      Height: Math.floor(this.Parts.Pane.clientHeight * Scale),
    });
  }

  private Arrive(Arrival: Early): void {
    const Content =
      'Frame' in Arrival ? Arrival.Frame : 'Event' in Arrival ? Arrival.Event : Arrival.Exit;
    if (!Content || this.Disposed) return;
    if (Content.SessionID !== this.SessionID) {
      if (this.State === 'connecting') this.EarlyArrivals.push(Arrival);
      return;
    }
    if ('Frame' in Arrival) this.Player?.Push(Arrival.Frame);
    else if ('Event' in Arrival) this.HandleEvent(Arrival.Event);
    else {
      const { Exit } = Arrival;
      this.End(Exit.Reason === 'closed' ? null : DescribeRemoteDesktopExit(Exit));
    }
  }

  private HandleEvent(Event: RemoteDesktopEventPush): void {
    if (Event.Type === 'config') this.Player?.Configure(Event.Config);
    else if (Event.Type === 'state') this.Desktop = Event.State;
    else if (Event.Type === 'control') this.ControlAnswered(Event.On, Event.Reason);
    else if (Event.Type === 'preset') {
      // Another choice's answer, when a new one has been made since.
      if (Event.Quality === this.Quality) this.Preset = Event.Preset;
    } else if (Event.Type === 'stats') {
      this.Figures = { Fps: Event.Fps, Kbps: Event.Kbps, LatencyMs: Event.LatencyMs };
      // Once a second, and nothing else on the page depends on it.
      this.Parts.Figures.textContent = FormatFigures(this.Figures);
      return;
    }
    this.Render();
  }

  /** The session is over: why, or null when that is what the operator asked for. */
  private End(Notice: string | null): void {
    this.LeaveControl();
    this.SessionID = null;
    this.State = 'ended';
    this.Notice = Notice;
    this.Figures = null;
    this.ClearPicture();
    this.Render();
  }

  // --- Control ---------------------------------------------------------------------

  private TakeControl(): void {
    if (!this.SessionID || this.Control !== 'off' || !this.Model().CanTakeControl) return;
    this.Control = 'asked';
    this.ControlTimer = setTimeout(() => {
      this.LetGo();
      this.Say('The client did not answer.');
    }, CONTROL_ANSWER_MS);
    this.Ask(window.API.SetRemoteDesktopControl(this.SessionID, true), () => this.LetGo());
    this.Render();
  }

  private ControlAnswered(On: boolean, Reason: RemoteDesktopControlBlock | null): void {
    if (!On) {
      const Before = this.Control;
      this.LeaveControl();
      this.Refused = Reason;
      if (Reason && Before !== 'off') this.Say(DescribeRemoteDesktopControlBlock(Reason));
      return;
    }
    // Let go of again before the answer came.
    if (this.Control !== 'asked' || !this.SessionID) return;
    this.StopControlTimer();
    this.Control = 'on';
    this.Refused = null;
    const { SessionID } = this;
    this.Input = new RemoteDesktopInput(
      (Events) => window.API.SendRemoteDesktopInput(SessionID, Events),
      this.Platform
    );
    this.Release = CaptureInput({
      Stage: this.Parts.Stage,
      Overlay: this.Parts.Overlay,
      PictureBox: () => {
        const { left, top, width, height } = this.Parts.Canvas.getBoundingClientRect();
        return { X: left, Y: top, Width: width, Height: height };
      },
      Input: this.Input,
      OnLetGo: () => this.LetGo(),
      OnKeyboard: () => this.Render(),
    });
    this.Parts.Stage.focus({ preventScroll: true });
    this.KeepSystemKeys();
  }

  /** Hand back mouse and keyboard, everything held down let go first. */
  private LeaveControl(): void {
    this.StopControlTimer();
    this.Control = 'off';
    this.Release?.();
    this.Release = null;
    this.Input = null;
    this.KeepSystemKeys();
  }

  private StopControlTimer(): void {
    if (this.ControlTimer) clearTimeout(this.ControlTimer);
    this.ControlTimer = null;
  }

  // Escape, the Windows key and Alt+Tab go to the client too, but only while it
  // has the whole screen: that is the only time a page may ask for them.
  private KeepSystemKeys(): void {
    const { keyboard: Keyboard } = navigator as Navigator & {
      keyboard?: { lock(): Promise<void>; unlock(): void };
    };
    if (!Keyboard) return;
    if (this.Control === 'on' && document.fullscreenElement === this.Parts.Root) {
      Keyboard.lock().catch((Err: unknown) => HandleNonFatalError('RemoteDesktop:KeyLock', Err));
    } else {
      Keyboard.unlock();
    }
  }

  private SendKeys(Codes: string): void {
    if (!this.SessionID || !this.Input) return;
    this.Parts.Stage.focus({ preventScroll: true });
    if (Codes === SECURE_ATTENTION) {
      this.Input.LetGo();
      this.Ask(window.API.SendRemoteDesktopSecureAttention(this.SessionID));
    } else this.Input.Shortcut(Codes);
  }

  private async PasteAsText(): Promise<void> {
    const { Input } = this;
    if (!Input) return;
    let Text = '';
    try {
      Text = await navigator.clipboard.readText();
    } catch (Err) {
      HandleNonFatalError('RemoteDesktop:Paste', Err);
      this.Say('The clipboard could not be read.');
      return;
    }
    if (Input !== this.Input) return;
    this.Parts.Stage.focus({ preventScroll: true });
    if (!Text) this.Say('There is no text on the clipboard.');
    else if (Text.length > PASTE_LIMIT_CHARS) {
      const Limit = PASTE_LIMIT_CHARS.toLocaleString('en-GB');
      this.Say(`The clipboard has more than ${Limit} characters.`);
    } else Input.Text(Text);
  }

  // --- Toolbar -----------------------------------------------------------------------

  private WireToolbar(): void {
    const { Parts } = this;
    const { signal } = this.Stop;
    const OnClick = (Button: HTMLElement, Run: (Event: MouseEvent) => void) =>
      Button.addEventListener('click', Run, { signal });

    Parts.Screen.addEventListener(
      'change',
      () => {
        const Number_ = Number(Parts.Screen.value) || null;
        if (this.State === 'idle' || this.State === 'ended') this.Remember(Number_);
        else this.Connect(Number_);
      },
      { signal }
    );
    WireMenu(
      Parts.Quality,
      Parts.QualityMenu,
      (Item) => this.ChooseQuality(Item.dataset.quality ?? ''),
      signal
    );
    WireMenu(Parts.Keys, Parts.KeysMenu, (Item) => this.SendKeys(Item.dataset.codes ?? ''), signal);
    OnClick(Parts.View, () => this.LetGo());
    OnClick(Parts.Control, () => this.TakeControl());
    OnClick(Parts.Paste, () => void this.PasteAsText());
    OnClick(Parts.Identify, () => {
      const { Client } = this;
      if (!Client) return;
      const Call = Client.Identifying ? 'StopIdentifyingClient' : 'IdentifyClient';
      this.Ask(window.API[Call](Client.UUID));
    });
    OnClick(Parts.Enlarge, () => {
      this.Hooks.Enlarge?.Toggle();
      this.Refresh();
      if (this.Control === 'on') Parts.Stage.focus({ preventScroll: true });
    });
    OnClick(Parts.FullScreen, () => void this.ToggleFullScreen());
    OnClick(Parts.Reconnect, () => {
      this.Connect();
      // The button goes, and the keyboard would be left nowhere.
      Parts.Stage.focus({ preventScroll: true });
    });
    OnClick(Parts.Toggle, (Event) => {
      // The second click of a double click is no answer to what the first one did.
      if (Event.detail > 1) return;
      if (this.State === 'connecting') this.Pause();
      else if (!this.SessionID) this.Connect();
      // The server answers with the session's exit, which is what updates this.
      else this.Ask(window.API.CloseRemoteDesktop(this.SessionID));
    });
    document.addEventListener('visibilitychange', () => this.VisibilityChanged(), { signal });
    document.addEventListener('fullscreenchange', () => this.FullScreenChanged(), { signal });
    // The client's screen is not a part of this app: no menu of ours on it.
    Parts.Stage.addEventListener(
      'contextmenu',
      (Event) => {
        Event.preventDefault();
        Event.stopPropagation();
      },
      { signal }
    );
    // In control, a key pressed on the toolbar works the toolbar and nothing
    // behind it. Escape is the page's to decide about.
    Parts.Root.addEventListener(
      'keydown',
      (Event) => {
        if (this.Control !== 'off' && Event.key !== 'Escape') Event.stopPropagation();
      },
      { signal }
    );
  }

  private ChooseQuality(Value: string): void {
    this.Quality = ParseQuality(Value);
    this.Preset = null;
    try {
      localStorage.setItem(QUALITY_STORAGE_KEY, this.Quality);
    } catch {
      /* intentional: it is chosen for now, and not remembered */
    }
    if (this.SessionID) {
      this.Ask(window.API.SetRemoteDesktopQuality(this.SessionID, this.Quality));
    }
    if (this.Control === 'on') this.Parts.Stage.focus({ preventScroll: true });
    this.Render();
  }

  private async ToggleFullScreen(): Promise<void> {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await this.Parts.Root.requestFullscreen();
    } catch (Err) {
      HandleNonFatalError('RemoteDesktop:FullScreen', Err);
      this.Say('Full screen is not available.');
    }
  }

  // A window nobody can see is as good as a closed one, after a while: the
  // session ends, and opens again when the window comes back.
  private VisibilityChanged(): void {
    if (this.UnseenTimer) clearTimeout(this.UnseenTimer);
    this.UnseenTimer = null;
    if (!document.hidden) {
      if (this.EndedUnseen) this.Connect();
      return;
    }
    this.Player?.Unseen();
    this.UnseenTimer = setTimeout(() => {
      this.UnseenTimer = null;
      if (this.State !== 'connecting' && !this.SessionID) return;
      this.Pause();
      this.EndedUnseen = true;
    }, UNSEEN_MS);
  }

  private FullScreenChanged(): void {
    this.KeepSystemKeys();
    this.Refresh();
    if (this.Control === 'on') this.Parts.Stage.focus({ preventScroll: true });
  }

  /** Something the operator should know, over the picture, gone by itself. */
  private Say(Text: string): void {
    if (this.Disposed) return;
    this.Parts.Say.textContent = Text;
    this.Parts.Say.classList.remove('d-none');
    if (this.SayTimer) clearTimeout(this.SayTimer);
    this.SayTimer = setTimeout(() => {
      this.SayTimer = null;
      this.Parts.Say.classList.add('d-none');
    }, SAY_MS);
  }

  /** A request whose only interesting answer is that it failed. */
  private Ask(Request: Promise<unknown>, OnError?: () => void): void {
    Request.then((Answer) => {
      const Err = ErrorOf(Answer);
      if (!Err || this.Disposed) return;
      this.Say(Err);
      OnError?.();
    }).catch((Err: unknown) => {
      HandleNonFatalError('RemoteDesktop:Request', Err);
      if (!this.Disposed) OnError?.();
    });
  }

  // --- Drawing -------------------------------------------------------------------------

  private Model(): ViewerModel {
    return BuildViewerModel({
      Client: this.Client,
      FeatureEnabled: this.Hooks.FeatureEnabled(),
      State: this.State,
      Control: this.Control,
      Refused: this.Refused,
      Desktop: this.Desktop,
      Notice: this.Notice,
      LetGoKeys: LetGoLabel(this.Platform),
      HasKeyboard: this.Control === 'on' && HasKeyboard(this.Parts.Stage),
    });
  }

  /** Put the picture, and the frame round it, where the player says it belongs. */
  private Layout(): void {
    const { Picture, Parts } = this;
    if (!Picture) return;
    const Scale = window.devicePixelRatio || 1;
    const Pane = Parts.Pane.getBoundingClientRect();
    // The pane itself can lie between two of the screen's pixels.
    const Snap = (Edge: number) => Math.round(Edge * Scale) - Edge * Scale;
    const Style = {
      left: `${(Picture.X + Snap(Pane.left)) / Scale}px`,
      top: `${(Picture.Y + Snap(Pane.top)) / Scale}px`,
      width: `${Picture.Width / Scale}px`,
      height: `${Picture.Height / Scale}px`,
    };
    Object.assign(Parts.Canvas.style, Style);
    Object.assign(Parts.Frame.style, Style);
  }

  private Render(): void {
    if (this.Disposed) return;
    const Model = this.Model();
    const Screens = ScreenOptions(this.Client?.DisplayList);
    const FullScreen = document.fullscreenElement === this.Parts.Root;
    const Extra: ToolbarState = {
      Screens,
      Shown: PickScreen(Screens, this.Screen),
      Quality: this.Quality,
      Preset: this.Preset,
      Shortcuts: ShortcutsFor(this.Client?.OperatingSystem),
      Online: !!this.Client?.Online,
      Identifying: !!this.Client?.Identifying,
      CanEnlarge: !!this.Hooks.Enlarge,
      Enlarged: this.Hooks.Enlarge?.IsEnlarged() ?? false,
      FullScreen,
      Asked: this.Control === 'asked',
      LetGoKeys: LetGoLabel(this.Platform),
    };
    // Every report about the client comes through here, once a second and more.
    const Signature = JSON.stringify([Model, Extra]);
    if (Signature === this.Rendered) return;
    this.Rendered = Signature;
    this.RenderPicture(Model);
    this.RenderStatus(Model, Extra.Enlarged || FullScreen);
    DrawToolbar(this.Parts, Model, Extra);
    if (!this.Figures) this.Parts.Figures.textContent = '';
  }

  private RenderPicture(Model: ViewerModel): void {
    const { Parts } = this;
    Parts.Root.classList.toggle('is-in-control', Model.InControl);
    Parts.Root.classList.toggle('has-picture', this.Picture !== null && !Model.Overlay);

    const { Overlay } = Model;
    Parts.Overlay.classList.toggle('d-none', Overlay === null);
    if (Overlay) {
      Parts.Spinner.classList.toggle('d-none', Overlay.Kind !== 'busy');
      Parts.OverlayText.textContent = Overlay.Text;
      Parts.Reconnect.classList.toggle('d-none', !Overlay.Button);
      Parts.Reconnect.textContent = Overlay.Button?.Label ?? '';
      Parts.Reconnect.disabled = Overlay.Button?.Disabled ?? false;
    }
  }

  // With the whole window or screen to itself there is nothing else left to say
  // whose screen this is.
  private RenderStatus(Model: ViewerModel, Alone: boolean): void {
    const { Parts, Client } = this;
    const Name = (Alone && (Client?.Nickname || Client?.Hostname)) || '';
    SetStatusLine(Parts.Status, Name, Model.Status);
    SetStatusLine(Parts.Handle, Name, Model.Status);
    Parts.Status.title = Parts.Status.textContent ?? '';
  }
}
