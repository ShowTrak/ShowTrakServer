// Live levels for the TASCAM MX-8A.
//
// While someone is watching (the monitor's view with Show live input / output
// levels on, or a dashboard tile with Show levels on the tile), one connection
// per unit is held open (see src/main/monitoring-live.ts):
//
//   1. GET ANLGIN/1..8/METER/PRE MIX/1..8/METER ANLGOUT/1..8/METER
//                                     what the meter switches were, to put back
//   2. SET <key>:ON|OFF ...           only the meters someone is shown switched on
//   3. SET METER/TOTAL:30000 METER/INTERVAL:<100|250>, again every 10 s: the unit
//      sends `METER <key>:<hex> ...` for the switched-on meters every INTERVAL ms
//      for TOTAL ms after each.
//   4. GET .../FADER, .../MUTE        fader and mute state, only for the groups a
//                                     viewer has live control of, and again every
//                                     30 s while they do.
//
// Keep this light. Units held this way (all 24 meters every 100 ms, and every
// fader and mute read every 5 s) were seen to stop answering on the network
// altogether, ping included, after minutes to hours, until power-cycled. So:
// only the channels some viewer shows are metered; a dashboard tile (the usual
// long-lived viewer) gets 4 updates a second, the monitor view 10; and faders
// and mutes are read only while someone can move them, relying otherwise on the
// unit's NOTIFY lines. The set is re-worked whenever a viewer comes or goes.
// Each subscriber's frames carry only the groups its own check asks for.
//
// The meter value is a 32-bit linear amplitude, 0x80000000 = 0 dBFS (spec
// appendix 5.3). On the last viewer leaving, METER/TOTAL:0 stops the stream and
// every switch this connection changed is put back before the connection closes.
// The scheduled check reads over this same connection meanwhile (QueryUnit).
import type { MonitorLiveLevelChange, MonitorLiveLevelResult } from '@showtrak/protocol';
import type { LiveLevelsFrame, MonitoringTargetLike, MonitoringTileWidget } from './types';
import { ConfigProblem, FADER_MAX_DB, FADER_MIN_DB, ParseConfig } from './_tascam-mx8a-settings';
import {
  ChannelLabel,
  DescribeError,
  GetValues,
  IsError,
  OnOff,
  ParseReply,
  RunMxSession,
  type LoginState,
} from './_tascam-mx8a-protocol';
import {
  ApplyControlValues,
  ApplyMeterLine,
  ControlKeys,
  EmitLive,
  ID_INDEX,
  LIVE_CONTROLS_REFRESH_MS,
  LIVE_FRAME_MS,
  LIVE_METER_TOTAL_MS,
  LIVE_RENEW_MS,
  LIVE_RETRY_MS,
  LiveFrame,
  METER_CHANNELS,
  ParseLevelsWanted,
  ScheduleResync,
  Serialise,
  SetLiveProblem,
  WantedIntervalMs,
  WantedMeterKeys,
  type LiveSession,
  type LiveStats,
} from './_tascam-mx8a-levels';
import {
  BUSY_ERROR,
  ClearUnanswered,
  BUSY_RETRY_MS,
  Closing,
  DescribeLiveStats,
  DiagFor,
  FormatDuration,
  LIVE_SUMMARY_MS,
  LiveForUnit,
  LiveKey,
  LiveSessions,
  Logger,
  MarkUnitReleased,
  NewLiveStats,
  NoteAnswered,
  NoteSilent,
  RecentlyUnanswered,
  RecordReply,
  RestartLive,
  UNANSWERED_ERROR,
  UNIT_LINGER_MS,
  UnitQueues,
  WaitForUnitRelease,
  type UnitDiag,
} from './_tascam-mx8a-unit';

function ConnectLive(Live: LiveSession): void {
  Live.End = null;
  Live.Cancel = null;
  void (async () => {
    // Wait for the unit: a closing live connection, and checks or actions in
    // flight, would each turn this one away.
    await Closing.get(Live.Key);
    await UnitQueues.get(Live.Key);
    await WaitForUnitRelease(Live.Key);
    if (Live.Stopped) return;
    RunLiveConnection(Live);
  })();
}

function RunLiveConnection(Live: LiveSession): void {
  const Address = Live.Config.Address;
  const Diag = DiagFor(Live.Key);
  const Stats = NewLiveStats(Diag.Connections + 1);
  Live.Stats = Stats;
  Live.EndReason = null;
  // How the connection ended when the unit (not this server) ended it.
  let EndedBy: string | null = null;
  const Connection = RunMxSession<void>({
    Config: Live.Config,
    Persistent: true,
    OnPushed: (Line) => {
      if (/^METER\b/i.test(Line)) {
        Stats.MeterLines++;
        Stats.Hour.MeterLines++;
      }
      ApplyMeterLine(Live, Line);
    },
    OnStart: (Cancel) => {
      Live.Cancel = Cancel;
    },
    OnOpen: () => {
      Stats.OpenedAt = performance.now();
    },
    OnEnded: (Kind, Spoke) => {
      EndedBy = !Spoke
        ? Kind === 'timeout'
          ? 'No reply from the MX-8A'
          : 'Connection closed before any reply'
        : Kind === 'timeout'
          ? 'The unit stopped answering'
          : 'The unit closed the connection';
      if (!Spoke || Kind === 'timeout') NoteSilent(Live.Config, `live connection: ${EndedBy}`);
      SetLiveProblem(Live, EndedBy);
    },
    OnError: (Message) => {
      if (Message === 'Cancelled') return;
      EndedBy = Message;
      if (Stats.LoggedInAt == null) NoteSilent(Live.Config, `live connection: ${Message}`);
      SetLiveProblem(Live, Message);
    },
    OnLogin: (State, Reply, RawAsk) =>
      MeterLiveConnection(Live, Diag, Stats, Address, State, Reply, RawAsk),
  }).then(() => LiveConnectionClosed(Live, Address, Stats, EndedBy));
  Live.Connection = Connection;
}

// One logged-in live connection's metering: which meter switches it has
// changed, the rate it set, and when it last read the faders and mutes.
class LiveMetering {
  // Each switch as the unit had it (null: not read), and as it is now.
  private readonly Was: Map<string, boolean | null>;
  private readonly Now: Map<string, boolean | null>;
  private IntervalMs = 0;
  private ControlsReadAt = 0;
  private ControlsFor = '';
  private Described = '';
  // A renew is waiting for its answer.
  private Renewing = false;

  constructor(
    private readonly Live: LiveSession,
    private readonly Stats: LiveStats,
    private readonly Address: string,
    private readonly Ask: (Command: string) => Promise<string>,
    private readonly MeterKeys: string[],
    Before: Record<string, string>
  ) {
    this.Was = new Map(MeterKeys.map((Key) => [Key, OnOff(Before[Key])]));
    this.Now = new Map(this.Was);
  }

  Renew(): string {
    return `SET METER/TOTAL:${LIVE_METER_TOTAL_MS} METER/INTERVAL:${this.IntervalMs}`;
  }

  async ReadControls(): Promise<void> {
    const Keys = ControlKeys(this.Live);
    this.ControlsFor = Keys.join(' ');
    this.ControlsReadAt = Date.now();
    if (Keys.length) ApplyControlValues(this.Live, await GetValues(this.Ask, Keys));
  }

  // Bring the unit in line with the current viewers: switch on what they
  // show and off what nobody does, set the rate, and read the faders and
  // mutes of any group that has just gained live control.
  async Sync(): Promise<void> {
    const Want = WantedMeterKeys(this.Live);
    const Changes = this.MeterKeys.filter((Key) =>
      Want.has(Key) ? this.Now.get(Key) !== true : this.Now.get(Key) === true
    );
    if (Changes.length) {
      await this.Ask(
        `SET ${Changes.map((Key) => `${Key}:${Want.has(Key) ? 'ON' : 'OFF'}`).join(' ')}`
      );
      for (const Key of Changes) this.Now.set(Key, Want.has(Key));
    }
    const Interval = WantedIntervalMs(this.Live);
    if (Interval !== this.IntervalMs) {
      this.IntervalMs = Interval;
      await this.Ask(this.Renew());
    }
    const Controls = ControlKeys(this.Live);
    if (Controls.length && Controls.join(' ') !== this.ControlsFor) await this.ReadControls();
    else if (!Controls.length) this.ControlsFor = '';
    const Description = `metering ${Want.size} channel${Want.size === 1 ? '' : 's'} every ${this.IntervalMs} ms${
      Controls.length ? `, faders and mutes of ${Controls.length / 2} read every 30 s` : ''
    }`;
    if (Description !== this.Described) {
      Logger.info(
        this.Described
          ? `${this.Address}: now ${Description}`
          : `${this.Address}: live connection up (connection ${this.Stats.Number} since the server started), ${Description}`
      );
      this.Described = Description;
    }
  }

  async Restore(): Promise<void> {
    this.Live.Ask = null;
    this.Live.LoginAsk = null;
    this.Live.Resync = null;
    await this.Ask('SET METER/TOTAL:0');
    const Back = this.MeterKeys.filter(
      (Key) => this.Was.get(Key) != null && this.Now.get(Key) !== this.Was.get(Key)
    );
    if (Back.length) {
      await this.Ask(
        `SET ${Back.map((Key) => `${Key}:${this.Was.get(Key) ? 'ON' : 'OFF'}`).join(' ')}`
      );
    }
  }

  // Every LIVE_RENEW_MS while metering: the hourly summary, then the renew, and
  // the fader and mute refresh when it is due.
  Tick(): void {
    const Now_ = Date.now();
    if (Now_ - this.Stats.Hour.StartedAt >= LIVE_SUMMARY_MS) {
      Logger.info(
        `${this.Address}: live connection up ${FormatDuration(Now_ - (this.Stats.LoggedInAt ?? this.Stats.StartedAt))}; last hour: ${DescribeLiveStats(this.Stats.Hour)}`
      );
      this.Stats.Hour = {
        StartedAt: Now_,
        MeterLines: 0,
        Commands: 0,
        ReplyMsTotal: 0,
        SlowestReplyMs: 0,
      };
    }
    if (this.Renewing) return;
    this.Renewing = true;
    this.Ask(this.Renew())
      .then(async () => {
        if (
          ControlKeys(this.Live).length &&
          Date.now() - this.ControlsReadAt >= LIVE_CONTROLS_REFRESH_MS
        ) {
          await this.ReadControls();
        }
      })
      .catch(() => undefined)
      .finally(() => (this.Renewing = false));
  }
}

// Logged in, or turned away. Logged in: meter the unit for the current viewers
// until the connection is ended, then put its meter switches back.
async function MeterLiveConnection(
  Live: LiveSession,
  Diag: UnitDiag,
  Stats: LiveStats,
  Address: string,
  State: LoginState,
  Reply: string,
  RawAsk: (Command: string) => Promise<string>
): Promise<void> {
  // Turned away by a connection of our own the unit has not let go of yet.
  const Ours = State === 'busy' && RecentlyUnanswered(Live.Key);
  NoteAnswered(Live.Config, State === 'busy' && !Ours);
  if (State === 'busy') {
    Stats.TurnedAway = true;
    return SetLiveProblem(Live, Ours ? UNANSWERED_ERROR : BUSY_ERROR);
  }
  if (State === 'refused') return SetLiveProblem(Live, 'The unit refused the password');
  if (State === 'unexpected') {
    return SetLiveProblem(Live, `Unexpected reply "${Reply.slice(0, 60)}"`);
  }
  Diag.Connections++;
  Stats.LoggedInAt = Date.now();
  // Timed from the write to the reply: the unit's own answer time.
  const Ask = Serialise(async (Command: string) => {
    const SentAt = Date.now();
    const Answer = await RawAsk(Command);
    RecordReply(Live, Command, Date.now() - SentAt);
    return Answer;
  });
  const MeterKeys = METER_CHANNELS.map((C) => C.MeterKey);
  Live.LoginAsk = Ask;
  const Before = await GetValues(Ask, MeterKeys);
  ClearUnanswered(Live.Key);
  const Metering = new LiveMetering(Live, Stats, Address, Ask, MeterKeys, Before);
  await Metering.Sync();
  if (Live.Stopped) return Metering.Restore();

  Live.Ask = Ask;
  let Syncing: Promise<void> | null = null;
  Live.Resync = () => {
    // One at a time; a change while one runs is picked up by a second pass.
    const Run = (Syncing || Promise.resolve()).then(() => Metering.Sync()).catch(() => undefined);
    Syncing = Run;
    void Run.then(() => {
      if (Syncing === Run) Syncing = null;
    });
  };
  // A viewer that came while the first Sync was waiting for the unit found no
  // Resync to call. Sends nothing when the viewers are still the same.
  if (Live.Subscribers.size) Live.Resync();
  let Release: () => void = () => undefined;
  const Released = new Promise<void>((Resolve) => (Release = Resolve));
  Live.End = Release;
  // The renew keeps meters flowing. A renew still waiting for its answer is
  // not stacked on: commands never pile up behind a slow unit.
  const RenewTimer = setInterval(() => Metering.Tick(), LIVE_RENEW_MS);
  if (typeof RenewTimer.unref === 'function') RenewTimer.unref();
  await Released;
  clearInterval(RenewTimer);
  // Ended by RestartLive / the last viewer: put the meters back. Ended by the
  // connection dropping: these throw SessionEnded and nothing is sent.
  return Metering.Restore();
}

// The connection has closed, whoever ended it: log how it went, free the unit
// and, unless the session was stopped, reconnect after the right pause.
function LiveConnectionClosed(
  Live: LiveSession,
  Address: string,
  Stats: LiveStats,
  EndedBy: string | null
): void {
  if (Stats.LoggedInAt != null) {
    const Reason = EndedBy || Live.EndReason || 'closed by the server';
    const Line = `${Address}: live connection ${Stats.Number} closed after ${FormatDuration(Date.now() - Stats.LoggedInAt)} (${Reason}); ${DescribeLiveStats(Stats)}`;
    if (EndedBy) Logger.warn(Line);
    else Logger.info(Line);
  }
  Live.Resync = null;
  Live.Stats = null;
  MarkUnitReleased(Live.Key);
  Live.Ask = null;
  Live.LoginAsk = null;
  // A dropped connection leaves its wait pending; release it so its renew
  // timer stops (its restore then fails quietly on the closed session).
  if (Live.End) Live.End();
  Live.End = null;
  Live.Cancel = null;
  if (Live.Stopped) return;
  // A deliberate reconnect (a corrected password) is not a problem to show.
  if (Live.State !== 'unavailable' && !Live.RetrySoon) {
    SetLiveProblem(Live, Live.EndReason ? UNANSWERED_ERROR : 'The unit closed the connection');
  }
  Live.Refusals = Stats.TurnedAway ? Live.Refusals + 1 : 0;
  const Delay = Live.RetrySoon
    ? 0
    : Live.Refusals
      ? BUSY_RETRY_MS[Math.min(Live.Refusals, BUSY_RETRY_MS.length) - 1]!
      : LIVE_RETRY_MS;
  Live.RetrySoon = false;
  ReconnectIn(Live, Delay);
}

function ReconnectIn(Live: LiveSession, Delay: number): void {
  if (Live.RetryTimer) clearTimeout(Live.RetryTimer);
  Live.RetryTimer = setTimeout(() => {
    Live.RetryTimer = null;
    if (Live.Stopped) return;
    Live.State = 'connecting';
    Live.Message = null;
    ConnectLive(Live);
  }, Delay);
  if (typeof Live.RetryTimer.unref === 'function') Live.RetryTimer.unref();
}

// Stop waiting longer and longer for a unit that turned the live connection away:
// an operator wants it now, or the unit has just been seen to be free.
export function RetryBusy(Key: string): void {
  const Live = LiveForUnit(Key);
  if (!Live || !Live.Refusals) return;
  Live.Refusals = 0;
  if (Live.RetryTimer) ReconnectIn(Live, BUSY_RETRY_MS[0]!);
}

export function RetryLiveLevels(Target: MonitoringTargetLike): void {
  RetryBusy(LiveKey(ParseConfig(Target)));
}

function StopLive(Live: LiveSession): void {
  Live.Stopped = true;
  Live.EndReason = 'nobody is viewing the levels any more';
  if (Live.ResyncTimer) clearTimeout(Live.ResyncTimer);
  Live.ResyncTimer = null;
  if (LiveSessions.get(Live.Key) === Live) LiveSessions.delete(Live.Key);
  if (Live.LingerTimer) clearTimeout(Live.LingerTimer);
  Live.LingerTimer = null;
  // Until the connection has closed (meters put back), the next one waits.
  if (Live.Connection) {
    const Done: Promise<void> = Live.Connection.then(() => {
      if (Closing.get(Live.Key) === Done) Closing.delete(Live.Key);
    });
    Closing.set(Live.Key, Done);
  }
  if (Live.RetryTimer) clearTimeout(Live.RetryTimer);
  Live.RetryTimer = null;
  if (Live.FrameTimer) clearInterval(Live.FrameTimer);
  Live.FrameTimer = null;
  const Cancel = Live.Cancel;
  if (Live.End) {
    // Put the meters back, but never hold the unit's only connection for longer
    // than one check's budget doing it.
    Live.End();
    const Deadline = setTimeout(() => Cancel && Cancel(), Math.max(500, Live.Config.TimeoutMs | 0));
    if (typeof Deadline.unref === 'function') Deadline.unref();
  } else if (Cancel) Cancel();
}

// The monitor view shows levels for this check.
export function HasLiveLevels(Target: MonitoringTargetLike): boolean {
  const Wanted = ParseLevelsWanted(Target);
  return Wanted.Inputs || Wanted.Outputs;
}

// The dashboard tile shows levels for this check (when it is its monitor's only one).
export function GetTileWidget(Target: MonitoringTargetLike): MonitoringTileWidget | null {
  return ParseLevelsWanted(Target).TileChannels.length ? { Kind: 'levels' } : null;
}

export function StartLiveLevels(
  Target: MonitoringTargetLike,
  OnFrame: (Frame: LiveLevelsFrame) => void
): () => void {
  const Config = ParseConfig(Target);
  const Problem = ConfigProblem(Config);
  if (Problem) {
    OnFrame({ State: 'unavailable', Message: Problem, Channels: [] });
    return () => undefined;
  }

  const Key = LiveKey(Config);
  let Live = LiveSessions.get(Key);
  if (!Live) {
    const Created: LiveSession = {
      Key,
      Config,
      Subscribers: new Map(),
      Ask: null,
      LoginAsk: null,
      Levels: METER_CHANNELS.map(() => null),
      Faders: METER_CHANNELS.map(() => undefined),
      Mutes: METER_CHANNELS.map(() => undefined),
      LastMeterAt: 0,
      State: 'connecting',
      Message: null,
      Stopped: false,
      Cancel: null,
      End: null,
      RetryTimer: null,
      FrameTimer: null,
      LingerTimer: null,
      Refusals: 0,
      RetrySoon: false,
      Connection: null,
      Resync: null,
      ResyncTimer: null,
      Stats: null,
      EndReason: null,
    };
    Created.FrameTimer = setInterval(() => EmitLive(Created), LIVE_FRAME_MS);
    if (typeof Created.FrameTimer.unref === 'function') Created.FrameTimer.unref();
    LiveSessions.set(Key, Created);
    ConnectLive(Created);
    Live = Created;
  }
  const Session = Live;
  // Back before the linger ran out (e.g. the settings were just saved).
  if (Session.LingerTimer) clearTimeout(Session.LingerTimer);
  Session.LingerTimer = null;
  // A corrected password replaces one the unit refused; a working connection is
  // kept whatever the newcomer's settings say.
  if (!Session.Ask && Config.Password !== Session.Config.Password) {
    Session.Config = Config;
    Session.RetrySoon = true;
    if (Session.RetryTimer) {
      clearTimeout(Session.RetryTimer);
      Session.RetryTimer = null;
      Session.State = 'connecting';
      Session.Message = null;
      ConnectLive(Session);
    } else RestartLive(Session, 'the password was changed');
  }
  RetryBusy(Key);
  const Wanted = ParseLevelsWanted(Target);
  Session.Subscribers.set(OnFrame, Wanted);
  ScheduleResync(Session);
  OnFrame(LiveFrame(Session, Wanted));
  return () => {
    if (!Session.Subscribers.delete(OnFrame)) return;
    if (Session.Stopped) return;
    if (Session.Subscribers.size) {
      ScheduleResync(Session);
      return;
    }
    Session.LingerTimer = setTimeout(() => {
      Session.LingerTimer = null;
      if (!Session.Subscribers.size) StopLive(Session);
    }, UNIT_LINGER_MS);
    if (typeof Session.LingerTimer.unref === 'function') Session.LingerTimer.unref();
  };
}

// Move one channel's fader or mute from the monitor view. Rides on the held
// connection: there is no other while levels are showing.
export async function SetLiveLevel(
  Target: MonitoringTargetLike,
  ChannelID: string,
  Change: MonitorLiveLevelChange
): Promise<MonitorLiveLevelResult> {
  const Index = ID_INDEX.get(String(ChannelID));
  if (Index == null) return { Success: false, Error: `Unknown channel "${String(ChannelID)}"` };
  const Channel = METER_CHANNELS[Index]!;
  const Wanted = ParseLevelsWanted(Target);
  if (Channel.Group === 'Mixes') {
    return {
      Success: false,
      Error: 'Mix buses are shown on the tile only; they have no live control.',
    };
  }
  const Allowed = Channel.Group === 'Inputs' ? Wanted.InputControl : Wanted.OutputControl;
  if (!Allowed) {
    return {
      Success: false,
      Error: `Live ${Channel.Group === 'Inputs' ? 'input' : 'output'} control is turned off for this check.`,
    };
  }
  let Command: string;
  let Detail: string;
  const Live = LiveSessions.get(LiveKey(ParseConfig(Target)));
  const Label = ChannelLabel({
    Kind: Channel.Kind,
    Channel: Channel.Number,
    Name: Wanted.Labels[Channel.Kind].get(Channel.Number) || null,
  });
  if (typeof Change.Muted === 'boolean' && Change.Fader === undefined) {
    Command = `SET ${Channel.MuteKey}:${Change.Muted ? 'ON' : 'OFF'}`;
    Detail = `${Label} ${Change.Muted ? 'muted' : 'unmuted'}`;
  } else if (Change.Muted === undefined && Change.Fader !== undefined) {
    const Db = Change.Fader;
    if (Db !== null && !(typeof Db === 'number' && Db >= FADER_MIN_DB && Db <= FADER_MAX_DB)) {
      return {
        Success: false,
        Error: `A fader level must be from ${FADER_MIN_DB} to +${FADER_MAX_DB} dB, or −∞.`,
      };
    }
    const Value =
      Db === null ? '-INF' : `${Db > 0 ? '+' : ''}${(Math.round(Db * 10) / 10).toFixed(1)}`;
    Command = `SET ${Channel.FaderKey}:${Value}`;
    Detail = `${Label} fader set to ${Db === null ? '−∞' : `${Value} dB`}`;
  } else {
    return { Success: false, Error: 'Send either a fader level or a mute, not both.' };
  }
  if (!Live || !Live.Ask) {
    return { Success: false, Error: 'Live levels are not connected to the unit.' };
  }
  let Line: string;
  let Timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const BudgetMs = Math.max(500, Live.Config.TimeoutMs | 0);
    const Answer = await Promise.race([
      Live.Ask(Command),
      new Promise<null>((Resolve) => (Timer = setTimeout(() => Resolve(null), BudgetMs))),
    ]);
    if (Answer === null) {
      // Whatever is stuck on the shared connection would hold up everything after it.
      RestartLive(Live, `a fader or mute change took longer than ${BudgetMs} ms`);
      return {
        Success: false,
        Error: 'The unit did not answer in time. The change may or may not have been applied.',
      };
    }
    Line = Answer;
  } catch {
    return { Success: false, Error: 'The connection to the unit closed before it answered.' };
  } finally {
    if (Timer) clearTimeout(Timer);
  }
  const Parsed = ParseReply(Line);
  if (!Parsed || Parsed.Type !== 'SET') {
    return { Success: false, Error: `Unexpected reply "${Line.slice(0, 60)}"` };
  }
  const Refused = Object.entries(Parsed.Values).find(([, V]) => IsError(V));
  if (Refused) {
    return {
      Success: false,
      Error: `The unit refused ${Refused[0]} (${DescribeError(Refused[1])}).`,
    };
  }
  // Shown at once rather than after the next refresh.
  if (Change.Muted !== undefined) Live.Mutes[Index] = Change.Muted;
  else Live.Faders[Index] = Change.Fader ?? null;
  return { Success: true, Detail };
}
