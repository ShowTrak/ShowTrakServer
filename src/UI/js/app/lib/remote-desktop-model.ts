// Remote Desktop: what the viewer shows, worked out from what is known about
// the client and the session. Pure, so the wording and the rules can be tested
// without a DOM.
import type {
  ClientDisplay,
  ClientRemoteDesktopView,
  RemoteDesktopControlBlock,
  RemoteDesktopPreset,
  RemoteDesktopQuality,
  RemoteDesktopSecureDesktop,
  RemoteDesktopStreamState,
} from '@showtrak/protocol';
import {
  DescribeRemoteDesktopBlock,
  DescribeRemoteDesktopControlBlock,
  DescribeRemoteDesktopSecureDesktop,
  GetRemoteDesktopBlockReason,
  REMOTE_DESKTOP_CLIENT_VERSION,
  REMOTE_DESKTOP_QUALITY_NAMES,
  type RemoteDesktopBlockReason,
  type RemoteDesktopSubject,
} from '../../../../common/remote-desktop';
import type { Size } from './remote-desktop-geometry';

/** What the viewer reads of a client. */
export interface RemoteDesktopClient extends RemoteDesktopSubject {
  UUID: string;
  RemoteDesktop?: ClientRemoteDesktopView | null;
  DisplayList?: ScreenReport[] | null;
  /** The screen it opens on, if it is there. */
  RemoteDesktopScreen?: number | null;
  OperatingSystem?: string | null;
  Identifying?: boolean;
  Nickname?: string | null;
  Hostname?: string | null;
}

export type ScreenReport = Pick<ClientDisplay, 'ScreenNumber' | 'Width' | 'Height'> &
  Partial<Pick<ClientDisplay, 'SessionID' | 'ScaleFactor' | 'Label' | 'Primary'>> & {
    /** Only on a monitored display that is not there. */
    IsConnected?: boolean;
  };

/** Where a session stands. `waiting` is open, with no picture yet. */
export type RemoteDesktopSessionState = 'idle' | 'connecting' | 'waiting' | 'open' | 'ended';

/** Control, as asked for and as the client has granted it. */
export type RemoteDesktopControlState = 'off' | 'asked' | 'on';

// --- Screens -------------------------------------------------------------------

export interface ScreenOption {
  Number: number;
  /** The monitor itself: the numbers move up when one is unplugged. */
  ID: string | null;
  /** "Screen 1 (1920x1080)" */
  Label: string;
  Title: string;
  /** What the monitor calls itself, if it says. */
  Name: string;
  /** "1920x1080", or nothing. */
  Size: string;
  Pixels: Size | null;
  Primary: boolean;
}

/** What a monitor has, in its own pixels. */
function PixelsOf(Display: ScreenReport): Size | null {
  const Scale = Number(Display.ScaleFactor) > 0 ? Number(Display.ScaleFactor) : 1;
  const Width = Math.round(Number(Display.Width) * Scale);
  const Height = Math.round(Number(Display.Height) * Scale);
  return Width > 0 && Height > 0 ? { Width, Height } : null;
}

/** The client's monitors, in the order and by the numbers Identify paints. */
export function ScreenOptions(
  Displays: readonly ScreenReport[] | null | undefined
): ScreenOption[] {
  const Options = new Map<number, ScreenOption>();
  for (const Display of Array.isArray(Displays) ? (Displays as readonly ScreenReport[]) : []) {
    if (!Display || Display.IsConnected === false || !(Display.ScreenNumber > 0)) continue;
    const Pixels = PixelsOf(Display);
    const Size = Pixels ? `${Pixels.Width}x${Pixels.Height}` : '';
    const Label = `Screen ${Display.ScreenNumber}${Size && ` (${Size})`}`;
    const Name = typeof Display.Label === 'string' ? Display.Label.trim() : '';
    Options.set(Display.ScreenNumber, {
      Number: Display.ScreenNumber,
      ID: Display.SessionID || null,
      Label,
      Title: Name ? `${Label} - ${Name}` : Label,
      Name,
      Size,
      Pixels,
      Primary: Display.Primary === true,
    });
  }
  return [...Options.values()].sort((A, B) => A.Number - B.Number);
}

/**
 * Which screen to show: the first of those wanted that is there, else the client's
 * primary one, else the first. Null when the client has reported none.
 */
export function PickScreen(
  Options: readonly ScreenOption[],
  ...Wanted: (number | null | undefined)[]
): number | null {
  const There = Wanted.find((Number) => Options.some((Option) => Option.Number === Number));
  if (There) return There;
  return (Options.find((Option) => Option.Primary) ?? Options[0])?.Number ?? null;
}

/** What the client editor offers: '' is the primary one. A saved one that is gone stays. */
export function ScreenChoices(
  Displays: readonly ScreenReport[] | null | undefined,
  Saved: number | null | undefined
): { Value: string; Label: string }[] {
  const Options = ScreenOptions(Displays);
  const Gone = Saved && !Options.some((Option) => Option.Number === Saved);
  return [
    { Value: '', Label: 'Primary Screen' },
    ...Options.map(({ Number, Title }) => ({ Value: String(Number), Label: Title })),
    ...(Gone ? [{ Value: String(Saved), Label: `Screen ${Saved} (Not Connected)` }] : []),
  ];
}

/**
 * The number the monitor that is being shown has now: the same as before, unless
 * another one was plugged in or taken away. The number it had when it is gone
 * itself.
 */
export function FollowScreen(
  Options: readonly ScreenOption[],
  Shown: { Number: number | null; ID: string | null }
): number | null {
  const Same = Shown.ID ? Options.find((Option) => Option.ID === Shown.ID) : null;
  return Same ? Same.Number : Shown.Number;
}

// --- Quality -------------------------------------------------------------------

/** The choices, best first after the one that chooses by itself. */
export const QUALITIES: readonly RemoteDesktopQuality[] = [
  'auto',
  'sharp',
  'balanced',
  'low',
  'minimal',
];

/** A remembered quality, checked: `auto` for anything that is not one. */
export function ParseQuality(Value: unknown): RemoteDesktopQuality {
  return QUALITIES.find((Quality) => Quality === Value) ?? 'auto';
}

/** "Medium", or "Auto (Low)" once the server has said what it settled on. */
export function QualityLabel(
  Quality: RemoteDesktopQuality,
  Preset: RemoteDesktopPreset | null
): string {
  const Name = REMOTE_DESKTOP_QUALITY_NAMES[Quality];
  return Quality === 'auto' && Preset ? `${Name} (${REMOTE_DESKTOP_QUALITY_NAMES[Preset]})` : Name;
}

// --- Figures -------------------------------------------------------------------

export interface RemoteDesktopFigures {
  Fps: number;
  LatencyMs: number | null;
}

/** "28 fps · 45 ms" */
export function FormatFigures(Figures: RemoteDesktopFigures | null): string {
  if (!Figures) return '';
  const Parts = [`${Math.round(Figures.Fps)} fps`];
  if (Figures.LatencyMs !== null) Parts.push(`${Math.round(Figures.LatencyMs)} ms`);
  return Parts.join(' · ');
}

// --- The viewer ------------------------------------------------------------------

export interface ViewerInput {
  Client: RemoteDesktopClient | null;
  FeatureEnabled: boolean;
  State: RemoteDesktopSessionState;
  Control: RemoteDesktopControlState;
  /** Why control was refused when it was asked for. */
  Refused: RemoteDesktopControlBlock | null;
  /** Which desktop Windows is showing, once the client has said. */
  Desktop: Omit<RemoteDesktopStreamState, 'type'> | null;
  /** Why the last session ended, or why one did not open. */
  Notice: string | null;
  /** What the keys that let go of control are called here. */
  LetGoKeys: string;
  /** This viewer is the client's own window, rather than what stays behind it. */
  IsPopout: boolean;
}

export interface ViewerOverlay {
  Kind: 'busy' | 'ended' | 'hidden-desktop' | 'elsewhere';
  Text: string;
  /** The button under it, if it has one: a new session, or the window it is in. */
  Button: { Label: string; Action: 'connect' | 'show-window'; Disabled: boolean } | null;
}

export interface ViewerNote {
  Text: string;
  /** The whole sentence, where the text is a short one. */
  Title: string;
}

export interface ViewerModel {
  /** Why no session can be opened, if none can. */
  Blocked: string | null;
  /** In the controls, in place of the figures: only what has to be known there. */
  Note: ViewerNote | null;
  /** In place of the picture. */
  Overlay: ViewerOverlay | null;
  /** The client is shown in a window of its own: nothing to work with here. */
  Elsewhere: boolean;
  CanDisconnect: boolean;
  Live: boolean;
  InControl: boolean;
  CanTakeControl: boolean;
  /** For the button's tooltip: what it does and how to stop, or why it cannot be taken. */
  ControlHelp: string;
  /** Whether Ctrl+Alt+Del can be sent to a Windows client, and why not. */
  SecureAttention: { Enabled: boolean; Help: string };
}

function ControlBlock(Input: ViewerInput): string | null {
  const Report = Input.Client?.RemoteDesktop;
  if (Input.Refused) return DescribeRemoteDesktopControlBlock(Input.Refused);
  if (Report && Report.Available && !Report.Control) {
    return DescribeRemoteDesktopControlBlock(Report.ControlReason);
  }
  return null;
}

function IsElsewhere(Input: ViewerInput): boolean {
  if (Input.State !== 'idle' && Input.State !== 'ended') return false;
  return !Input.IsPopout && Input.Client?.RemoteDesktop?.Popout === true;
}

// Connecting, ended and hidden look like one thing: a line, and a button if there is
// something to press.
function OverlayOf(Input: ViewerInput, Blocked: string | null): ViewerOverlay | null {
  const { State } = Input;
  if (IsElsewhere(Input)) {
    const Button = { Label: 'Show Window', Action: 'show-window' as const, Disabled: false };
    return { Kind: 'elsewhere', Text: 'In its own window', Button };
  }
  if (State === 'connecting' || State === 'waiting') {
    return { Kind: 'busy', Text: 'Connecting...', Button: null };
  }
  if (State === 'idle' || State === 'ended') {
    // Never connected, and it cannot be: there is nothing to press.
    const Pointless = State === 'idle' && Blocked !== null;
    return {
      Kind: 'ended',
      Text: Input.Notice || Blocked || 'Disconnected',
      Button: Pointless
        ? null
        : { Label: 'Connect', Action: 'connect', Disabled: Blocked !== null },
    };
  }
  if (Input.Desktop?.desktop !== 'secure' || Input.Desktop.visible) return null;
  const Secure = Input.Client?.RemoteDesktop?.SecureDesktop ?? null;
  if (Secure === 'available') {
    const Button = { Label: 'Reconnect', Action: 'connect' as const, Disabled: false };
    return {
      Kind: 'hidden-desktop',
      Text: 'UAC prompt or lock screen. Reconnect to see it.',
      Button,
    };
  }
  const Need = Secure ? 'It needs the desktop service.' : 'Answer it on the client.';
  return { Kind: 'hidden-desktop', Text: `UAC prompt or lock screen. ${Need}`, Button: null };
}

/** What there is to know about having control, or being about to. */
function NoteOf(Input: ViewerInput): ViewerNote | null {
  if (Input.State !== 'open' || Input.Control === 'off') return null;
  if (Input.Control === 'asked') {
    return { Text: 'Asking for control...', Title: 'Asking for control...' };
  }
  if (!Input.Desktop?.elevated) return null;
  const Front = 'The program in front runs as administrator.';
  return Input.Client?.RemoteDesktop?.SecureDesktop === 'available'
    ? {
        Text: 'Runs as administrator. Reconnect to control it',
        Title: `${Front} Reconnect to control it.`,
      }
    : {
        Text: 'Runs as administrator. Needs the desktop service',
        Title: `${Front} Controlling it needs the desktop service.`,
      };
}

export function BuildViewerModel(Input: ViewerInput): ViewerModel {
  const Reason = GetRemoteDesktopBlockReason(Input.Client, Input.FeatureEnabled);
  const Running = Input.State === 'waiting' || Input.State === 'open';
  const Live = Running || Input.State === 'connecting';
  const Report = Input.Client?.RemoteDesktop ?? null;
  // A session that is open stays on screen until it ends, whatever is reported
  // about the client in the meantime: the server ends it if it must.
  const Blocked = Reason && !Live;
  const Why = Blocked ? DescribeRemoteDesktopBlock(Reason) : null;
  const Block = ControlBlock(Input);
  const InControl = Running && Input.Control === 'on';
  const Secure: RemoteDesktopSecureDesktop | null = Report?.SecureDesktop ?? null;
  return {
    Blocked: Why,
    Note: NoteOf(Input),
    Overlay: OverlayOf(Input, Why),
    Elsewhere: IsElsewhere(Input),
    CanDisconnect: Live,
    Live: Running,
    InControl,
    CanTakeControl: Input.State === 'open' && !Block,
    ControlHelp: Block ?? `Use your mouse and keyboard on this client. ${Input.LetGoKeys} lets go.`,
    SecureAttention: {
      Enabled: InControl && Secure === 'available',
      Help:
        Secure === 'available'
          ? ''
          : (DescribeRemoteDesktopSecureDesktop(Secure) ?? 'Not available on this client.'),
    },
  };
}

// --- The client's Info tab ---------------------------------------------------------

const UNAVAILABLE_WORDS: Record<RemoteDesktopBlockReason, string> = {
  'feature-disabled': 'Switched off in ShowTrak Preferences',
  offline: 'Unknown while offline',
  'client-too-old': `Needs ShowTrak Client ${REMOTE_DESKTOP_CLIENT_VERSION} or newer`,
  'client-disabled': 'Off on this client',
  unencrypted: 'Not available - connection not encrypted',
  permission: 'Not available - macOS has not allowed screen recording',
  wayland: 'Not available in a Wayland session',
  unsupported: 'Not available on this client',
  'key-changed': 'Not available - different encryption key',
};

const VIEW_ONLY_WORDS: Record<RemoteDesktopControlBlock, string> = {
  'view-only': 'View only - set on this client',
  permission: 'View only - macOS has not allowed control',
  unsupported: 'View only on this client',
};

const SECURE_WORDS: Record<RemoteDesktopSecureDesktop, string> = {
  available: ', with UAC prompts and the lock screen',
  'not-installed': ', without UAC prompts and the lock screen',
  'update-needed': ', without UAC prompts and the lock screen',
};

/**
 * What Remote Desktop can do on a client, for its Info tab: a few words for the
 * field, and whole sentences for its tooltip.
 */
export function GetClientRemoteDesktopDisplay(
  Client: RemoteDesktopSubject & { RemoteDesktop?: ClientRemoteDesktopView | null },
  FeatureEnabled: boolean
): { Text: string; Title: string } {
  const Reason = GetRemoteDesktopBlockReason(Client, FeatureEnabled);
  if (Reason) return { Text: UNAVAILABLE_WORDS[Reason], Title: DescribeRemoteDesktopBlock(Reason) };
  const Report = Client.RemoteDesktop!;
  const Secure = Report.SecureDesktop ?? null;
  const SecureSentence = DescribeRemoteDesktopSecureDesktop(Secure);
  if (!Report.Control) {
    const Why = DescribeRemoteDesktopControlBlock(Report.ControlReason);
    return { Text: VIEW_ONLY_WORDS[Report.ControlReason ?? 'unsupported'], Title: Why };
  }
  return {
    Text: `View and control${Secure ? SECURE_WORDS[Secure] : ''}`,
    Title: ['The screen can be seen and controlled.', SecureSentence].filter(Boolean).join(' '),
  };
}
