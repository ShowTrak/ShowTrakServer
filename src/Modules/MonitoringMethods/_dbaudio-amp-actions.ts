// d&b amplifier operator actions: power on, standby and channel mute, each
// sent as one Set in its own short session.
import { ONO_DEVICE_MANAGER, ReadModelDescription, type GetReply } from './_aes70-shared';
import type {
  MonitoringActionDef,
  MonitoringActionResult,
  MonitoringSettingField,
  MonitoringTargetLike,
} from './types';
import {
  AmpONo,
  CHANNEL_LETTERS,
  CONFIG_MUTE,
  DM_GET_MODEL,
  FamilyFor,
  JoinLetters,
  MUTE_SET_STATE,
  MUTE_STATE_MUTED,
  MUTE_STATE_UNMUTED,
  OBJECTS,
  ParseConfig,
  PowerError,
  ReplyError,
  RunOnAmp,
  SWITCH_SET_POSITION,
} from './_dbaudio-amp-protocol';

// --- Actions -----------------------------------------------------------------------
//
// Each press opens its own short session on the check's port(s), sends the Set
// and waits for the amplifier's response. Nothing is cached, so there is no
// InvalidateCaches: the follow-up probe reads the amplifier afresh.

const CHANNEL_PARAM: MonitoringSettingField = {
  Key: 'Channel',
  Label: 'Channel',
  // Free text with suggested choices, not a select: a select silently falls back
  // to its default for an unknown value, which would turn a mistyped OSC
  // channel into "All". RunAction validates instead.
  Type: 'string',
  Required: true,
  Options: [
    { value: 'all', label: 'All channels' },
    ...CHANNEL_LETTERS.map((Letter) => ({ value: Letter, label: `Channel ${Letter}` })),
  ],
  Note: 'A, B, C or D, or All for every channel.',
};

export const Actions: MonitoringActionDef[] = [
  {
    ID: 'power.on',
    Label: 'Power On',
    Icon: 'power',
    Group: 'Power',
    Note: 'Brings the amplifier out of standby.',
  },
  {
    ID: 'power.standby',
    Label: 'Standby',
    Icon: 'power',
    Group: 'Power',
    Destructive: true,
    Note: 'Puts the amplifier into standby. Every output goes silent until it is powered on again.',
  },
  {
    ID: 'mute.on',
    Label: 'Mute Channel',
    Icon: 'volume-mute',
    Group: 'Mute',
    Destructive: true,
    Params: [CHANNEL_PARAM],
    Note: 'Mutes one output channel, or all four.',
  },
  {
    ID: 'mute.off',
    Label: 'Unmute Channel',
    Icon: 'volume-up',
    Group: 'Mute',
    Params: [CHANNEL_PARAM],
  },
];

// The channel numbers (1–4) a Channel parameter names, or null when it names
// none. Letters A–D or digits 1–4, any case; "all" is every channel.
export function ParseChannelParam(Value: unknown): number[] | null {
  const Text = String(Value == null ? '' : Value)
    .trim()
    .toUpperCase();
  if (Text === 'ALL') return [1, 2, 3, 4];
  const Letter = CHANNEL_LETTERS.indexOf(Text);
  if (Letter >= 0) return [Letter + 1];
  return /^[1-4]$/.test(Text) ? [Number(Text)] : null;
}

function LetterOf(Channel: number): string {
  return CHANNEL_LETTERS[Channel - 1] || String(Channel);
}

function ChannelsLabel(Channels: number[]): string {
  if (Channels.length === CHANNEL_LETTERS.length) return 'All channels';
  return JoinLetters(Channels.map(LetterOf)).replace(/^c/, 'C');
}

function U16(Value: number): Buffer {
  const Out = Buffer.alloc(2);
  Out.writeUInt16BE(Value);
  return Out;
}

export async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown>
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  if (!Config.Address) return { Success: false, Error: 'No address configured' };
  if (Config.Port > 65535) return { Success: false, Error: `Invalid port: ${Config.Port}` };

  const IsPower = ActionID === 'power.on' || ActionID === 'power.standby';
  const IsMute = ActionID === 'mute.on' || ActionID === 'mute.off';
  if (!IsPower && !IsMute) {
    return { Success: false, Error: `Unknown d&b amplifier action "${ActionID}"` };
  }
  let Channels: number[] = [];
  if (IsMute) {
    const Parsed = ParseChannelParam(Params && Params.Channel);
    if (!Parsed) return { Success: false, Error: 'Choose a channel: A, B, C, D or All' };
    Channels = Parsed;
  }

  // One reply per Set sent: channel 0 for power.
  let Replies: Array<{ Channel: number; Reply: GetReply }> = [];
  const { Probe } = await RunOnAmp(Config, () => {
    Replies = [];
    return async (Call) => {
      if (IsPower) {
        // The power object differs on the 5D; in auto mode read the model first.
        let ModelName: string | null = null;
        if (Config.Model === 'auto') {
          const Desc = await Call(ONO_DEVICE_MANAGER, ...DM_GET_MODEL);
          const Parsed = Desc.Ok ? ReadModelDescription(Desc.Params) : null;
          ModelName = Parsed ? Parsed.Name : null;
        }
        const Objects = OBJECTS[FamilyFor(Config.Model, ModelName)];
        const Position = U16(ActionID === 'power.on' ? 1 : 0);
        const Reply = await Call(AmpONo(0, Objects.PwrOn), ...SWITCH_SET_POSITION, Position, 1);
        Replies.push({ Channel: 0, Reply });
        return;
      }
      const State = Buffer.from([ActionID === 'mute.on' ? MUTE_STATE_MUTED : MUTE_STATE_UNMUTED]);
      Replies = await Promise.all(
        Channels.map(async (Ch) => ({
          Channel: Ch,
          Reply: await Call(AmpONo(Ch, CONFIG_MUTE), ...MUTE_SET_STATE, State, 1),
        }))
      );
    };
  });

  if (!Probe.Reachable) return { Success: false, Error: Probe.Error };
  if (!Probe.IsAes70) {
    return { Success: false, Error: 'The device answered, but not as an AES70 (OCA) amplifier' };
  }
  if (Probe.Incomplete) {
    return { Success: false, Error: 'The amplifier did not confirm the command in time' };
  }

  const Failed = Replies.filter((R) => !R.Reply.Ok);
  const FirstFailure = Failed[0];
  const Reason = FirstFailure && !FirstFailure.Reply.Ok ? ReplyError(FirstFailure.Reply.Error) : '';
  if (IsPower) {
    if (Failed.length) {
      return { Success: false, Error: `The amplifier refused: ${PowerError(Reason)}` };
    }
    return {
      Success: true,
      Detail: ActionID === 'power.on' ? 'Amplifier powered on' : 'Amplifier put into standby',
    };
  }
  const Verb = ActionID === 'mute.on' ? 'muted' : 'unmuted';
  if (!Failed.length) return { Success: true, Detail: `${ChannelsLabel(Channels)} ${Verb}` };
  const Done = Replies.filter((R) => R.Reply.Ok).map((R) => R.Channel);
  const FailedLabel = JoinLetters(Failed.map((R) => LetterOf(R.Channel)));
  return {
    Success: false,
    Error: Done.length
      ? `${ChannelsLabel(Done)} ${Verb}, but the amplifier refused ${FailedLabel}: ${Reason}`
      : `The amplifier refused: ${Reason}`,
  };
}

// No GetActionOptions: every amplifier this method covers has four channels,
// so the parameter's own Options already list the real choices.

export function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  if (ActionID !== 'mute.on' && ActionID !== 'mute.off') return null;
  const Channels = ParseChannelParam(Params && Params.Channel);
  if (!Channels) return null;
  const Verb = ActionID === 'mute.on' ? 'Mute' : 'Unmute';
  return Channels.length === CHANNEL_LETTERS.length
    ? `${Verb} All Channels`
    : `${Verb} Channel ${Channels.map(LetterOf).join(', ')}`;
}
