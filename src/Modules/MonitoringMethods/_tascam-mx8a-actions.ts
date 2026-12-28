// Controllable actions for the TASCAM MX-8A.
//
// Each press opens its own session (same port, password and budget as the
// check), logs in, sends ONE documented SET and closes as soon as the unit
// answers `OK SET` (applied) or `OK SET Key:ERR<n>` / `NG ...` (refused):
//   SET DEVICE/IDENTIFY:EXE            flash the unit's front panel (about 5 s)
//   SET TESTTONE/ENABLE:OFF            stop the test tone
//   SET ANLGIN|MIX|ANLGOUT/<n>/MUTE:ON|OFF
//   SET DEVICE/RESET:BOOT              reboot (FACT, the factory reset, is never sent)
// Turning the test tone ON is deliberately absent: it sends a tone at whatever
// level was last set to whichever outputs have it enabled.
import type {
  MonitoringActionDef,
  MonitoringActionResult,
  MonitoringSettingField,
  MonitoringTargetLike,
} from './types';
import {
  CHANNELS,
  ConfigProblem,
  KIND_LABEL,
  KIND_PREFIX,
  ParseConfig,
  type ChannelKind,
  type MxConfig,
} from './_tascam-mx8a-settings';
import { DescribeError, IsError, ParseReply, RunMxSession } from './_tascam-mx8a-protocol';
import type { LiveSession } from './_tascam-mx8a-levels';
import { RetryBusy } from './_tascam-mx8a-live';
import {
  BUSY_ERROR,
  LiveAskFor,
  LiveForUnit,
  LiveKey,
  OnUnit,
  RecentlyUnanswered,
  RestartLive,
  UNANSWERED_ERROR,
} from './_tascam-mx8a-unit';

const CHANNEL_NOTE = 'The channel number, 1 to 8.';

function ChannelParam(Kind: ChannelKind): MonitoringSettingField {
  return {
    Key: 'Channel',
    Label: `${KIND_LABEL[Kind]} number`,
    Type: 'number',
    Required: true,
    Note: CHANNEL_NOTE,
  };
}

const MUTE_GROUPS: Record<ChannelKind, string> = {
  input: 'Inputs',
  mix: 'Mix Buses',
  output: 'Outputs',
};

function MuteActions(Kind: ChannelKind): MonitoringActionDef[] {
  const Noun = Kind === 'mix' ? 'Mix Bus' : KIND_LABEL[Kind];
  return [
    {
      ID: `${Kind}.mute`,
      Label: `Mute ${Noun}`,
      Icon: 'volume-mute',
      Group: MUTE_GROUPS[Kind],
      Destructive: true,
      Params: [ChannelParam(Kind)],
      Note: `Mutes one ${Noun.toLowerCase()} on the unit.`,
    },
    {
      ID: `${Kind}.unmute`,
      Label: `Unmute ${Noun}`,
      Icon: 'volume-up',
      Group: MUTE_GROUPS[Kind],
      Params: [ChannelParam(Kind)],
      Note: `Unmutes one ${Noun.toLowerCase()} on the unit.`,
    },
  ];
}

export const Actions: MonitoringActionDef[] = [
  {
    ID: 'identify',
    Label: 'Identify',
    Icon: 'lightbulb',
    Group: 'Device',
    Note: 'Flashes the unit’s front panel for about five seconds so it can be found in the rack.',
  },
  {
    ID: 'testtone.off',
    Label: 'Stop Test Tone',
    Icon: 'soundwave',
    Group: 'Device',
    Note: 'Turns test tone mode off on every output.',
  },
  ...MuteActions('input'),
  ...MuteActions('mix'),
  ...MuteActions('output'),
  {
    ID: 'reboot',
    Label: 'Reboot',
    Icon: 'arrow-clockwise',
    Group: 'Device',
    Destructive: true,
    Note: 'Restarts the unit. Audio stops until it has started again.',
  },
];

const NotSent = `${UNANSWERED_ERROR}. The command was not sent.`;

interface BuiltAction {
  Ok: true;
  Command: string;
  Detail: string;
  // The unit drops the connection when it restarts, which may come before the reply.
  CloseMeansDone?: boolean;
}

// Validate an action's parameters and build its one command. Pure; exported
// via _internal for unit tests.
export function BuildActionCommand(
  ActionID: string,
  Params: Record<string, unknown>
): BuiltAction | { Ok: false; Error: string } {
  if (ActionID === 'identify') {
    return { Ok: true, Command: 'SET DEVICE/IDENTIFY:EXE', Detail: 'Identifying' };
  }
  if (ActionID === 'testtone.off') {
    return { Ok: true, Command: 'SET TESTTONE/ENABLE:OFF', Detail: 'Test tone off' };
  }
  if (ActionID === 'reboot') {
    return {
      Ok: true,
      Command: 'SET DEVICE/RESET:BOOT',
      Detail: 'Rebooting',
      CloseMeansDone: true,
    };
  }
  const Match = /^(input|mix|output)\.(mute|unmute)$/.exec(ActionID);
  if (Match) {
    const Kind = Match[1] as ChannelKind;
    const Mute = Match[2] === 'mute';
    const Raw = Params.Channel;
    const Channel =
      Raw == null || Raw === '' || typeof Raw === 'boolean'
        ? NaN
        : Number(typeof Raw === 'string' ? Raw.trim() : Raw);
    if (!Number.isInteger(Channel) || Channel < 1 || Channel > CHANNELS) {
      return {
        Ok: false,
        Error: `${KIND_LABEL[Kind]} number must be a number from 1 to ${CHANNELS}.`,
      };
    }
    const Noun = Kind === 'mix' ? 'Mix bus' : KIND_LABEL[Kind];
    return {
      Ok: true,
      Command: `SET ${KIND_PREFIX[Kind]}/${Channel}/MUTE:${Mute ? 'ON' : 'OFF'}`,
      Detail: `${Noun} ${Channel} ${Mute ? 'muted' : 'unmuted'}`,
    };
  }
  return { Ok: false, Error: `Unknown MX-8A action "${ActionID}"` };
}

function SendUnitCommand(Config: MxConfig, Built: BuiltAction): Promise<MonitoringActionResult> {
  let Sent = false;
  return RunMxSession<MonitoringActionResult>({
    Config,
    OnEnded: (Kind, Spoke) => {
      if (Sent && Built.CloseMeansDone && Kind === 'close') {
        return { Success: true, Detail: Built.Detail };
      }
      if (Sent) {
        return {
          Success: false,
          Error:
            Kind === 'timeout'
              ? 'The unit did not answer in time. The command may or may not have been applied.'
              : 'The unit closed the connection before answering',
        };
      }
      return {
        Success: false,
        Error: Spoke
          ? 'The unit did not finish the login in time'
          : Kind === 'timeout'
            ? `No reply from the MX-8A after ${Math.max(500, Config.TimeoutMs | 0)}ms`
            : 'Connection closed before any reply',
      };
    },
    OnError: (Message) => ({ Success: false, Error: Message }),
    OnLogin: async (State, Reply, Ask) => {
      if (State === 'busy') {
        const Ours = RecentlyUnanswered(LiveKey(Config));
        return { Success: false, Error: Ours ? NotSent : BUSY_ERROR };
      }
      if (State === 'refused') {
        return {
          Success: false,
          Error: 'The unit refused the password. Check it in the check settings.',
        };
      }
      if (State === 'unexpected') {
        return {
          Success: false,
          Error: `Unexpected reply "${Reply.slice(0, 60)}". Is this an MX-8A control port?`,
        };
      }
      Sent = true;
      return InterpretSetReply(await Ask(Built.Command), Built);
    },
  });
}

export async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown>
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  const Problem = ConfigProblem(Config);
  if (Problem) return { Success: false, Error: Problem };
  const Built = BuildActionCommand(ActionID, Params || {});
  if (!Built.Ok) return { Success: false, Error: Built.Error };
  const Key = LiveKey(Config);
  RetryBusy(Key);
  const Ask = await LiveAskFor(Key, Config.TimeoutMs);
  if (Ask === 'unanswered') return { Success: false, Error: NotSent };
  if (Ask) return SendOverLive(Ask.Live, Ask.Ask, Built);
  return OnUnit(Key, () => {
    const Live = LiveForUnit(Key);
    if (Live && Live.Ask) return SendOverLive(Live, Live.Ask, Built);
    return SendUnitCommand(Config, Built);
  });
}

// An action on the held live connection: the unit allows no other.
async function SendOverLive(
  Live: LiveSession,
  Ask: (Command: string) => Promise<string>,
  Built: BuiltAction
): Promise<MonitoringActionResult> {
  let Timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const Line = await Promise.race([
      Ask(Built.Command),
      new Promise<null>((Resolve) => {
        Timer = setTimeout(() => Resolve(null), Math.max(500, Live.Config.TimeoutMs | 0));
      }),
    ]);
    if (Line === null) {
      RestartLive(
        Live,
        `an action took longer than ${Math.max(500, Live.Config.TimeoutMs | 0)} ms`
      );
      return {
        Success: false,
        Error: 'The unit did not answer in time. The command may or may not have been applied.',
      };
    }
    return InterpretSetReply(Line, Built);
  } catch {
    // A reboot drops the connection, possibly before it answers.
    if (Built.CloseMeansDone) return { Success: true, Detail: Built.Detail };
    return { Success: false, Error: 'The unit closed the connection before answering' };
  } finally {
    if (Timer) clearTimeout(Timer);
  }
}

// What the unit's answer to a SET means for an action.
function InterpretSetReply(Line: string, Built: BuiltAction): MonitoringActionResult {
  const Parsed = ParseReply(Line);
  if (!Parsed) {
    return {
      Success: false,
      Error: /^NG\b/i.test(Line)
        ? 'The unit did not recognise the command.'
        : `Unexpected reply "${Line.slice(0, 60)}"`,
    };
  }
  const Refused = Object.entries(Parsed.Values).find(([, V]) => IsError(V));
  if (Refused) {
    return {
      Success: false,
      Error: `The unit refused ${Refused[0]} (${DescribeError(Refused[1])}).`,
    };
  }
  return { Success: true, Detail: Built.Detail };
}

export function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  const Action = Actions.find((A) => A.ID === ActionID);
  if (!Action) return null;
  if (!Action.Params) return Action.Label;
  const Channel = String(Params.Channel == null ? '' : Params.Channel).trim();
  return Channel ? `${Action.Label} ${Channel}` : null;
}
