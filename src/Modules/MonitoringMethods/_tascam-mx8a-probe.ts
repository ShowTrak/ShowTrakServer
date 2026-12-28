// The TASCAM MX-8A check's probe: the reads one check makes, over the live
// connection when one is held (the unit allows no other) or over a session of
// its own, taking turns with the other checks and actions on the unit.
import { SocketFailure, type SessionProbe } from './_dsp-console-shared';
import {
  CHANNELS,
  KIND_PREFIX,
  type ChannelKind,
  type MonitoredChannel,
  type MxConfig,
} from './_tascam-mx8a-settings';
import {
  DescribeError,
  GetValues,
  IsError,
  OnOff,
  RunMxSession,
  Text,
  UnexpectedReply,
  type LoginState,
} from './_tascam-mx8a-protocol';
import type { LiveSession } from './_tascam-mx8a-levels';
import { RetryBusy } from './_tascam-mx8a-live';
import {
  ClearUnanswered,
  LiveAskFor,
  LiveForUnit,
  LiveKey,
  Logger,
  NoteAnswered,
  NoteSilent,
  OnUnit,
  RecentlyUnanswered,
  RestartLive,
} from './_tascam-mx8a-unit';

// --- One-connection probe --------------------------------------------------------

export interface MuteReading {
  Kind: ChannelKind;
  Channel: number;
  Muted: boolean | null;
  Name: string | null;
  // Why the mute could not be read.
  Error: string | null;
}

export interface MxSnapshot {
  // 'unanswered': no login was possible, and it is a connection of our own the unit
  // is not answering that stands in the way, not another controller.
  Login: LoginState | 'unanswered';
  // The unit's reply when the login did not succeed.
  LoginReply: string | null;
  Model: string | null;
  DeviceName: string | null;
  Firmware: string | null;
  Serial: string | null;
  SampleRate: number | null;
  TestTone: boolean | null;
  // Outputs the test tone is switched on for; null = not read.
  TestToneOutputs: number[] | null;
  Mutes: MuteReading[] | null;
  // A stage that did not finish inside the budget, as a human reason.
  Incomplete: string | null;
}

export type MxProbe = SessionProbe<MxSnapshot>;

function EmptySnapshot(): MxSnapshot {
  return {
    Login: 'unexpected',
    LoginReply: null,
    Model: null,
    DeviceName: null,
    Firmware: null,
    Serial: null,
    SampleRate: null,
    TestTone: null,
    TestToneOutputs: null,
    Mutes: null,
    Incomplete: null,
  };
}

// Every read the check makes, on a logged-in session. OnStage names the step in
// progress, for a timeout message.
async function ReadUnit(
  Ask: (Command: string) => Promise<string>,
  Channels: MonitoredChannel[],
  Snapshot: MxSnapshot,
  OnStage: (Stage: string) => void
): Promise<void> {
  let Stage = 'the device read';
  const SetStage = (Next: string) => {
    Stage = Next;
    OnStage(Next);
  };
  try {
    SetStage('the device read');
    const Device = await GetValues(Ask, [
      'DEVICE/MODELNAME',
      'DEVICE/NAME',
      'DEVICE/VER/SYSTEM',
      'DEVICE/SERIAL',
      'DEVICE/SAMPLE',
      'TESTTONE/ENABLE',
    ]);
    Snapshot.Model = Text(Device['DEVICE/MODELNAME']);
    Snapshot.DeviceName = Text(Device['DEVICE/NAME']);
    Snapshot.Firmware = Text(Device['DEVICE/VER/SYSTEM']);
    Snapshot.Serial = Text(Device['DEVICE/SERIAL']);
    const Rate = Number(Device['DEVICE/SAMPLE']);
    Snapshot.SampleRate = Number.isFinite(Rate) && Rate > 0 ? Rate : null;
    Snapshot.TestTone = OnOff(Device['TESTTONE/ENABLE']);

    if (Snapshot.TestTone) {
      SetStage('the test tone read');
      const Keys = Array.from({ length: CHANNELS }, (_, I) => `ANLGOUT/${I + 1}/TESTTONE`);
      const Outputs = await GetValues(Ask, Keys);
      Snapshot.TestToneOutputs = Keys.map((Key, I) => (OnOff(Outputs[Key]) ? I + 1 : 0)).filter(
        (N) => N > 0
      );
    }

    if (Channels.length) {
      SetStage('the mute read');
      const MuteKey = (C: MonitoredChannel) => `${KIND_PREFIX[C.Kind]}/${C.Channel}/MUTE`;
      const Values = await GetValues(Ask, Channels.map(MuteKey));
      const Readings: MuteReading[] = Channels.map((C) => {
        const Value = Values[MuteKey(C)];
        const Muted = OnOff(Value);
        return {
          Kind: C.Kind,
          Channel: C.Channel,
          Muted,
          Name: null,
          Error:
            Muted != null
              ? null
              : Value == null
                ? 'No answer'
                : IsError(Value)
                  ? DescribeError(Value)
                  : `Unexpected value "${Value.slice(0, 40)}"`,
        };
      });
      Snapshot.Mutes = Readings;
    }
  } catch (Err) {
    if (!(Err instanceof UnexpectedReply)) throw Err;
    Snapshot.Incomplete = `${Err.message} during ${Stage}`;
  }
}

export async function QueryUnit(Config: MxConfig, Channels: MonitoredChannel[]): Promise<MxProbe> {
  // While live levels are showing, this server already holds the unit's only
  // connection, so the reads ride on it (between meter lines) instead of being
  // turned away as "Another User Already Connected". One still connecting is
  // waited for rather than raced.
  const Key = LiveKey(Config);
  const StartedAt = Date.now();
  const Ask = await LiveAskFor(Key, Config.TimeoutMs);
  if (Ask === 'unanswered') {
    return {
      Reachable: true,
      LatencyMs: Math.max(0, Date.now() - StartedAt),
      Snapshot: { ...EmptySnapshot(), Login: 'unanswered' },
    };
  }
  if (Ask) return QueryOverLive(Config, Ask.Ask, Ask.Live, Channels);
  return OnUnit(Key, () => {
    // A live session may have come up while this waited its turn.
    const Live = LiveForUnit(Key);
    if (Live && Live.Ask) return QueryOverLive(Config, Live.Ask, Live, Channels);
    return QueryOwnSession(Config, Channels);
  });
}

async function QueryOverLive(
  Config: MxConfig,
  Ask: (Command: string) => Promise<string>,
  Live: LiveSession,
  Channels: MonitoredChannel[]
): Promise<MxProbe> {
  const Snapshot = EmptySnapshot();
  Snapshot.Login = 'ok';
  const StartedAt = Date.now();
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  let Stage = 'the device read';
  let Timer: ReturnType<typeof setTimeout> | null = null;
  const TimedOut = new Promise<'timeout'>((Resolve) => {
    Timer = setTimeout(() => Resolve('timeout'), BudgetMs);
  });
  let Outcome: 'done' | 'timeout' | 'ended';
  try {
    Outcome = await Promise.race([
      ReadUnit(Ask, Channels, Snapshot, (Next) => (Stage = Next)).then(() => 'done' as const),
      TimedOut,
    ]);
  } catch {
    Outcome = 'ended';
  } finally {
    if (Timer) clearTimeout(Timer);
  }
  if (Outcome === 'ended') {
    // The live connection dropped mid-read; it reconnects on its own. Read on a
    // session of our own meanwhile.
    return QueryOwnSession(Config, Channels);
  }
  if (Outcome === 'done') NoteAnswered(Config);
  if (Outcome === 'timeout') {
    Snapshot.Incomplete = `The unit did not finish ${Stage} in time`;
    // A read stuck on the shared connection would hold up every later one.
    RestartLive(Live, `the check's ${Stage} took longer than ${BudgetMs} ms`);
  }
  return { Reachable: true, LatencyMs: Date.now() - StartedAt, Snapshot };
}

async function QueryOwnSession(Config: MxConfig, Channels: MonitoredChannel[]): Promise<MxProbe> {
  const Probe = await QueryOwnSessionOnce(Config, Channels);
  if (Probe.Reachable) {
    const Key = LiveKey(Config);
    if (Probe.Snapshot.Login === 'busy' && RecentlyUnanswered(Key)) {
      Probe.Snapshot.Login = 'unanswered';
    }
    if (Probe.Snapshot.Login === 'ok' && !Probe.Snapshot.Incomplete) ClearUnanswered(Key);
    // Whoever held the connection has let go of it.
    if (Probe.Snapshot.Login === 'ok') RetryBusy(Key);
    if (Probe.Snapshot.Login !== 'unexpected')
      NoteAnswered(Config, Probe.Snapshot.Login === 'busy');
    if (Probe.Snapshot.Login === 'ok' && Probe.Snapshot.Incomplete) {
      Logger.warn(
        `${Config.Address}: logged in but ${Probe.Snapshot.Incomplete.replace(/^The unit/, 'the unit')}`
      );
    }
  } else NoteSilent(Config, Probe.Error);
  return Probe;
}

function QueryOwnSessionOnce(Config: MxConfig, Channels: MonitoredChannel[]): Promise<MxProbe> {
  const Snapshot = EmptySnapshot();
  let Stage = 'the login';
  const StartedAt = Date.now();

  const Reached = (): MxProbe => ({
    Reachable: true,
    LatencyMs: Date.now() - StartedAt,
    Snapshot,
  });

  return RunMxSession<MxProbe>({
    Config,
    OnEnded: (Kind, Spoke) => {
      if (!Spoke) {
        return {
          Reachable: false,
          Error:
            Kind === 'timeout'
              ? `No reply from the MX-8A after ${Math.max(500, Config.TimeoutMs | 0)}ms`
              : 'Connection closed before any reply',
          Refused: false,
        };
      }
      if (Snapshot.Login === 'ok') Snapshot.Incomplete = `The unit did not finish ${Stage} in time`;
      else Snapshot.LoginReply = Snapshot.LoginReply || 'No login reply';
      return Reached();
    },
    OnError: SocketFailure,
    OnLogin: async (State, Reply, Ask) => {
      Snapshot.Login = State;
      if (State !== 'ok') {
        Snapshot.LoginReply = Reply.slice(0, 120);
        return Reached();
      }
      await ReadUnit(Ask, Channels, Snapshot, (Next) => (Stage = Next));
      return Reached();
    },
  });
}
