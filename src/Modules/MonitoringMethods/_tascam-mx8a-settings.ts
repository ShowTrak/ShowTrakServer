// The TASCAM MX-8A check's settings and the options read from them: the
// control connection, the health checks, the channel names and the live levels.
// The protocol notes are at the top of tascam-mx8a.ts.
import { ParseTcpConfig, type TcpConfig } from './_dsp-console-shared';
import { AddressPortError } from './_target-checks';
import type { MonitoringSettingField, MonitoringTargetLike } from './types';

const DEFAULT_PORT = 54726;
const DEFAULT_TIMEOUT_MS = 4000;
// The MX-8A has 8 analog inputs, 8 mix buses and 8 analog outputs.
export const CHANNELS = 8;
// The unit's noise floor sits around −95 to −98 dBFS; below this reads as silence.
export const DEFAULT_SILENCE_DB = -90;
// Fader range per the spec: −∞, or −127.0 to +10.0 dB in 0.1 dB steps.
export const FADER_MIN_DB = -127;
export const FADER_MAX_DB = 10;

export const Settings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'Control port',
    Type: 'number',
    Default: DEFAULT_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
    Note: 'The MX-8A accepts control commands on TCP 54726. The port is fixed on the unit.',
  },
  {
    Key: 'Password',
    Label: 'Password',
    Type: 'string',
    Default: '',
    Sensitive: true,
    Note: 'The network password set in MX Connect. Leave blank when none is set, as on a new unit.',
  },
  {
    Key: 'CheckTestTone',
    Label: 'Check test tone',
    Type: 'boolean',
    Default: true,
    Note: 'Degraded while test tone mode is on, naming the outputs it is sent to.',
  },
  {
    Key: 'CheckMutes',
    Label: 'Check mutes',
    Type: 'boolean',
    Default: false,
    Note: 'Degraded while any listed input, mix bus or output is muted.',
  },
  {
    Key: 'MonitoredInputs',
    Label: 'Inputs that must not be muted',
    // Checkboxes. Checks saved before 3.29.0 hold bare numbers ([3]), which the
    // field reads as this group's channels; new saves store IDs ('in:3').
    Type: 'channels',
    Groups: [
      {
        Prefix: 'in',
        Label: 'Inputs',
        Count: CHANNELS,
        ItemDefault: 'Channel {n}',
        NamesKey: 'InputLabels',
      },
    ],
    Default: [],
    VisibleWhen: { Key: 'CheckMutes', Equals: true },
    Note: 'Tick each input that should never be muted. The check reads Degraded while any ticked one is.',
  },
  {
    Key: 'MonitoredMixes',
    Label: 'Mix buses that must not be muted',
    // Checkboxes. Checks saved before 3.29.0 hold bare numbers ([3]), which the
    // field reads as this group's channels; new saves store IDs ('mix:3').
    Type: 'channels',
    Groups: [
      {
        Prefix: 'mix',
        Label: 'Mix buses',
        Count: CHANNELS,
        ItemDefault: 'Mix {n}',
        NamesKey: 'MixLabels',
      },
    ],
    Default: [],
    VisibleWhen: { Key: 'CheckMutes', Equals: true },
    Note: 'Tick each mix bus that should never be muted. The check reads Degraded while any ticked one is.',
  },
  {
    Key: 'MonitoredOutputs',
    Label: 'Outputs that must not be muted',
    // Checkboxes. Checks saved before 3.29.0 hold bare numbers ([3]), which the
    // field reads as this group's channels; new saves store IDs ('out:3').
    Type: 'channels',
    Groups: [
      {
        Prefix: 'out',
        Label: 'Outputs',
        Count: CHANNELS,
        ItemDefault: 'Output {n}',
        NamesKey: 'OutputLabels',
      },
    ],
    Default: [],
    VisibleWhen: { Key: 'CheckMutes', Equals: true },
    Note: 'Tick each output that should never be muted. The check reads Degraded while any ticked one is.',
  },
  {
    Key: 'ReadLevels',
    Label: 'Show live input levels',
    Type: 'boolean',
    Default: false,
    Note: 'Shows the eight input meters (pre-fader) in the monitor view while it is open. While they are showing, ShowTrak holds the unit’s only control connection, so MX Connect or a control system cannot connect.',
  },
  {
    Key: 'InputControl',
    Label: 'Live input control',
    Type: 'boolean',
    Default: false,
    VisibleWhen: { Key: 'ReadLevels', Equals: true },
    Note: 'Adds a fader and a mute button to each input in the monitor view. Changes are sent to the unit straight away, with no confirmation.',
  },
  {
    Key: 'ReadOutputLevels',
    Label: 'Show live output levels',
    Type: 'boolean',
    Default: false,
    Note: 'Shows the eight output meters in the monitor view while it is open. While they are showing, ShowTrak holds the unit’s only control connection, so MX Connect or a control system cannot connect.',
  },
  {
    Key: 'OutputControl',
    Label: 'Live output control',
    Type: 'boolean',
    Default: false,
    VisibleWhen: { Key: 'ReadOutputLevels', Equals: true },
    Note: 'Adds a fader and a mute button to each output in the monitor view. Changes are sent to the unit straight away, with no confirmation.',
  },
  {
    Key: 'ShowTileLevels',
    Label: 'Show levels on the tile',
    Type: 'boolean',
    Default: false,
    Note: 'Shows the chosen channels’ meters at the bottom of the monitor’s dashboard tile, when this is the monitor’s only check. The dashboard is usually open, so ShowTrak then holds the unit’s only control connection almost all the time: MX Connect or a control system cannot connect.',
  },
  {
    Key: 'TileChannels',
    Label: 'Channels on the tile',
    Type: 'channels',
    Groups: [
      {
        Prefix: 'in',
        Label: 'Inputs',
        Count: CHANNELS,
        ItemDefault: 'Channel {n}',
        NamesKey: 'InputLabels',
      },
      {
        Prefix: 'mix',
        Label: 'Mix buses',
        Count: CHANNELS,
        ItemDefault: 'Mix {n}',
        NamesKey: 'MixLabels',
      },
      {
        Prefix: 'out',
        Label: 'Outputs',
        Count: CHANNELS,
        ItemDefault: 'Output {n}',
        NamesKey: 'OutputLabels',
      },
    ],
    Default: ['out:1', 'out:2'],
    VisibleWhen: { Key: 'ShowTileLevels', Equals: true },
    Note: 'Tick the channels whose meters the tile shows, e.g. outputs 1 and 2 for a main left and right. Up to three fit one to a line; more go two to a line.',
  },
  {
    Key: 'SilenceBelowDb',
    Label: 'Treat as silence below (dBFS)',
    Type: 'number',
    Default: DEFAULT_SILENCE_DB,
    Min: -127,
    Max: 0,
    Note: 'A meter below this reads as −∞ and an empty bar, so the unit’s noise floor (around −95 dBFS) does not flicker. Applies to the monitor view and the tile.',
  },
  {
    Key: 'InputLabels',
    Label: 'Input names',
    Type: 'names',
    Count: CHANNELS,
    ItemDefault: 'Channel {n}',
    Default: [],
    Note: 'A name for each input, used throughout ShowTrak: the meters, the tile and the check’s messages. Leave a box blank for the default. The unit is not changed.',
  },
  {
    Key: 'MixLabels',
    Label: 'Mix bus names',
    Type: 'names',
    Count: CHANNELS,
    ItemDefault: 'Mix {n}',
    Default: [],
    Note: 'A name for each mix bus, used throughout ShowTrak: the meters, the tile and the check’s messages. Leave a box blank for the default. The unit is not changed.',
  },
  {
    Key: 'OutputLabels',
    Label: 'Output names',
    Type: 'names',
    Count: CHANNELS,
    ItemDefault: 'Output {n}',
    Default: [],
    Note: 'A name for each output, used throughout ShowTrak: the meters, the tile and the check’s messages. Leave a box blank for the default. The unit is not changed.',
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: DEFAULT_TIMEOUT_MS,
    Min: 500,
    Max: 30000,
    Advanced: true,
    Note: 'Budget for the whole session: connect, login and every read.',
  },
];

// --- Options -----------------------------------------------------------------

export type ChannelKind = 'input' | 'mix' | 'output';

export const KIND_PREFIX: Record<ChannelKind, string> = {
  input: 'ANLGIN',
  mix: 'MIX',
  output: 'ANLGOUT',
};

export const KIND_LABEL: Record<ChannelKind, string> = {
  input: 'Input',
  mix: 'Mix',
  output: 'Output',
};

// The start of a channel's ID ('in:3', 'mix:1', 'out:1').
export const ID_PREFIX: Record<ChannelKind, string> = { input: 'in', mix: 'mix', output: 'out' };

export interface MxConfig extends TcpConfig {
  Password: string;
}

export interface MonitoredChannel {
  Kind: ChannelKind;
  Channel: number;
}

export interface HealthOptions {
  CheckTestTone: boolean;
  CheckMutes: boolean;
  Channels: MonitoredChannel[];
  // List entries outside 1-8; reported, never sent.
  InvalidChannels: string[];
}

export function ParseConfig(Target: MonitoringTargetLike): MxConfig {
  const Cfg = (Target && Target.Settings) || {};
  return {
    ...ParseTcpConfig(Target, DEFAULT_PORT, DEFAULT_TIMEOUT_MS),
    Password: Cfg.Password == null ? '' : String(Cfg.Password),
  };
}

// Why no session can be opened with this config, or null when one can: the
// address and port, and a password that would end its line early.
export function ConfigProblem(Config: MxConfig): string | null {
  return (
    AddressPortError(Config) ||
    (/[\r\n]/.test(Config.Password) ? 'The password cannot contain line breaks' : null)
  );
}

// The names set in ShowTrak, number → name per channel kind. Pure; exported via
// _internal.
export function ParseLabelOverrides(
  Target: MonitoringTargetLike
): Record<ChannelKind, Map<number, string>> {
  const Cfg = (Target && Target.Settings) || {};
  // One entry per channel, by position (a 'names' setting); blank = default.
  const Parse = (List: unknown) => {
    const Out = new Map<number, string>();
    (Array.isArray(List) ? List : []).slice(0, CHANNELS).forEach((Raw, I) => {
      const Name = String(Raw == null ? '' : Raw).trim();
      if (Name) Out.set(I + 1, Name.slice(0, 64));
    });
    return Out;
  };
  return {
    input: Parse(Cfg.InputLabels),
    mix: Parse(Cfg.MixLabels),
    output: Parse(Cfg.OutputLabels),
  };
}

export function ParseHealthOptions(Target: MonitoringTargetLike): HealthOptions {
  const Cfg = (Target && Target.Settings) || {};
  const CheckMutes = Cfg.CheckMutes === true;
  const Channels: MonitoredChannel[] = [];
  const InvalidChannels: string[] = [];
  if (CheckMutes) {
    const Lists: Array<[ChannelKind, unknown]> = [
      ['input', Cfg.MonitoredInputs],
      ['mix', Cfg.MonitoredMixes],
      ['output', Cfg.MonitoredOutputs],
    ];
    for (const [Kind, List] of Lists) {
      const Seen = new Set<number>();
      for (const Raw of Array.isArray(List) ? List : []) {
        // A channel ID ('in:3', from the checkboxes) or a bare number (saved
        // before the checkboxes, when these were typed lists).
        const Text_ = String(Raw == null ? '' : Raw).trim();
        const Match = /^(?:([a-z]+):)?(\d+)$/.exec(Text_);
        const N = Match && (!Match[1] || Match[1] === ID_PREFIX[Kind]) ? Number(Match[2]) : NaN;
        if (!Number.isInteger(N) || N < 1 || N > CHANNELS) {
          InvalidChannels.push(`${KIND_LABEL[Kind]} ${String(Raw)}`);
          continue;
        }
        if (Seen.has(N)) continue;
        Seen.add(N);
        Channels.push({ Kind, Channel: N });
      }
    }
  }
  return {
    CheckTestTone: Cfg.CheckTestTone !== false,
    CheckMutes,
    Channels,
    InvalidChannels,
  };
}
