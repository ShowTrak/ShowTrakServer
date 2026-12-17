// The ProPresenter check's actions (see propresenter.ts for the endpoints they
// call): the action list, parameter parsing, RunAction, and the clear group and
// look choices offered from the last reading.
import { TimeoutOf, type JsonResponse } from './_videoproc-http-shared';
import type {
  MonitoringActionDef,
  MonitoringActionOptions,
  MonitoringActionResult,
  MonitoringResult,
  MonitoringTargetLike,
} from './types';
import { BaseOf, DEFAULT_TIMEOUT_MS, Send } from './_propresenter-api';

const ACTION_TIMEOUT_MS = 5000;
// The layers GET /v1/clear/layer/{layer} accepts, in the spec's order.
const CLEAR_LAYERS: Array<{ value: string; label: string }> = [
  { value: 'audio', label: 'Audio' },
  { value: 'props', label: 'Props' },
  { value: 'messages', label: 'Messages' },
  { value: 'announcements', label: 'Announcements' },
  { value: 'slide', label: 'Slide' },
  { value: 'media', label: 'Media' },
  { value: 'video_input', label: 'Video input' },
];

// --- Actions ----------------------------------------------------------------
//
// Parameters are free text with suggested choices and no default: the shared
// normaliser turns an unknown select value into its default, which would let a
// mistyped OSC value clear the wrong thing. RunAction validates instead.

export const Actions: MonitoringActionDef[] = [
  {
    ID: 'cue.next',
    Label: 'Next Cue',
    Icon: 'skip-forward',
    Group: 'Presentation',
    Note: 'Triggers the next cue or item in the active playlist or library.',
  },
  {
    ID: 'cue.previous',
    Label: 'Previous Cue',
    Icon: 'skip-backward',
    Group: 'Presentation',
    Note: 'Triggers the previous cue or item in the active playlist or library.',
  },
  {
    ID: 'clear.group',
    Label: 'Trigger Clear Group',
    Icon: 'eraser',
    Group: 'Clear',
    Destructive: true,
    Params: [
      {
        Key: 'Group',
        Label: 'Clear group',
        Type: 'string',
        Required: true,
        Note: "The clear group's name, as set in ProPresenter.",
      },
    ],
    Note: 'Clears the layers the clear group is set up to clear.',
  },
  {
    ID: 'clear.layer',
    Label: 'Clear Layer',
    Icon: 'eraser',
    Group: 'Clear',
    Destructive: true,
    Params: [
      {
        Key: 'Layer',
        Label: 'Layer',
        Type: 'string',
        Required: true,
        Options: CLEAR_LAYERS,
        Note: 'audio, props, messages, announcements, slide, media or video_input.',
      },
    ],
    Note: 'Clears one layer from the screens.',
  },
  {
    ID: 'clear.all',
    Label: 'Clear All',
    Icon: 'x-octagon',
    Group: 'Clear',
    Destructive: true,
    Note: 'Clears every layer: slide, media, video input, announcements, props, messages and audio.',
  },
  {
    ID: 'look.set',
    Label: 'Set Look',
    Icon: 'layers',
    Group: 'Screens',
    Destructive: true,
    Params: [
      {
        Key: 'Look',
        Label: 'Look',
        Type: 'string',
        Required: true,
        Note: "The audience look's name, as set in ProPresenter.",
      },
    ],
    Note: 'Makes a saved audience look the live look, which changes what each audience screen shows.',
  },
  {
    ID: 'audience.enable',
    Label: 'Audience Screens On',
    Icon: 'display',
    Group: 'Screens',
    Note: 'Switches the audience screens on.',
  },
  {
    ID: 'audience.disable',
    Label: 'Audience Screens Off',
    Icon: 'display',
    Group: 'Screens',
    Destructive: true,
    Note: 'Switches the audience screens off, so the audience sees nothing from ProPresenter.',
  },
  {
    ID: 'stage.enable',
    Label: 'Stage Screens On',
    Icon: 'easel',
    Group: 'Screens',
    Note: 'Switches the stage screens on.',
  },
  {
    ID: 'stage.disable',
    Label: 'Stage Screens Off',
    Icon: 'easel',
    Group: 'Screens',
    Destructive: true,
    Note: 'Switches the stage screens off.',
  },
];

function ParseText(Value: unknown): string | null {
  const Text = String(Value == null ? '' : Value).trim();
  return Text ? Text : null;
}

function ParseLayerParam(Value: unknown): string | null {
  const Text = String(Value == null ? '' : Value)
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  const Match = CLEAR_LAYERS.find((L) => L.value === Text);
  return Match ? Match.value : null;
}

function LayerLabel(Layer: string): string {
  const Match = CLEAR_LAYERS.find((L) => L.value === Layer);
  return Match ? Match.label : Layer;
}

// 204 is success. 404 means a wrong name (or Network switched off since the
// last check); anything else is reported as the status.
function Outcome(Res: JsonResponse, Detail: string, NotFound: string): MonitoringActionResult {
  if (!Res.Ok) return { Success: false, Error: Res.Error };
  if (Res.Status >= 200 && Res.Status < 300) return { Success: true, Detail };
  if (Res.Status === 404) return { Success: false, Error: NotFound };
  return { Success: false, Error: `ProPresenter refused the request (HTTP ${Res.Status})` };
}

const NOT_FOUND = 'ProPresenter answered 404. Check that Enable Network is still on.';

export async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown> = {}
): Promise<MonitoringActionResult> {
  const Cfg = (Target && Target.Settings) || {};
  const Base = BaseOf(Target);
  if (!Base) return { Success: false, Error: 'No address configured' };
  const DeadlineAt = Date.now() + Math.min(TimeoutOf(Cfg, DEFAULT_TIMEOUT_MS), ACTION_TIMEOUT_MS);
  const Get = (Path: string) => Send(Base, 'GET', Path, DeadlineAt);

  switch (ActionID) {
    case 'cue.next':
      return Outcome(await Get('/v1/trigger/next'), 'Next cue triggered', NOT_FOUND);
    case 'cue.previous':
      return Outcome(await Get('/v1/trigger/previous'), 'Previous cue triggered', NOT_FOUND);
    case 'clear.group': {
      const Group = ParseText(Params.Group);
      if (!Group) return { Success: false, Error: 'Enter the name of a clear group' };
      return Outcome(
        await Get(`/v1/clear/group/${encodeURIComponent(Group)}/trigger`),
        `Clear group ${Group} triggered`,
        `ProPresenter has no clear group called "${Group}"`
      );
    }
    case 'clear.layer': {
      const Layer = ParseLayerParam(Params.Layer);
      if (!Layer) {
        return {
          Success: false,
          Error:
            'Choose a layer: audio, props, messages, announcements, slide, media or video_input',
        };
      }
      return Outcome(
        await Get(`/v1/clear/layer/${Layer}`),
        `${LayerLabel(Layer)} layer cleared`,
        NOT_FOUND
      );
    }
    case 'clear.all': {
      // One request per layer, in order; say which layers were cleared if one fails.
      const Done: string[] = [];
      for (const { value } of CLEAR_LAYERS) {
        const Res = Outcome(await Get(`/v1/clear/layer/${value}`), '', NOT_FOUND);
        if (!Res.Success) {
          return {
            Success: false,
            Error: Done.length
              ? `Cleared ${Done.join(', ')}, but failed to clear ${LayerLabel(value).toLowerCase()}: ${Res.Error}`
              : (Res.Error as string),
          };
        }
        Done.push(LayerLabel(value).toLowerCase());
      }
      return { Success: true, Detail: 'All layers cleared' };
    }
    case 'look.set': {
      const Look = ParseText(Params.Look);
      if (!Look) return { Success: false, Error: 'Enter the name of a look' };
      return Outcome(
        await Get(`/v1/look/${encodeURIComponent(Look)}/trigger`),
        `Look set to ${Look}`,
        `ProPresenter has no look called "${Look}"`
      );
    }
    case 'audience.enable':
    case 'audience.disable':
    case 'stage.enable':
    case 'stage.disable': {
      const Audience = ActionID.startsWith('audience.');
      const On = ActionID.endsWith('.enable');
      const Res = await Send(
        Base,
        'PUT',
        Audience ? '/v1/status/audience_screens' : '/v1/status/stage_screens',
        DeadlineAt,
        On
      );
      return Outcome(
        Res,
        `${Audience ? 'Audience' : 'Stage'} screens switched ${On ? 'on' : 'off'}`,
        NOT_FOUND
      );
    }
    default:
      return { Success: false, Error: `Unknown ProPresenter action "${ActionID}"` };
  }
}

// The clear groups and looks this ProPresenter reported, as parameter choices.
export function GetActionOptions(Result: MonitoringResult): MonitoringActionOptions {
  const Out: MonitoringActionOptions = {};
  const Groups = Result && Array.isArray(Result.ClearGroups) ? Result.ClearGroups : [];
  const Looks = Result && Array.isArray(Result.Looks) ? Result.Looks : [];
  const AsOptions = (List: unknown[]) =>
    List.filter((N): N is string => typeof N === 'string' && !!N).map((N) => ({
      value: N,
      label: N,
    }));
  if (Groups.length) Out.Group = AsOptions(Groups);
  if (Looks.length) Out.Look = AsOptions(Looks);
  return Out;
}

export function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  if (ActionID === 'clear.group') {
    const Group = ParseText(Params && Params.Group);
    return Group ? `Clear Group - ${Group}` : null;
  }
  if (ActionID === 'clear.layer') {
    const Layer = ParseLayerParam(Params && Params.Layer);
    return Layer ? `Clear ${LayerLabel(Layer)}` : null;
  }
  if (ActionID === 'look.set') {
    const Look = ParseText(Params && Params.Look);
    return Look ? `Set Look - ${Look}` : null;
  }
  return null;
}
