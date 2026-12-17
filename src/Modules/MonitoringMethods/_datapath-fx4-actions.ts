// The Datapath Fx4 check's actions (see datapath-fx4.ts for the documented
// POSTs): preferred input, test pattern, live input and output on / off, each
// validated strictly before anything is sent.
import { TimeoutOf } from './_videoproc-http-shared';
import type {
  MonitoringActionDef,
  MonitoringActionResult,
  MonitoringSettingField,
  MonitoringTargetLike,
} from './types';
import {
  BaseOf,
  Call,
  DEFAULT_TIMEOUT_MS,
  INPUT_COUNT,
  LIVE_SOURCE,
  OUTPUT_COUNT,
  PATTERNS,
  SourceLabel,
} from './_datapath-fx4-api';

// Actions answer quickly; a short budget keeps a press from hanging the panel.
const ACTION_TIMEOUT_MS = 5000;

// --- Actions ----------------------------------------------------------------
//
// Parameters are free text with suggested choices, never a select or a number
// with a default: the shared normaliser turns an unknown select value into its
// default and clamps a number, which would let a mistyped OSC value become a
// real command. RunAction validates every value strictly instead.

const OUTPUT_PARAM: MonitoringSettingField = {
  Key: 'Output',
  Label: 'Output',
  Type: 'string',
  Required: true,
  Options: [
    { value: 'all', label: 'All outputs' },
    ...Array.from({ length: OUTPUT_COUNT }, (_v, I) => ({
      value: String(I + 1),
      label: `Output ${I + 1}`,
    })),
  ],
  Note: '1 to 4, or All for every output.',
};

export const Actions: MonitoringActionDef[] = [
  {
    ID: 'input.preferred',
    Label: 'Set Preferred Input',
    Icon: 'box-arrow-in-right',
    Group: 'Input',
    Destructive: true,
    Params: [
      {
        Key: 'Input',
        Label: 'Input',
        Type: 'string',
        Required: true,
        Options: [
          ...Array.from({ length: INPUT_COUNT }, (_v, I) => ({
            value: String(I + 1),
            label: `Input ${I + 1}`,
          })),
          { value: 'auto', label: 'No preference (automatic)' },
        ],
        Note: '1, 2 or 3, or Auto for no preferred input.',
      },
    ],
    Note: 'Switches the wall to another input while it has a signal. Not saved, so a restart brings back the saved preferred input.',
  },
  {
    ID: 'output.pattern',
    Label: 'Show Test Pattern',
    Icon: 'grid-3x3',
    Group: 'Output',
    Destructive: true,
    Params: [
      OUTPUT_PARAM,
      {
        Key: 'Pattern',
        Label: 'Pattern',
        Type: 'string',
        Required: true,
        Options: PATTERNS,
        Note: 'Colourbars, Greyscale, MovingColourbars or MovingGreyscale.',
      },
    ],
    Note: 'Replaces the picture on an output with a test pattern until Show Live Input is pressed.',
  },
  {
    ID: 'output.live',
    Label: 'Show Live Input',
    Icon: 'play-circle',
    Group: 'Output',
    Params: [OUTPUT_PARAM],
    Note: 'Returns an output from a test pattern to the live input.',
  },
  {
    ID: 'output.disable',
    Label: 'Switch Output Off',
    Icon: 'display',
    Group: 'Output',
    Destructive: true,
    Params: [OUTPUT_PARAM],
    Note: 'Stops sending a signal on an output, so its screen goes blank.',
  },
  {
    ID: 'output.enable',
    Label: 'Switch Output On',
    Icon: 'display',
    Group: 'Output',
    Params: [OUTPUT_PARAM],
    Note: 'Starts sending a signal on an output again.',
  },
];

// 1-based input number, 'auto' (no preference), or null for anything else.
export function ParseInputParam(Value: unknown): number | 'auto' | null {
  const Text = String(Value == null ? '' : Value)
    .trim()
    .toLowerCase();
  if (Text === 'auto' || Text === 'none') return 'auto';
  return /^[1-3]$/.test(Text) ? Number(Text) : null;
}

// 1-based output numbers, or null when the value names none.
export function ParseOutputParam(Value: unknown): number[] | null {
  const Text = String(Value == null ? '' : Value)
    .trim()
    .toLowerCase();
  if (Text === 'all') return Array.from({ length: OUTPUT_COUNT }, (_v, I) => I + 1);
  return /^[1-4]$/.test(Text) ? [Number(Text)] : null;
}

// The documented pattern name, matched without regard to case or spaces.
export function ParsePatternParam(Value: unknown): string | null {
  const Text = String(Value == null ? '' : Value)
    .replace(/[\s_-]+/g, '')
    .toLowerCase();
  const Match = PATTERNS.find((P) => P.value.toLowerCase() === Text);
  return Match ? Match.value : null;
}

function OutputsLabel(Outputs: number[]): string {
  if (Outputs.length === OUTPUT_COUNT) return 'All outputs';
  return Outputs.length === 1 ? `Output ${Outputs[0]}` : `Outputs ${Outputs.join(', ')}`;
}

function RefusalText(Error: string): string {
  return /password/i.test(Error)
    ? `The controller refused: ${Error}. Check the Device password setting.`
    : `The controller refused: ${Error}`;
}

export async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown> = {}
): Promise<MonitoringActionResult> {
  const Cfg = (Target && Target.Settings) || {};
  const Base = BaseOf(Target);
  if (!Base) return { Success: false, Error: 'No address configured' };
  const Password = String(Cfg.Password == null ? '' : Cfg.Password);
  const WithPassword = (Body: Record<string, unknown>) => (Password ? { ...Body, Password } : Body);
  const DeadlineAt = Date.now() + Math.min(TimeoutOf(Cfg, DEFAULT_TIMEOUT_MS), ACTION_TIMEOUT_MS);

  if (ActionID === 'input.preferred') {
    const Input = ParseInputParam(Params.Input);
    if (Input == null) return { Success: false, Error: 'Choose an input: 1, 2, 3 or Auto' };
    const Res = await Call(
      Base,
      '/PreferredInput.cgx',
      DeadlineAt,
      WithPassword({ Input: Input === 'auto' ? null : Input - 1 })
    );
    if (!Res.Ok)
      return { Success: false, Error: Res.Transport ? Res.Error : RefusalText(Res.Error) };
    return {
      Success: true,
      Detail:
        Input === 'auto' ? 'Preferred input cleared' : `Preferred input set to input ${Input}`,
    };
  }

  let Body: (Output: number) => Record<string, unknown>;
  let Path: string;
  let Verb: string;
  const Outputs = ParseOutputParam(Params.Output);
  if (ActionID === 'output.pattern') {
    const Pattern = ParsePatternParam(Params.Pattern);
    if (!Outputs) return { Success: false, Error: 'Choose an output: 1 to 4, or All' };
    if (!Pattern) {
      return {
        Success: false,
        Error: 'Choose a pattern: Colourbars, Greyscale, MovingColourbars or MovingGreyscale',
      };
    }
    Path = '/OutputImageSource.cgx';
    Body = (Output) => ({ Output, Source: Pattern });
    Verb = `showing ${SourceLabel(Pattern).toLowerCase()}`;
  } else if (ActionID === 'output.live') {
    Path = '/OutputImageSource.cgx';
    Body = (Output) => ({ Output, Source: LIVE_SOURCE });
    Verb = 'back on the live input';
  } else if (ActionID === 'output.disable' || ActionID === 'output.enable') {
    const Enable = ActionID === 'output.enable';
    Path = '/OutputEnable.cgx';
    Body = (Output) => ({ Output, Enable });
    Verb = Enable ? 'switched on' : 'switched off';
  } else {
    return { Success: false, Error: `Unknown Datapath Fx4 action "${ActionID}"` };
  }
  if (!Outputs) return { Success: false, Error: 'Choose an output: 1 to 4, or All' };

  // One POST per output, in order; stop at the first failure and say which
  // outputs did change.
  const Done: number[] = [];
  for (const Output of Outputs) {
    const Res = await Call(Base, Path, DeadlineAt, WithPassword(Body(Output - 1)));
    if (!Res.Ok) {
      const Why = Res.Transport ? Res.Error : RefusalText(Res.Error);
      return {
        Success: false,
        Error: Done.length
          ? `${OutputsLabel(Done)} ${Verb}, but output ${Output} failed: ${Why}`
          : Why,
      };
    }
    Done.push(Output);
  }
  return { Success: true, Detail: `${OutputsLabel(Done)} ${Verb}` };
}

// No GetActionOptions: every Fx4 model has three inputs and four outputs, so
// the parameters' own Options already list the real choices.

export function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  if (ActionID === 'input.preferred') {
    const Input = ParseInputParam(Params && Params.Input);
    if (Input == null) return null;
    return Input === 'auto' ? 'Clear Preferred Input' : `Preferred Input ${Input}`;
  }
  const Outputs = ParseOutputParam(Params && Params.Output);
  if (!Outputs) return null;
  const Which = OutputsLabel(Outputs);
  if (ActionID === 'output.pattern') {
    const Pattern = ParsePatternParam(Params && Params.Pattern);
    return Pattern ? `${SourceLabel(Pattern)} on ${Which}` : null;
  }
  if (ActionID === 'output.live') return `Live Input on ${Which}`;
  if (ActionID === 'output.disable') return `Switch Off ${Which}`;
  if (ActionID === 'output.enable') return `Switch On ${Which}`;
  return null;
}
