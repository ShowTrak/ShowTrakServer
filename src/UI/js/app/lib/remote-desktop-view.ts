// Remote Desktop: one client's screen, live, with its toolbar. Used by the
// client's view modal (client-info-remote-desktop.ts), by the wall
// (remote-desktop-wall.ts) and by a client's own window (remote-desktop-popout.ts),
// so it knows none of them, nor the rest of the app: what it needs from its page
// comes in as hooks.
//
// A session opens showing the screen only. Control is a choice of the
// operator's, made again for every client, and kept when another of its monitors is
// shown. The decoder, the listeners and the last picture live as long as the viewer:
// Dispose leaves nothing running.
import type {
  RemoteDesktopAttention,
  RemoteDesktopControlBlock,
  RemoteDesktopEventPush,
  RemoteDesktopExitPush,
  RemoteDesktopFramePush,
  RemoteDesktopPreset,
  RemoteDesktopSessionView,
  RemoteDesktopStreamState,
} from '@showtrak/protocol';
import { HandleNonFatalError } from '@showtrak/protocol/ui/errors';
import {
  DescribeRemoteDesktopControlBlock,
  DescribeRemoteDesktopExit,
} from '../../../../common/remote-desktop';
import { RemoteDesktopControl } from './remote-desktop-control';
import { RemoteDesktopFiles } from './remote-desktop-files';
import type { Box, Size } from './remote-desktop-geometry';
import { DrawNote, DrawPicture, PlacePicture } from './remote-desktop-draw';
import { RemoteDesktopIsland } from './remote-desktop-island';
import { DetectKeyPlatform, LetGoLabel } from './remote-desktop-keys';
import { CreateViewerParts, SetText, type ViewerParts } from './remote-desktop-markup';
import { WireMenu } from './remote-desktop-menu';
import {
  BuildViewerModel,
  FollowScreen,
  FormatFigures,
  ParseQuality,
  PickScreen,
  ScreenOptions,
  type RemoteDesktopClient,
  type RemoteDesktopFigures,
  type RemoteDesktopSessionState,
  type ViewerModel,
} from './remote-desktop-model';
import {
  ErrorOf,
  IsAtTopOfScreen,
  ReadPaste,
  StoredPinned,
  StoredQuality,
  StorePinned,
  StoreQuality,
  ToggleFullScreen,
} from './remote-desktop-page';
import { RemoteDesktopPlayer } from './remote-desktop-player';
import { CreateScreenPicker, type ScreenPicker } from './remote-desktop-screens';
import { SECURE_ATTENTION, ShortcutsFor } from './remote-desktop-shortcuts';
import { LabelIcons } from './remote-desktop-popover';
import { DrawToolbar, type ToolbarState } from './remote-desktop-toolbar';

const SAY_MS = 5000;
export interface RemoteDesktopViewHooks {
  /** Whether Remote Desktop is on in this server's settings. */
  FeatureEnabled(): boolean;
  /** Filling the window, where the viewer does not fill it already. */
  Enlarge?: { Toggle(): void; IsEnlarged(): boolean };
  /** The page is this client's own window: the viewer has all of it. */
  IsPopout?: boolean;
  /** The session goes on in another window. */
  OnMoved?(): void;
  /** Control was taken, or let go of. */
  OnControl?(On: boolean): void;
  /** The shape of the monitor being shown, in its own pixels if they are known. */
  OnMonitor?(Pixels: Size | null): void;
}

type Early =
  | { Frame: RemoteDesktopFramePush }
  | { Event: RemoteDesktopEventPush }
  | { Exit: RemoteDesktopExitPush };

export class RemoteDesktopView {
  readonly Parts: ViewerParts = CreateViewerParts();
  private readonly Stop = new AbortController();
  private readonly Unsubscribe: Array<() => void> = [];
  private readonly Observer: ResizeObserver;
  private readonly Platform = DetectKeyPlatform(navigator.userAgent);
  private readonly Island: RemoteDesktopIsland;
  private readonly Control: RemoteDesktopControl;
  private readonly Screens: ScreenPicker;
  private readonly Files: RemoteDesktopFiles;

  private Client: RemoteDesktopClient | null = null;
  private State: RemoteDesktopSessionState = 'idle';
  private SessionID: string | null = null;
  private WasAllowed = false;
  private Desktop: RemoteDesktopStreamState | null = null;
  private Notice: string | null = null;
  private Figures: RemoteDesktopFigures | null = null;
  private Quality = StoredQuality();
  private Pinned = StoredPinned();
  private Preset: RemoteDesktopPreset | null = null;
  private Screen: number | null = null;
  /** The monitor that number stood for: it keeps being shown when the numbers change. */
  private ScreenID: string | null = null;

  private Player: RemoteDesktopPlayer | null = null;
  private Picture: Box | null = null;
  // What arrives for a session between the server opening it and this window
  // learning its id.
  private EarlyArrivals: Early[] = [];
  // Bumped whenever what is on screen stops belonging to the request in flight.
  private Token = 0;
  private SayTimer: ReturnType<typeof setTimeout> | null = null;
  /** What the server was last told about this session, for it to send fewer pictures. */
  private Attention: RemoteDesktopAttention | null = null;
  private Rendered = '';
  /** What the page was last told about control. */
  private ToldControl = false;
  private Disposed = false;

  constructor(
    Host: HTMLElement,
    private readonly Hooks: RemoteDesktopViewHooks
  ) {
    Host.appendChild(this.Parts.Root);
    this.Observer = new ResizeObserver((Entries) => {
      const Pixels = Entries[Entries.length - 1]?.devicePixelContentBoxSize?.[0];
      if (Pixels) this.Player?.Resize({ Width: Pixels.inlineSize, Height: Pixels.blockSize });
      const IsUnderMenuBar = this.Platform === 'mac' && IsAtTopOfScreen(this.Parts.Root);
      this.Parts.Root.classList.toggle('is-below-menu-bar', IsUnderMenuBar);
      this.Layout();
    });
    this.Observer.observe(this.Parts.Pane, { box: 'device-pixel-content-box' });
    const { signal } = this.Stop;
    this.Screens = CreateScreenPicker(
      this.Parts.Screens,
      this.Parts.Popover,
      (Number, ByKeyboard) => this.PickScreen(Number, ByKeyboard),
      signal
    );
    LabelIcons(this.Parts.Top, this.Parts.Popover, signal);
    const FileHooks = {
      Say: (Text: string) => this.Say(Text),
      OnClosed: () => this.GiveKeyboardBack(),
    };
    this.Files = new RemoteDesktopFiles(this.Parts.Root, this.Parts.Popover, FileHooks, signal);
    this.Control = new RemoteDesktopControl(this.Parts, this.Platform, {
      Send: (Events) => {
        if (this.SessionID) window.API.SendRemoteDesktopInput(this.SessionID, Events);
      },
      OnLetGo: () => this.LetGo(),
      OnNoAnswer: () => {
        this.LetGo();
        this.Say('The client did not answer.');
      },
    });
    this.Island = new RemoteDesktopIsland(
      this.Parts,
      () => this.Control.State !== 'off',
      () => this.Screens.HidePopover(),
      signal
    );
    this.WireToolbar();
    this.WireStage();
    this.Unsubscribe.push(
      window.API.OnRemoteDesktopFrame((Frame) => this.Arrive({ Frame })),
      window.API.OnRemoteDesktopEvent((Event) => this.Arrive({ Event })),
      window.API.OnRemoteDesktopExit((Exit) => this.Arrive({ Exit }))
    );
    this.Render();
    this.Island.Reveal();
  }

  // --- What the page asks ------------------------------------------------------

  /** Follow the client as the server reports it. */
  SetClient(Client: RemoteDesktopClient): void {
    // Control was allowed again on the client: a refusal from before is over.
    // Kept apart, as the page changes the client it has rather than the object.
    const Allowed = Client.RemoteDesktop?.Control === true;
    if (Allowed && !this.WasAllowed) this.Control.Refused = null;
    this.WasAllowed = Allowed;
    this.Client = Client;
    this.Files.SetClient(Client);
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
    return this.Control.State === 'on';
  }

  /** Show a screen: the one given, the one shown last, or the primary one. */
  Connect(ScreenNumber: number | null = this.Screen): void {
    this.Open(ScreenNumber).catch((Err: unknown) =>
      HandleNonFatalError('RemoteDesktop:Connect', Err)
    );
  }

  /** Let go of control: the session goes on, showing the screen only. */
  LetGo(): void {
    if (this.Control.State === 'off') return;
    this.Control.Leave();
    if (this.SessionID) this.Ask(window.API.SetRemoteDesktopControl(this.SessionID, false));
    this.Attend();
    this.Render();
  }

  /**
   * Nobody is looking at the viewer: the session ends, rather than keep a
   * client working for nothing. Connect goes on.
   */
  Pause(): void {
    if (this.State !== 'connecting' && !this.SessionID) return;
    this.Token += 1;
    if (this.SessionID) this.Ask(window.API.CloseRemoteDesktop(this.SessionID));
    this.Rest('idle', null);
  }

  /**
   * Go on with the session the client has open in another window, or open one if it
   * has none.
   */
  TakeOver(ScreenNumber: number | null = this.Screen): void {
    const Carry = async (): Promise<void> => {
      const { Client } = this;
      if (!Client) return;
      const Carried = await this.Begin(ScreenNumber, () =>
        window.API.TakeOverRemoteDesktop(Client.UUID)
      );
      if (Carried === 'none') await this.Open(ScreenNumber);
    };
    Carry().catch((Err: unknown) => HandleNonFatalError('RemoteDesktop:TakeOver', Err));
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
    this.Control.Leave();
    if (this.SessionID) this.Ask(window.API.CloseRemoteDesktop(this.SessionID));
    this.SessionID = null;
    this.EarlyArrivals = [];
    this.Player?.Close();
    this.Player = null;
    for (const Off of this.Unsubscribe) Off();
    this.Observer.disconnect();
    this.Stop.abort();
    if (this.SayTimer) clearTimeout(this.SayTimer);
    if (document.fullscreenElement === this.Parts.Root) void document.exitFullscreen();
    this.Parts.Root.remove();
  }

  // --- The session ---------------------------------------------------------------

  private async Open(ScreenNumber: number | null): Promise<void> {
    const { Client } = this;
    if (!Client) return;
    const { Quality } = this;
    // Opening another session ends the one before it, which is also how the
    // screen is changed.
    const Opened = await this.Begin(ScreenNumber, () =>
      window.API.OpenRemoteDesktop(Client.UUID, { ScreenNumber: this.Screen, Quality })
    );
    if (Opened === 'none') this.Rest('ended', 'The session did not open.');
    // Picked while this was on its way.
    if (Opened === 'open' && this.SessionID && this.Quality !== Quality) {
      this.Ask(window.API.SetRemoteDesktopQuality(this.SessionID, this.Quality));
    }
  }

  /**
   * Get a session from the server and show it. `none` when the server had none to
   * give; `over` when it failed, which is said in place of the picture, or when
   * something else was asked for meanwhile.
   */
  private async Begin(
    ScreenNumber: number | null,
    Request: () => Promise<
      [error: string | null, value: (RemoteDesktopSessionView & { InControl?: boolean }) | null]
    >
  ): Promise<'open' | 'none' | 'over'> {
    if (this.Disposed) return 'over';
    const Mine = ++this.Token;
    this.Rest('connecting', null);
    this.Remember(PickScreen(ScreenOptions(this.Client?.DisplayList), ScreenNumber));
    this.Control.Refused = null;
    this.Desktop = null;
    this.Preset = null;
    this.EarlyArrivals = [];
    this.Render();
    try {
      const [Err, Session] = await Request();
      if (Mine !== this.Token) {
        // The page moved on while this was opening: do not leave it running.
        if (Session) this.Ask(window.API.CloseRemoteDesktop(Session.SessionID));
        return 'over';
      }
      if (Err) throw new Error(String(Err));
      if (!Session) return 'none';
      this.SessionID = Session.SessionID;
      this.Remember(Session.ScreenNumber);
      this.State = 'waiting';
      this.StartPlayer(Session.SessionID);
      this.Attention = null;
      this.Attend();
      // Taken over with control: it is confirmed by an event, as if asked for here.
      if (Session.InControl) this.Control.Await();
      this.Render();
      const Held = this.EarlyArrivals;
      this.EarlyArrivals = [];
      for (const Arrival of Held) this.Arrive(Arrival);
      return 'open';
    } catch (Err) {
      if (Mine === this.Token) this.Rest('ended', Err instanceof Error ? Err.message : String(Err));
      return 'over';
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
  }

  private StartPlayer(SessionID: string): void {
    this.ClearPicture();
    const Player = new RemoteDesktopPlayer(this.Parts, {
      Acknowledge: (Seq, Dropped) => window.API.AckRemoteDesktopFrame(SessionID, Seq, Dropped),
      RequestKeyFrame: () => window.API.RequestRemoteDesktopKeyframe(SessionID),
      OnFirstPicture: () => {
        if (this.State === 'waiting') this.State = 'open';
        // Not before: nobody should click on a monitor they cannot see yet.
        if (this.Control.Carried) this.AskForControl();
        this.Render();
      },
      OnPlaced: (Picture) => {
        const First = !this.Picture;
        this.Picture = Picture;
        this.Layout();
        // After the picture itself, where the dialog was still opening round it.
        if (First) this.Render();
      },
      OnFailed: () => {
        if (this.SessionID !== SessionID) return;
        this.Ask(window.API.CloseRemoteDesktop(SessionID));
        this.Rest('ended', 'This computer cannot decode the picture (H.264).');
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
      const Moved = Exit.Reason === 'moved';
      const Told = !Moved && Exit.Reason !== 'closed';
      this.Rest(Moved ? 'idle' : 'ended', Told ? DescribeRemoteDesktopExit(Exit) : null);
      if (Moved) this.Hooks.OnMoved?.();
    }
  }

  private HandleEvent(Event: RemoteDesktopEventPush): void {
    if (Event.Type === 'config') this.Player?.Configure(Event.Config);
    else if (Event.Type === 'state') this.DesktopChanged(Event.State);
    else if (Event.Type === 'control') this.ControlAnswered(Event.On, Event.Reason);
    else if (Event.Type === 'preset') {
      // Another choice's answer, when a new one has been made since.
      if (Event.Quality === this.Quality) this.Preset = Event.Preset;
    } else if (Event.Type === 'stats') {
      this.Figures = { Fps: Event.Fps, LatencyMs: Event.LatencyMs };
      // Once a second, and nothing else on the page depends on it.
      this.RenderFigures();
      return;
    }
    this.Render();
  }

  private DesktopChanged(Desktop: RemoteDesktopStreamState): void {
    // What is typed goes nowhere from here on, and the island says why.
    if (Desktop.elevated && !this.Desktop?.elevated && this.IsInControl) this.Island.Reveal();
    this.Desktop = Desktop;
  }

  /**
   * No session here (any more), or not yet. The notice is why, or null when that is
   * what the operator asked for.
   */
  private Rest(State: 'idle' | 'connecting' | 'ended', Notice: string | null): void {
    this.Control.Leave();
    this.SessionID = null;
    this.State = State;
    this.Notice = Notice;
    this.Figures = null;
    this.ClearPicture();
    this.Render();
  }

  // --- Control ---------------------------------------------------------------------

  private TakeControl(): void {
    if (!this.SessionID || this.Control.State !== 'off' || !this.Model().CanTakeControl) return;
    this.AskForControl();
    this.Render();
  }

  private AskForControl(): void {
    if (!this.SessionID) return;
    this.Control.Await();
    this.Ask(window.API.SetRemoteDesktopControl(this.SessionID, true), () => this.LetGo());
  }

  private ControlAnswered(On: boolean, Reason: RemoteDesktopControlBlock | null): void {
    const Before = this.Control.State;
    if (!On) {
      this.Control.Leave();
      this.Control.Refused = Reason;
      if (Reason && Before !== 'off') this.Say(DescribeRemoteDesktopControlBlock(Reason));
      return;
    }
    // Let go of again before the answer came.
    if (Before !== 'asked' || !this.SessionID) return;
    this.Control.Take();
    this.Attend();
    // Said when it was first taken.
    if (!this.Control.Carried) this.Island.TellHowToLetGo();
    this.Control.Carried = false;
  }

  /** To the picture, which is where the operator is at work. */
  private GiveKeyboardBack(): void {
    this.Parts.Stage.focus({ preventScroll: true });
  }

  private SendKeys(Codes: string): void {
    const { Input } = this.Control;
    if (!this.SessionID || !Input) return;
    this.GiveKeyboardBack();
    if (Codes === SECURE_ATTENTION) {
      Input.LetGo();
      this.Ask(window.API.SendRemoteDesktopSecureAttention(this.SessionID));
    } else Input.Shortcut(Codes);
  }

  private async PasteAsText(): Promise<void> {
    const { Input } = this.Control;
    if (!Input) return;
    const Paste = await ReadPaste();
    if (Input !== this.Control.Input) return;
    this.GiveKeyboardBack();
    if ('Text' in Paste) Input.Text(Paste.Text);
    else this.Say(Paste.Why);
  }

  // --- Toolbar -----------------------------------------------------------------------

  private WireToolbar(): void {
    const { Parts } = this;
    const { signal } = this.Stop;
    // Whatever a button does, the keyboard then goes back to the picture; but not from
    // somebody who works the toolbar with it.
    const OnClick = (Button: HTMLElement, Run: () => void) =>
      Button.addEventListener(
        'click',
        (Event) => {
          Run();
          if (Event.detail > 0 || this.Control.State !== 'off') this.GiveKeyboardBack();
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
    OnClick(Parts.Pin, () => {
      this.Pinned = !this.Pinned;
      StorePinned(this.Pinned);
      this.Render();
    });
    OnClick(Parts.PopOut, () => void this.PopOut());
    OnClick(Parts.Enlarge, () => {
      this.Hooks.Enlarge?.Toggle();
      this.Refresh();
    });
    OnClick(Parts.FullScreen, () => {
      void ToggleFullScreen(Parts.Root).then((Done) => {
        if (!Done) this.Say('Full screen is not available.');
      });
    });
    OnClick(Parts.Reconnect, () => {
      if (this.Model().Overlay?.Button?.Action === 'show-window') void this.PopOut();
      else this.Connect();
    });
    OnClick(Parts.Disconnect, () => {
      if (this.State === 'connecting') this.Pause();
      // The server answers with the session's exit, which is what updates this.
      else if (this.SessionID) this.Ask(window.API.CloseRemoteDesktop(this.SessionID));
    });
  }

  private WireStage(): void {
    const { Parts } = this;
    const { signal } = this.Stop;
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) this.Player?.Unseen();
        this.Attend();
      },
      { signal }
    );
    for (const Type of ['focus', 'blur']) {
      window.addEventListener(Type, () => this.Attend(), { signal });
    }
    for (const Type of ['pointerenter', 'pointerleave']) {
      Parts.Stage.addEventListener(Type, () => this.Attend(), { signal });
    }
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
        if (this.Control.State !== 'off' && Event.key !== 'Escape') Event.stopPropagation();
      },
      { signal }
    );
  }

  private PickScreen(Number: number, ByKeyboard: boolean): void {
    if (this.State === 'idle' || this.State === 'ended') {
      this.Remember(Number);
      this.Render();
    } else {
      const Keep = this.Control.State !== 'off';
      this.Connect(Number);
      if (Keep) this.Control.Carry();
      this.Render();
    }
    // The next arrow key is for the slider again.
    if (!ByKeyboard) this.GiveKeyboardBack();
  }

  private ChooseQuality(Value: string): void {
    this.Quality = ParseQuality(Value);
    this.Preset = null;
    StoreQuality(this.Quality);
    if (this.SessionID) {
      this.Ask(window.API.SetRemoteDesktopQuality(this.SessionID, this.Quality));
    }
    this.GiveKeyboardBack();
    this.Render();
  }

  /**
   * Into a window of its own, session and all. It goes on here until that window is
   * there to take it over, but without mouse and keyboard: a key that went down here
   * could not be let go of there.
   */
  private async PopOut(): Promise<void> {
    const { Client } = this;
    if (!Client) return;
    if (this.Control.Carried) this.AskForControl();
    this.Control.Detach();
    if (document.fullscreenElement) await document.exitFullscreen();
    const Err = ErrorOf(await window.API.PopOutRemoteDesktop(Client.UUID, this.Screen));
    if (!Err) return;
    this.LetGo();
    this.Say(Err);
  }

  /**
   * How closely it is being watched, for the server: a client has no need to send 30
   * pictures a second to a window that is not the selected one, and hardly any to one
   * that cannot be seen. The session goes on in either.
   */
  private Attend(): void {
    if (!this.SessionID) return;
    // At work in it with the mouse, which needs no click first to scroll.
    const AtWork = this.IsInControl && this.Parts.Stage.matches(':hover');
    const Seen = document.hasFocus() || AtWork ? 'active' : 'background';
    const Attention = document.hidden ? 'hidden' : Seen;
    if (Attention === this.Attention) return;
    this.Attention = Attention;
    window.API.SetRemoteDesktopAttention(this.SessionID, Attention);
  }

  private FullScreenChanged(): void {
    this.Control.KeepSystemKeys();
    this.Refresh();
    this.Island.Reveal();
    this.GiveKeyboardBack();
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
      Control: this.Control.State,
      Refused: this.Control.Refused,
      Desktop: this.Desktop,
      Notice: this.Notice,
      LetGoKeys: LetGoLabel(this.Platform),
      IsPopout: this.Hooks.IsPopout === true,
    });
  }

  private Layout(): void {
    if (this.Picture) PlacePicture(this.Parts, this.Picture);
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
      CanPopOut: !this.Hooks.IsPopout,
      CanEnlarge: !!this.Hooks.Enlarge,
      Enlarged: this.Hooks.Enlarge?.IsEnlarged() ?? false,
      FullScreen,
      Pinned: this.Pinned,
      Asked: this.Control.State === 'asked',
      LetGoKeys: LetGoLabel(this.Platform),
    };
    // Every report about the client comes through here, once a second and more.
    const Signature = JSON.stringify([Model, Extra, this.Picture !== null]);
    if (Signature === this.Rendered) return;
    this.Rendered = Signature;
    // Not reported yet by a client that has just come online: then the picture tells.
    const { Pixels } = Screens.find((Screen) => Screen.Number === Extra.Shown) ?? {};
    this.Hooks.OnMonitor?.(Pixels ?? this.Picture);
    const Controlling = Model.InControl || Extra.Asked;
    if (Controlling !== this.ToldControl) {
      this.ToldControl = Controlling;
      this.Hooks.OnControl?.(Controlling);
    }
    // The picture has the whole window, or the whole screen.
    this.Parts.Root.classList.toggle('is-whole', FullScreen || this.Hooks.IsPopout === true);
    this.Island.SetPinned(this.Pinned);
    DrawPicture(this.Parts, Model, this.Picture !== null);
    DrawNote(this.Parts, Model, this.Client?.Nickname || this.Client?.Hostname || '');
    DrawToolbar(this.Parts, Model, Extra);
    this.Screens.Draw(Screens, Extra.Shown, Model.Blocked !== null);
    this.RenderFigures();
  }

  private RenderFigures(): void {
    SetText(this.Parts.Figures, FormatFigures(this.Figures));
  }
}
