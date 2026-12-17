// The Symetrix DSP check's operator actions: load a preset or set a control,
// each sent on a short session of its own.
import { ReplyQueue, RunTcpSession } from './_tcp-session';
import type { MonitoringActionDef, MonitoringActionResult, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import { SessionEnded, type TcpConfig } from './_dsp-console-shared';
import {
  MAX_CONTROL_NUMBER,
  MAX_CONTROL_VALUE,
  MAX_PRESET,
  ParseConfig,
} from './_symetrix-dsp-settings';
import { MAX_BUFFERED_CHARS, ReplyLines, ReplyTo } from './_symetrix-dsp-protocol';

// --- Controllable actions ------------------------------------------------------------
//
// Each press opens its own short session (same port and budget as the check),
// sends ONE documented command and closes it as soon as the unit answers:
//   $q LP <preset>             (LP) Load Preset, preset 1-1000
//   $q CS <control> <value>    (CS) Control Set, control 1-10000, value 0-65535
// Both answer ACK when accepted and NAK when refused; the docs give an undefined
// preset and a control number not in the site file as the typical refusals.
// CS (not CSQ) is used because CS checks the control exists, so a mistyped
// number is reported rather than silently acknowledged. `$q` forces the quiet
// ACK/NAK reply whatever the port's saved mode.

export const Actions: MonitoringActionDef[] = [
  {
    ID: 'preset.load',
    Label: 'Load Preset',
    Icon: 'collection-play',
    Group: 'Presets',
    Destructive: true,
    Params: [
      {
        Key: 'Preset',
        Label: 'Preset number',
        Type: 'string',
        Default: '',
        Required: true,
        Note: 'The preset number as shown in Composer, from 1 to 1000.',
      },
    ],
    Note: 'Loads a preset on the unit. The unit refuses a preset that is not defined in its site file.',
  },
  {
    ID: 'control.set',
    Label: 'Set Control',
    Icon: 'sliders',
    Group: 'Controls',
    Destructive: true,
    Params: [
      {
        Key: 'Control',
        Label: 'Control number',
        Type: 'string',
        Default: '',
        Required: true,
        Note: 'The control number assigned in Composer, from 1 to 10000.',
      },
      {
        Key: 'Value',
        Label: 'Value',
        Type: 'string',
        Default: '',
        Required: true,
        Note: 'The control position, from 0 to 65535. A button is 0 for off and 65535 for on; on and off also work.',
      },
    ],
    Note: 'Moves a control to an absolute position. The unit refuses a control number that is not in its site file.',
  },
];

// Validate an action's parameters and build its one command. Pure; exported
// via _internal for unit tests.
export function BuildActionCommand(
  ActionID: string,
  Params: Record<string, unknown>
): { Ok: true; Command: string; Detail: string; Refused: string } | { Ok: false; Error: string } {
  const Text = (Value: unknown) => String(Value == null ? '' : Value).trim();
  if (ActionID === 'preset.load') {
    const Raw = Text(Params.Preset);
    const Preset = /^\d{1,4}$/.test(Raw) ? Number(Raw) : NaN;
    if (!(Preset >= 1 && Preset <= MAX_PRESET)) {
      return { Ok: false, Error: `Preset must be a number from 1 to ${MAX_PRESET}.` };
    }
    return {
      Ok: true,
      Command: `$q LP ${Preset}`,
      Detail: `Preset ${Preset} loaded`,
      Refused: `The unit refused to load preset ${Preset}. Check that it is defined in the site file.`,
    };
  }
  if (ActionID === 'control.set') {
    const RawControl = Text(Params.Control);
    const Control = /^\d{1,5}$/.test(RawControl) ? Number(RawControl) : NaN;
    if (!(Control >= 1 && Control <= MAX_CONTROL_NUMBER)) {
      return {
        Ok: false,
        Error: `Control number must be a number from 1 to ${MAX_CONTROL_NUMBER}.`,
      };
    }
    const RawValue = Text(Params.Value).toLowerCase();
    const Value =
      RawValue === 'on'
        ? MAX_CONTROL_VALUE
        : RawValue === 'off'
          ? 0
          : /^\d{1,5}$/.test(RawValue)
            ? Number(RawValue)
            : NaN;
    if (!(Value >= 0 && Value <= MAX_CONTROL_VALUE)) {
      return {
        Ok: false,
        Error: `Value must be a number from 0 to ${MAX_CONTROL_VALUE}, or on or off.`,
      };
    }
    return {
      Ok: true,
      Command: `$q CS ${Control} ${Value}`,
      Detail: `Control ${Control} set to ${Value}`,
      Refused: `The unit refused control ${Control}. Check that the number is in the site file.`,
    };
  }
  return { Ok: false, Error: `Unknown Symetrix action "${ActionID}"` };
}

// One command on its own session: the reply line, or why there is none. The
// session closes the moment it settles, so a press holds one of the unit's six
// TCP sessions only for the length of one exchange.
function SendUnitCommand(
  Config: TcpConfig,
  Command: string
): Promise<{ Ok: true; Reply: string } | { Ok: false; Error: string }> {
  type Outcome = { Ok: true; Reply: string } | { Ok: false; Error: string };
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Queue = new ReplyQueue(MAX_BUFFERED_CHARS);
  let Sent = false;
  const NoAnswer = (): Outcome => ({
    Ok: false,
    Error: Sent
      ? 'The unit did not answer in time. The command may or may not have been applied.'
      : `No reply from the Symetrix unit after ${BudgetMs}ms`,
  });
  return RunTcpSession<Outcome>({
    Address: Config.Address,
    Port: Config.Port,
    IdleMs: BudgetMs,
    DeadlineMs: BudgetMs,
    NoDelay: true,
    OnSettle: () => Queue.FailPending(new SessionEnded('session ended')),
    OnData: (Chunk, Session) => {
      if (!Queue.Feed(Chunk.toString('latin1').replace(/\0/g, ''))) {
        Session.Finish({ Ok: false, Error: 'The unit sent an oversized reply' });
      }
    },
    OnTimeout: NoAnswer,
    OnError: (Message) => ({ Ok: false, Error: Message }),
    OnClose: () =>
      Sent
        ? { Ok: false, Error: 'The unit closed the connection before answering' }
        : { Ok: false, Error: 'Connection closed before any reply' },
    OnConnect: (Session) => {
      Session.Socket.write(`${Command}\r`);
      Sent = true;
      Queue.Next(ReplyTo(Command)).then(
        (Consumed) => {
          const Lines = ReplyLines(Consumed, Command);
          Session.Finish({ Ok: true, Reply: Lines[Lines.length - 1] || '' });
        },
        () => {
          // SessionEnded: already settled by timeout, close or error.
        }
      );
    },
  });
}

export async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown>
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const Built = BuildActionCommand(ActionID, Params || {});
  if (!Built.Ok) return { Success: false, Error: Built.Error };

  const Outcome = await SendUnitCommand(Config, Built.Command);
  if (!Outcome.Ok) return { Success: false, Error: Outcome.Error };
  const Reply = Outcome.Reply.toUpperCase();
  if (Reply === 'ACK') return { Success: true, Detail: Built.Detail };
  if (Reply === 'NAK') return { Success: false, Error: Built.Refused };
  return {
    Success: false,
    Error: `Unexpected reply "${Outcome.Reply.slice(0, 60)}". Is this a Symetrix control port?`,
  };
}

// No GetActionOptions: offering the asserted control numbers would turn Set
// Control into a fixed dropdown of just those, and a show programmer needs any
// control number in the site file.
export function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  const Text = (Value: unknown) => String(Value == null ? '' : Value).trim();
  if (ActionID === 'preset.load') {
    const Preset = Text(Params.Preset);
    return Preset ? `Load Preset ${Preset}` : null;
  }
  if (ActionID === 'control.set') {
    const Control = Text(Params.Control);
    const Value = Text(Params.Value);
    if (!Control) return null;
    return Value ? `Set Control ${Control} to ${Value}` : `Set Control ${Control}`;
  }
  return null;
}
