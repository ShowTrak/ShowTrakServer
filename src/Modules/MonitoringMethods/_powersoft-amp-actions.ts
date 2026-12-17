// Powersoft amplifier operator actions (standby, output mute): the schema and
// RunAction, plus the parameter helpers for favourites and choices. Run never
// reaches anything here.
import type {
  MonitoringActionDef,
  MonitoringActionOptions,
  MonitoringActionResult,
  MonitoringResult,
  MonitoringSettingField,
  MonitoringTargetLike,
} from './types';
import { AddressPortError } from './_target-checks';
import {
  CMD,
  ExchangePowersoft,
  MAX_CHANNELS,
  ParseConfig,
  ParseReadGm,
} from './_powersoft-amp-protocol';

// --- Actions ----------------------------------------------------------------
//
// Each press opens its own socket and sends its requests with the same resend
// rule as the probe: every unanswered request is re-sent with the same cookie
// until answered or the Timeout passes. Each write sets an absolute state, so a
// resend the amplifier already acted on changes nothing. Nothing is cached, so
// there is no InvalidateCaches.

// STANDBY's ON-OFF-READ values for a write.
const STANDBY_SET_OPERATIVE = 1;
const STANDBY_SET_STANDBY = 2;

const CHANNEL_PARAM: MonitoringSettingField = {
  Key: 'Channel',
  Label: 'Output channel',
  // Free text with suggested choices, not a select: a select silently falls back
  // to its default for an unknown value, which would turn a mistyped OSC
  // channel into "All". RunAction validates instead.
  Type: 'string',
  Required: true,
  Options: [
    { value: 'all', label: 'All channels' },
    ...Array.from({ length: MAX_CHANNELS }, (_, I) => ({
      value: String(I + 1),
      label: `Channel ${I + 1}`,
    })),
  ],
  Note: 'An output channel number starting at 1, or All for every channel on the amplifier.',
};

export const Actions: MonitoringActionDef[] = [
  {
    ID: 'power.on',
    Label: 'Power On',
    Icon: 'power',
    Group: 'Power',
    Note: 'Takes the amplifier out of standby.',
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
    Label: 'Mute Output',
    Icon: 'volume-mute',
    Group: 'Mute',
    Destructive: true,
    Params: [CHANNEL_PARAM],
    Note: 'Mutes one output channel, or all of them (the output mute, "Way EQ" in Armonía).',
  },
  {
    ID: 'mute.off',
    Label: 'Unmute Output',
    Icon: 'volume-up',
    Group: 'Mute',
    Params: [CHANNEL_PARAM],
  },
];

// 'all', or a channel number 1–8; null for anything else.
export function ParseChannelParam(Value: unknown): 'all' | number | null {
  const Text = String(Value == null ? '' : Value)
    .trim()
    .toLowerCase();
  if (Text === 'all') return 'all';
  if (!/^[0-9]+$/.test(Text)) return null;
  const N = Number(Text);
  return N >= 1 && N <= MAX_CHANNELS ? N : null;
}

function ChannelsLabel(Channels: number[]): string {
  return Channels.length === 1 ? `Channel ${Channels[0]}` : `Channels ${Channels.join(', ')}`;
}

export async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown>
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Deadline = Date.now() + BudgetMs;

  if (ActionID === 'power.on' || ActionID === 'power.standby') {
    const On = ActionID === 'power.on';
    const Data = Buffer.from([On ? STANDBY_SET_OPERATIVE : STANDBY_SET_STANDBY, 0, 0, 0]);
    const Outcome = await ExchangePowersoft(
      Config,
      [{ Cmd: CMD.STANDBY, Data }],
      // The first exchange gets the whole budget, so a timeout names the
      // configured value rather than whatever was left a millisecond later.
      BudgetMs
    );
    if (!Outcome.Ok) return { Success: false, Error: Outcome.Error };
    const Answer = Outcome.Answers[0];
    if (!Answer || Answer[0] !== 1) {
      return { Success: false, Error: 'The amplifier did not accept the standby command' };
    }
    return {
      Success: true,
      Detail: On ? 'Amplifier taken out of standby' : 'Amplifier put into standby',
    };
  }

  if (ActionID !== 'mute.on' && ActionID !== 'mute.off') {
    return { Success: false, Error: `Unknown Powersoft amplifier action "${ActionID}"` };
  }
  const Wanted = ParseChannelParam(Params && Params.Channel);
  if (Wanted == null) {
    return { Success: false, Error: `Choose an output channel from 1 to ${MAX_CHANNELS}, or All` };
  }

  // Read the channel count first (READGM, read-only), so "All" covers exactly
  // the amplifier's outputs and a channel it does not have is named as such.
  const Read = await ExchangePowersoft(
    Config,
    [{ Cmd: CMD.READGM, Data: Buffer.alloc(0) }],
    BudgetMs
  );
  if (!Read.Ok) return { Success: false, Error: Read.Error };
  const Gm = Read.Answers[0] ? ParseReadGm(Read.Answers[0]) : null;
  if (!Gm) return { Success: false, Error: 'The amplifier did not report its channels' };
  if (Wanted !== 'all' && Wanted > Gm.NumChannels) {
    return {
      Success: false,
      Error: `This amplifier has ${Gm.NumChannels} output channels, so there is no channel ${Wanted}`,
    };
  }
  const Channels =
    Wanted === 'all' ? Array.from({ length: Gm.NumChannels }, (_, I) => I + 1) : [Wanted];
  if (!Channels.length) return { Success: false, Error: 'The amplifier reported no channels' };

  const Mute = ActionID === 'mute.on' ? 1 : 0;
  const Remaining = Deadline - Date.now();
  if (Remaining <= 0) return { Success: false, Error: 'Ran out of time before sending the mute' };
  const Write = await ExchangePowersoft(
    Config,
    Channels.map((Ch) => ({ Cmd: CMD.WRITEOUTMUTE, Data: Buffer.from([Ch - 1, Mute, 0, 0]) })),
    Remaining
  );
  if (!Write.Ok) return { Success: false, Error: Write.Error };
  const Done: number[] = [];
  const Failed: number[] = [];
  Channels.forEach((Ch, I) => {
    const Answer = Write.Answers[I];
    if (Answer && Answer[0] === 1) Done.push(Ch);
    else Failed.push(Ch);
  });
  const Verb = Mute ? 'muted' : 'unmuted';
  const Everything = Wanted === 'all';
  if (!Failed.length) {
    return { Success: true, Detail: `${Everything ? 'All outputs' : ChannelsLabel(Done)} ${Verb}` };
  }
  return {
    Success: false,
    Error: Done.length
      ? `${ChannelsLabel(Done)} ${Verb}, but the amplifier did not confirm ${ChannelsLabel(Failed).toLowerCase()}`
      : `The amplifier did not confirm the ${Mute ? 'mute' : 'unmute'}`,
  };
}

// Offer only the output channels the amplifier reported.
export function GetActionOptions(Result: MonitoringResult): MonitoringActionOptions {
  const Count = Number(Result && Result.NumChannels);
  if (!Number.isInteger(Count) || Count < 1) return {};
  return {
    Channel: [
      { value: 'all', label: 'All channels' },
      ...Array.from({ length: Math.min(Count, MAX_CHANNELS) }, (_, I) => ({
        value: String(I + 1),
        label: `Channel ${I + 1}`,
      })),
    ],
  };
}

export function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  if (ActionID !== 'mute.on' && ActionID !== 'mute.off') return null;
  const Wanted = ParseChannelParam(Params && Params.Channel);
  if (Wanted == null) return null;
  const Verb = ActionID === 'mute.on' ? 'Mute' : 'Unmute';
  return Wanted === 'all' ? `${Verb} All Outputs` : `${Verb} Output ${Wanted}`;
}
