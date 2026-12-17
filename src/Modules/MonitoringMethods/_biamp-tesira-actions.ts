// The Biamp Tesira check's operator actions: recall a preset, or mute or unmute
// one channel of a block, each sent on a TTP session of its own.
import type {
  MonitoringActionDef,
  MonitoringActionResult,
  MonitoringSettingField,
  MonitoringTargetLike,
} from './types';
import { AddressPortError } from './_target-checks';
import { CheckCredentials, HasControlChar, ParseConfig } from './_biamp-tesira-settings';
import type { TtpReply } from './_biamp-tesira-protocol';
import { OpenTtpSession } from './_biamp-tesira-session';

// --- Controllable actions --------------------------------------------------------------
//
// Each press opens its own short session (same port, credentials and budget as
// the check), sends ONE documented command and closes:
//   DEVICE recallPreset <id>             Device Services table, "Recall a Preset"
//   DEVICE recallPresetByName <name>     Device Services table, "Recall a preset by preset name"
//   <InstanceTag> set mute <index> true|false   TTP Overview's own example
//                                               ("Level3 set mute 3 true")
// Tesira answers a set or a service with "+OK" and a refusal with "-ERR ...".
//
// A preset name with spaces is sent in double quotes, as the TTP Overview says a
// value with spaces may be. An instance tag with spaces is quoted the same way,
// which is the check's own rule for attribute assertions; Biamp does not spell
// that out for the instance tag (inferred). Anything that could put a second
// command on the line (a line break, any control character, a double quote, or
// whitespace other than a plain space) is refused before connecting.

const TAG_PARAM: MonitoringSettingField = {
  Key: 'InstanceTag',
  Label: 'Instance tag',
  Type: 'string',
  Default: '',
  Required: true,
  Note: 'The mute or level block’s instance tag exactly as in the Tesira file, e.g. Level1. Instance tags are case sensitive.',
};

const CHANNEL_PARAM: MonitoringSettingField = {
  Key: 'Channel',
  Label: 'Channel',
  Type: 'string',
  Default: '1',
  Required: true,
  Note: 'The channel in the block, starting at 1. A ganged block uses 0.',
};

export const Actions: MonitoringActionDef[] = [
  {
    ID: 'preset.recall',
    Label: 'Recall Preset',
    Icon: 'collection-play',
    Group: 'Presets',
    Destructive: true,
    Params: [
      {
        Key: 'Preset',
        Label: 'Preset',
        Type: 'string',
        Default: '',
        Required: true,
        Note: 'The preset ID, such as 1001, or the preset name exactly as in the Tesira file. An entry made only of digits is sent as an ID.',
      },
    ],
    Note: 'Recalls a preset saved in the running Tesira file. What changes depends on what the preset holds.',
  },
  {
    ID: 'mute.on',
    Label: 'Mute',
    Icon: 'volume-mute',
    Group: 'Mute',
    Destructive: true,
    Params: [TAG_PARAM, CHANNEL_PARAM],
    Note: 'Mutes one channel of a level or mute block.',
  },
  {
    ID: 'mute.off',
    Label: 'Unmute',
    Icon: 'volume-up',
    Group: 'Mute',
    Params: [TAG_PARAM, CHANNEL_PARAM],
    Note: 'Unmutes one channel of a level or mute block.',
  },
];

// Text that is safe to place on a TTP command line: no control characters, no
// double quote, and no whitespace other than a plain space.
function UnsafeWord(Text: string): boolean {
  return HasControlChar(Text) || Text.includes('"') || /[^\S ]/.test(Text);
}

function QuoteWord(Word: string): string {
  return /\s/.test(Word) ? `"${Word}"` : Word;
}

interface BuiltCommand {
  Command: string;
  // Confirmation on +OK.
  Detail: string;
  // The operator's request in words, to prefix a refusal.
  What: string;
  InstanceTag: string | null;
}

// Validate an action's parameters and build its one command line. Pure:
// exported via _internal for unit tests.
export function BuildActionCommand(
  ActionID: string,
  Params: Record<string, unknown>
): { Ok: true; Built: BuiltCommand } | { Ok: false; Error: string } {
  const Text = (Value: unknown) => String(Value == null ? '' : Value).trim();
  if (ActionID === 'preset.recall') {
    const Preset = Text(Params.Preset);
    if (!Preset) return { Ok: false, Error: 'Enter a preset ID or a preset name.' };
    if (UnsafeWord(Preset)) {
      return {
        Ok: false,
        Error: 'A preset name cannot contain double quotes, line breaks or tabs.',
      };
    }
    if (/^\d+$/.test(Preset)) {
      const Id = Number(Preset);
      if (!Number.isSafeInteger(Id) || Id > 2_147_483_647) {
        return { Ok: false, Error: `Preset ID ${Preset} is out of range.` };
      }
      return {
        Ok: true,
        Built: {
          Command: `DEVICE recallPreset ${Id}`,
          Detail: `Preset ${Id} recalled`,
          What: `recall preset ${Id}`,
          InstanceTag: null,
        },
      };
    }
    return {
      Ok: true,
      Built: {
        Command: `DEVICE recallPresetByName ${QuoteWord(Preset)}`,
        Detail: `Preset "${Preset}" recalled`,
        What: `recall preset "${Preset}"`,
        InstanceTag: null,
      },
    };
  }
  if (ActionID === 'mute.on' || ActionID === 'mute.off') {
    const Tag = Text(Params.InstanceTag);
    if (!Tag) return { Ok: false, Error: 'Enter the block’s instance tag.' };
    if (UnsafeWord(Tag)) {
      return {
        Ok: false,
        Error: 'An instance tag cannot contain double quotes, line breaks or tabs.',
      };
    }
    const Channel = Text(Params.Channel);
    if (!/^\d{1,4}$/.test(Channel)) {
      return {
        Ok: false,
        Error: 'Channel must be a whole number: 1 or more, or 0 for a ganged block.',
      };
    }
    const Index = Number(Channel);
    const On = ActionID === 'mute.on';
    return {
      Ok: true,
      Built: {
        Command: `${QuoteWord(Tag)} set mute ${Index} ${On ? 'true' : 'false'}`,
        Detail: `${Tag} channel ${Index} ${On ? 'muted' : 'unmuted'}`,
        What: `${On ? 'mute' : 'unmute'} ${Tag} channel ${Index}`,
        InstanceTag: Tag,
      },
    };
  }
  return { Ok: false, Error: `Unknown Tesira action "${ActionID}"` };
}

export async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown>
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const CredentialError = CheckCredentials(Config);
  if (CredentialError) return { Success: false, Error: CredentialError };

  const Built = BuildActionCommand(ActionID, Params || {});
  if (!Built.Ok) return { Success: false, Error: Built.Error };
  const { Command, Detail, What, InstanceTag } = Built.Built;

  let Reply: TtpReply | null = null;
  const Probe = await OpenTtpSession(Config, async (Call, _Snapshot, SetStage) => {
    SetStage('answering the command');
    Reply = await Call(Command);
  });
  if (!Probe.Reachable) return { Success: false, Error: Probe.Error };
  const { Snapshot } = Probe;
  if (Snapshot.LoginState === 'rejected') {
    return { Success: false, Error: 'Login rejected (check the username and password)' };
  }
  if (!Snapshot.IsTesira) {
    return {
      Success: false,
      Error: Snapshot.Incomplete || 'The device answered, but not as a Tesira Text Protocol server',
    };
  }
  const Answer = Reply as TtpReply | null;
  if (!Answer) {
    // Sent, but the budget ran out before the reply: it may have landed.
    return {
      Success: false,
      Error: `The Tesira did not answer in time. The command to ${What} may or may not have been applied.`,
    };
  }
  if (Answer.Ok) return { Success: true, Detail };
  if (InstanceTag && /address not found/i.test(Answer.Error)) {
    return {
      Success: false,
      Error: `The Tesira has no block with instance tag "${InstanceTag}". Instance tags are case sensitive.`,
    };
  }
  return { Success: false, Error: `The Tesira refused to ${What}: ${Answer.Error}` };
}

// Bind the parameters into a favourite's label so a starred Mute says which
// block and channel it mutes.
export function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  const Text = (Value: unknown) => String(Value == null ? '' : Value).trim();
  if (ActionID === 'preset.recall') {
    const Preset = Text(Params.Preset);
    return Preset ? `Recall Preset - ${Preset}` : null;
  }
  if (ActionID === 'mute.on' || ActionID === 'mute.off') {
    const Tag = Text(Params.InstanceTag);
    if (!Tag) return null;
    const Channel = Text(Params.Channel) || '1';
    return `${ActionID === 'mute.on' ? 'Mute' : 'Unmute'} - ${Tag} channel ${Channel}`;
  }
  return null;
}
