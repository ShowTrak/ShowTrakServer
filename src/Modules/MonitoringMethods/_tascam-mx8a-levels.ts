// Live levels for the TASCAM MX-8A: the metered channels, what each viewer's
// check asks to see, a unit's live session, and how its meter and NOTIFY lines
// become the frame each viewer gets. How the live connection runs, and why it
// is kept light, is described at the top of _tascam-mx8a-live.ts.
import type { LiveLevelsFrame, MonitoringTargetLike } from './types';
import {
  CHANNELS,
  DEFAULT_SILENCE_DB,
  FADER_MIN_DB,
  ID_PREFIX,
  KIND_PREFIX,
  ParseLabelOverrides,
  type ChannelKind,
  type MxConfig,
} from './_tascam-mx8a-settings';
import { OnOff, ParseReply, SplitParams } from './_tascam-mx8a-protocol';

// The monitor view's meters, and the dashboard tiles' (the spec's minimum is 100).
const LIVE_VIEW_INTERVAL_MS = 100;
const LIVE_TILE_INTERVAL_MS = 250;
export const LIVE_METER_TOTAL_MS = 30_000;
export const LIVE_RENEW_MS = 10_000;
// Faders and mutes, re-read while a viewer has live control (NOTIFY covers most
// changes; this catches any the unit does not announce).
export const LIVE_CONTROLS_REFRESH_MS = 30_000;
// A viewer coming or going re-works the metered set after this settles (a
// settings save stops and starts every stream in one go).
const LIVE_RESYNC_DELAY_MS = 200;
export const LIVE_RETRY_MS = 5_000;
export const LIVE_FRAME_MS = 100;
// No meter line for this long while live reads as no levels.
const LIVE_STALE_MS = 2_000;
const FULL_SCALE = 2 ** 31;

// The metered channels, in display order: inputs 1-8, mix buses 1-8, then
// outputs 1-8. ID is what the tile picker stores and the monitor view sends back
// to move a fader ('in:3', 'mix:1', 'out:1').
interface MeterChannel {
  ID: string;
  Group: 'Inputs' | 'Mixes' | 'Outputs';
  Kind: ChannelKind;
  Number: number;
  MeterKey: string;
  FaderKey: string;
  MuteKey: string;
}

const GROUP_OF: Record<ChannelKind, MeterChannel['Group']> = {
  input: 'Inputs',
  mix: 'Mixes',
  output: 'Outputs',
};

function MeterChannelFor(Kind: ChannelKind, N: number): MeterChannel {
  const Prefix = KIND_PREFIX[Kind];
  return {
    ID: `${ID_PREFIX[Kind]}:${N}`,
    Group: GROUP_OF[Kind],
    Kind,
    Number: N,
    MeterKey: Kind === 'input' ? `${Prefix}/${N}/METER/PRE` : `${Prefix}/${N}/METER`,
    FaderKey: `${Prefix}/${N}/FADER`,
    MuteKey: `${Prefix}/${N}/MUTE`,
  };
}

export const METER_CHANNELS: MeterChannel[] = [
  ...Array.from({ length: CHANNELS }, (_, I) => MeterChannelFor('input', I + 1)),
  ...Array.from({ length: CHANNELS }, (_, I) => MeterChannelFor('mix', I + 1)),
  ...Array.from({ length: CHANNELS }, (_, I) => MeterChannelFor('output', I + 1)),
];
const METER_INDEX = new Map(METER_CHANNELS.map((C, I) => [C.MeterKey, I]));
const FADER_INDEX = new Map(METER_CHANNELS.map((C, I) => [C.FaderKey, I]));
const MUTE_INDEX = new Map(METER_CHANNELS.map((C, I) => [C.MuteKey, I]));
export const ID_INDEX = new Map(METER_CHANNELS.map((C, I) => [C.ID, I]));

// What one subscriber's check asks to see. Pure; exported via _internal.
export interface LevelsWanted {
  Inputs: boolean;
  Outputs: boolean;
  // Channel IDs shown on the dashboard tile; empty when the tile shows none.
  TileChannels: string[];
  // Faders and mutes offered in the monitor view, per group.
  InputControl: boolean;
  OutputControl: boolean;
  // Meters below this read as silence.
  SilenceBelowDb: number;
  Labels: Record<ChannelKind, Map<number, string>>;
}

export function ParseLevelsWanted(Target: MonitoringTargetLike): LevelsWanted {
  const Cfg = (Target && Target.Settings) || {};
  // Known channels only, in display order whatever order they were stored in.
  const Picked = new Set(
    (Array.isArray(Cfg.TileChannels) ? Cfg.TileChannels : []).map((V) => String(V))
  );
  const TileChannels =
    Cfg.ShowTileLevels === true
      ? METER_CHANNELS.filter((C) => Picked.has(C.ID)).map((C) => C.ID)
      : [];
  const Silence = Number(Cfg.SilenceBelowDb);
  return {
    Inputs: Cfg.ReadLevels === true,
    Outputs: Cfg.ReadOutputLevels === true,
    TileChannels,
    // Control needs its group's levels showing: the faders live on those rows.
    InputControl: Cfg.ReadLevels === true && Cfg.InputControl === true,
    OutputControl: Cfg.ReadOutputLevels === true && Cfg.OutputControl === true,
    SilenceBelowDb:
      Cfg.SilenceBelowDb != null && Cfg.SilenceBelowDb !== '' && Number.isFinite(Silence)
        ? Math.min(0, Math.max(FADER_MIN_DB, Silence))
        : DEFAULT_SILENCE_DB,
    Labels: ParseLabelOverrides(Target),
  };
}

export interface LiveSession {
  Key: string;
  Config: MxConfig;
  Subscribers: Map<(Frame: LiveLevelsFrame) => void, LevelsWanted>;
  // Set while logged in and metering; serialised, safe to share.
  Ask: ((Command: string) => Promise<string>) | null;
  // The same from the login on, before the meters are set up (see LiveAskFor).
  LoginAsk: ((Command: string) => Promise<string>) | null;
  // Per METER_CHANNELS entry.
  Levels: Array<number | null>;
  // Fader in dB (null = −∞) and mute, from GET at the start, NOTIFY and the
  // periodic refresh; undefined until read.
  Faders: Array<number | null | undefined>;
  Mutes: Array<boolean | undefined>;
  LastMeterAt: number;
  State: LiveLevelsFrame['State'];
  Message: string | null;
  Stopped: boolean;
  // Ends the current connection at once.
  Cancel: (() => void) | null;
  // Ends it gracefully, putting the meters back first; set once metering.
  End: (() => void) | null;
  RetryTimer: ReturnType<typeof setTimeout> | null;
  FrameTimer: ReturnType<typeof setInterval> | null;
  // Set while nobody is subscribed: the session is kept this long in case a
  // viewer comes straight back (a settings save restarts every stream).
  LingerTimer: ReturnType<typeof setTimeout> | null;
  // Connections turned away in a row (see BUSY_RETRY_MS).
  Refusals: number;
  // Reconnect at once rather than after LIVE_RETRY_MS (the password changed).
  RetrySoon: boolean;
  // The current connection, settled once it has closed.
  Connection: Promise<void> | null;
  // Set while metering: re-work the metered set for the current viewers.
  Resync: (() => void) | null;
  ResyncTimer: ReturnType<typeof setTimeout> | null;
  // The current connection's figures, for the log.
  Stats: LiveStats | null;
  // Why the current connection is being ended on purpose, for the log.
  EndReason: string | null;
}

export interface LiveStats {
  Number: number;
  StartedAt: number;
  // When the unit accepted the connection (performance.now()).
  OpenedAt: number | null;
  LoggedInAt: number | null;
  // Refused as "Another User Already Connected".
  TurnedAway: boolean;
  MeterLines: number;
  Commands: number;
  ReplyMsTotal: number;
  SlowestReplyMs: number;
  // Since the last hourly summary.
  Hour: {
    StartedAt: number;
    MeterLines: number;
    Commands: number;
    ReplyMsTotal: number;
    SlowestReplyMs: number;
  };
}

// What a channel is called until it is named in the check's settings.
function DefaultLabel(Channel: MeterChannel): string {
  const Word =
    Channel.Group === 'Inputs' ? 'Channel' : Channel.Group === 'Mixes' ? 'Mix' : 'Output';
  return `${Word} ${Channel.Number}`;
}

// `<hex>` → dBFS to 0.1 dB; null for silence or anything unreadable.
export function MeterToDb(Value: string): number | null {
  if (!/^[0-9a-f]{1,8}$/i.test(Value)) return null;
  const Linear = parseInt(Value, 16);
  if (!(Linear > 0)) return null;
  return Math.round(200 * Math.log10(Linear / FULL_SCALE)) / 10;
}

// `-INF` → null, `-6.0` / `+3.5` → dB; undefined for anything else.
function ParseFader(Value: string | undefined): number | null | undefined {
  if (Value == null) return undefined;
  if (/^-INF$/i.test(Value.trim())) return null;
  const N = Number(Value);
  return Number.isFinite(N) ? N : undefined;
}

// Fader and mute values out of a GET reply or a NOTIFY line.
export function ApplyControlValues(Live: LiveSession, Values: Record<string, string>): void {
  for (const [Key, Value] of Object.entries(Values)) {
    const Fader = FADER_INDEX.get(Key);
    if (Fader != null) {
      const Db = ParseFader(Value);
      if (Db !== undefined) Live.Faders[Fader] = Db;
      continue;
    }
    const Mute = MUTE_INDEX.get(Key);
    if (Mute != null) {
      const Muted = OnOff(Value);
      if (Muted != null) Live.Mutes[Mute] = Muted;
    }
  }
}

export function ApplyMeterLine(Live: LiveSession, Line: string): void {
  if (/^NOTIFY\b/i.test(Line)) {
    // Someone moved a fader or mute (MX Connect is locked out, but the unit's
    // front panel, GPI and wall controllers are not).
    const Parsed = ParseReply(Line.replace(/^NOTIFY/i, 'GET'));
    if (Parsed) ApplyControlValues(Live, Parsed.Values);
    return;
  }
  if (!/^METER\b/i.test(Line)) return;
  let Any = false;
  for (const Param of SplitParams(Line.replace(/^METER\s*/i, ''))) {
    const Colon = Param.indexOf(':');
    if (Colon <= 0) continue;
    const Index = METER_INDEX.get(Param.slice(0, Colon).toUpperCase());
    if (Index == null) continue;
    Live.Levels[Index] = MeterToDb(Param.slice(Colon + 1));
    Any = true;
  }
  if (Any) {
    Live.LastMeterAt = Date.now();
    Live.State = 'live';
    Live.Message = null;
  }
}

// The frame one subscriber sees: the groups its monitor view shows (marked View)
// and the channels its tile shows (marked Tile); nothing else.
export function LiveFrame(Live: LiveSession, Wanted: LevelsWanted): LiveLevelsFrame {
  const Stale = Live.State === 'live' && Date.now() - Live.LastMeterAt > LIVE_STALE_MS;
  const Showing = Live.State === 'live' && !Stale;
  const Channels: LiveLevelsFrame['Channels'] = [];
  METER_CHANNELS.forEach((Channel, I) => {
    const OnTile = Wanted.TileChannels.includes(Channel.ID);
    const InView =
      Channel.Group === 'Inputs'
        ? Wanted.Inputs
        : Channel.Group === 'Outputs'
          ? Wanted.Outputs
          : false;
    if (!InView && !OnTile) return;
    const Raw = Showing ? (Live.Levels[I] ?? null) : null;
    const Control =
      InView && (Channel.Group === 'Inputs' ? Wanted.InputControl : Wanted.OutputControl);
    Channels.push({
      ID: Channel.ID,
      Group: Channel.Group,
      Label: Wanted.Labels[Channel.Kind].get(Channel.Number) || DefaultLabel(Channel),
      Db: Raw != null && Raw < Wanted.SilenceBelowDb ? null : Raw,
      ...(InView ? { View: true } : {}),
      ...(OnTile ? { Tile: true } : {}),
      ...(Control
        ? {
            Control: true,
            ...(Live.Faders[I] !== undefined ? { Fader: Live.Faders[I] as number | null } : {}),
            ...(Live.Mutes[I] !== undefined ? { Muted: Live.Mutes[I] as boolean } : {}),
          }
        : {}),
    });
  });
  return {
    State: Stale ? 'unavailable' : Live.State,
    Message: Stale ? 'The unit stopped sending levels' : Live.Message,
    Channels,
  };
}

export function EmitLive(Live: LiveSession): void {
  for (const [Send, Wanted] of Live.Subscribers) {
    try {
      Send(LiveFrame(Live, Wanted));
    } catch {
      // A subscriber's failure is its own; the others still get the frame.
    }
  }
}

export function SetLiveProblem(Live: LiveSession, Message: string): void {
  Live.State = 'unavailable';
  Live.Message = Message;
  Live.Levels = Live.Levels.map(() => null);
}

// One serialised command at a time on a shared connection: the scheduled
// check's reads queue behind the renew, and the other way round.
export function Serialise(
  Ask: (Command: string) => Promise<string>
): (Command: string) => Promise<string> {
  let Tail: Promise<unknown> = Promise.resolve();
  return (Command) => {
    const Next = Tail.then(() => Ask(Command));
    Tail = Next.catch(() => undefined);
    return Next;
  };
}

// The meter switches some viewer needs on: the groups its monitor view shows and
// the channels its tile shows (LiveFrame's own rule).
export function WantedMeterKeys(Live: LiveSession): Set<string> {
  const Keys = new Set<string>();
  for (const Wanted of Live.Subscribers.values()) {
    for (const Channel of METER_CHANNELS) {
      const InView =
        (Channel.Group === 'Inputs' && Wanted.Inputs) ||
        (Channel.Group === 'Outputs' && Wanted.Outputs);
      if (InView || Wanted.TileChannels.includes(Channel.ID)) Keys.add(Channel.MeterKey);
    }
  }
  return Keys;
}

// The monitor view's rate while one is open; the tiles' slower rate otherwise.
export function WantedIntervalMs(Live: LiveSession): number {
  for (const Wanted of Live.Subscribers.values()) {
    if (Wanted.Inputs || Wanted.Outputs) return LIVE_VIEW_INTERVAL_MS;
  }
  return LIVE_TILE_INTERVAL_MS;
}

// Fader and mute keys of the groups some viewer has live control of.
export function ControlKeys(Live: LiveSession): string[] {
  let Inputs = false;
  let Outputs = false;
  for (const Wanted of Live.Subscribers.values()) {
    Inputs = Inputs || Wanted.InputControl;
    Outputs = Outputs || Wanted.OutputControl;
  }
  return METER_CHANNELS.filter(
    (C) => (C.Group === 'Inputs' && Inputs) || (C.Group === 'Outputs' && Outputs)
  ).flatMap((C) => [C.FaderKey, C.MuteKey]);
}

// A viewer came or went: re-work the metered set once things settle.
export function ScheduleResync(Live: LiveSession): void {
  if (Live.ResyncTimer) clearTimeout(Live.ResyncTimer);
  Live.ResyncTimer = setTimeout(() => {
    Live.ResyncTimer = null;
    // Nobody left: the connection is lingering in case a viewer comes straight
    // back, and is put back as it was when it closes.
    if (!Live.Stopped && Live.Resync && Live.Subscribers.size) Live.Resync();
  }, LIVE_RESYNC_DELAY_MS);
  if (typeof Live.ResyncTimer.unref === 'function') Live.ResyncTimer.unref();
}
