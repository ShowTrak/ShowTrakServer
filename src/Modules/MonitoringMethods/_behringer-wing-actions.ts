// Behringer WING operator actions: strip mute and scene recall, each sent only
// after a WING has answered, and read back where the console allows it.
import type {
  MonitoringActionDef,
  MonitoringActionOptions,
  MonitoringActionResult,
  MonitoringResult,
  MonitoringSettingField,
  MonitoringTargetLike,
} from './types';
import {
  ParseConfig,
  ParseIntValue,
  ParseStrip,
  ParseSwitch,
  ParseText,
  ParseWingInfo,
  STRIP_KINDS,
  StripKey,
  StripLabel,
  StripPath,
  ValidateConfig,
  type StripRef,
  type WingConfig,
  type WingInfo,
} from './_behringer-wing-protocol';
import {
  OpenWingSession,
  STATUS_PATHS,
  type WingSession,
  type WingStripState,
} from './_behringer-wing-session';
import { ParseWhole } from './_whole-number-params';

// Companion's "Recall Scene by Number" range.
const MAX_SCENE_INDEX = 16384;

// --- Actions ---------------------------------------------------------------------
//
// Every message here changes the console, so none of it is reachable from Run().
// Params are re-validated strictly: the schema has no Default, Min or Max on
// purpose, because the shared normaliser would otherwise turn a missing or
// out-of-range value into a real target instead of refusing it.

const STRIP_PARAM: MonitoringSettingField = {
  Key: 'Strip',
  Label: 'Strip',
  Type: 'string',
  Required: true,
  Note: 'For example Main 1, Ch 12, Bus 3, Aux 2, Mtx 1, DCA 4 or Mgrp 1.',
};

const SHOW_NOTE = 'A show must be open on the console.';
// The active scene, and the one the next GO recalls.
const SCENE_INDEX_PATH = '/$ctl/lib/$actidx';
const SELECT_INDEX_PATH = '/$ctl/lib/$actionidx';
// How long a scene may take to show as the active one.
const SCENE_CONFIRM_MS = 2000;

export const Actions: MonitoringActionDef[] = [
  {
    ID: 'strip.mute',
    Label: 'Mute Strip',
    Icon: 'volume-mute',
    Group: 'Mute',
    Destructive: true,
    Params: [STRIP_PARAM],
    Note: 'Mutes one strip, or engages a mute group. The console is read back to confirm.',
  },
  {
    ID: 'strip.unmute',
    Label: 'Unmute Strip',
    Icon: 'volume-up',
    Group: 'Mute',
    Destructive: true,
    Params: [STRIP_PARAM],
    Note: 'Unmutes one strip, or releases a mute group. Other mute groups and DCA mutes still apply.',
  },
  {
    ID: 'scene.recall',
    Label: 'Recall Scene',
    Icon: 'collection-play',
    Group: 'Scenes',
    Destructive: true,
    Params: [
      {
        Key: 'Scene',
        Label: 'Scene',
        Type: 'number',
        Required: true,
        Note: 'The scene’s position in the open show’s list, starting at 1.',
      },
    ],
    Note: `Selects the scene, presses Go and reads the active scene back. ${SHOW_NOTE}`,
  },
  {
    ID: 'scene.next',
    Label: 'Next Scene',
    Icon: 'skip-forward',
    Group: 'Scenes',
    Destructive: true,
    Note: `Selects the next scene and presses Go. ${SHOW_NOTE}`,
  },
  {
    ID: 'scene.previous',
    Label: 'Previous Scene',
    Icon: 'skip-backward',
    Group: 'Scenes',
    Destructive: true,
    Note: `Selects the previous scene and presses Go. ${SHOW_NOTE}`,
  },
];

// Open a session and prove a WING is answering before anything is written.
async function WithWing<T>(
  Config: WingConfig,
  Body: (Session: WingSession, Info: WingInfo, Deadline: number) => Promise<T>
): Promise<T | { Error: string }> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Opened = await OpenWingSession(Config);
  if (!('Session' in Opened)) return { Error: `${Opened.Error}. Nothing was sent.` };
  const Session = Opened.Session;
  try {
    const Deadline = Date.now() + BudgetMs;
    const Reply = (await Session.Read(['/?'], Deadline)).get('/?');
    const Info = Reply ? ParseWingInfo(Reply.Msg) : null;
    if (!Info) {
      const Failure = Session.Failure();
      return {
        Error: Failure
          ? `${Failure.Error}. Nothing was sent.`
          : `No WING answered at ${Config.Address}:${Config.Port} within ${BudgetMs}ms, so nothing was sent.`,
      };
    }
    return await Body(Session, Info, Deadline);
  } finally {
    Session.Close();
  }
}

async function SetStripMute(
  Config: WingConfig,
  Ref: StripRef,
  Mute: boolean
): Promise<MonitoringActionResult> {
  const MutePath = StripPath(Ref, 'mute');
  const NamePath = StripPath(Ref, STRIP_KINDS[Ref.Kind].NameLeaf);
  const Outcome = await WithWing(Config, async (Session, _Info, Deadline) => {
    // WING does not echo a write, and either datagram can be lost, so write and
    // read back until the console agrees or the budget runs out. The write is
    // an absolute value, so repeating it is harmless.
    let Muted: boolean | null = null;
    let Name: string | null = null;
    for (let Attempt = 0; Attempt < 3 && Date.now() < Deadline; Attempt++) {
      Session.Write(MutePath, [{ Int: Mute ? 1 : 0 }]);
      const AttemptDeadline = Math.min(
        Deadline,
        Date.now() + Math.max(250, (Deadline - Date.now()) / 2)
      );
      const Replies = await Session.Read(
        Name == null ? [MutePath, NamePath] : [MutePath],
        AttemptDeadline
      );
      if (Name == null) Name = ParseText(Replies.get(NamePath)?.Msg) || null;
      Muted = ParseSwitch(Replies.get(MutePath)?.Msg);
      if (Muted === Mute || Session.Failure()) break;
    }
    return { Muted, Name, Failure: Session.Failure() };
  });
  if ('Error' in Outcome) return { Success: false, Error: Outcome.Error };
  const Which = StripLabel({ Strip: StripKey(Ref), Name: Outcome.Name });
  const Verb = Ref.Kind === 'mgrp' ? (Mute ? 'engaged' : 'released') : Mute ? 'muted' : 'unmuted';
  if (Outcome.Failure) {
    return {
      Success: false,
      Error: `${Outcome.Failure.Error}. The command may not have reached the console.`,
    };
  }
  if (Outcome.Muted == null) {
    return {
      Success: true,
      Detail: `${Mute ? 'Mute' : 'Unmute'} sent to ${Which}, not confirmed by the console`,
    };
  }
  if (Outcome.Muted !== Mute) {
    return {
      Success: false,
      Error: `The console still reports ${Which} as ${Outcome.Muted ? 'muted' : 'unmuted'}`,
    };
  }
  return { Success: true, Detail: `${Which} ${Verb}` };
}

// One scene number from the console's library, or null when it did not say.
async function ReadIndex(Session: WingSession, Path: string, Deadline: number) {
  return ParseIntValue((await Session.Read([Path], Deadline)).get(Path)?.Msg) || null;
}

// Put the scene number in place and see it arrive. GO recalls whatever number is
// there, so with a lost write it would recall another scene. Returns the other
// number the console holds, or null when GO may be pressed.
async function SelectScene(Session: WingSession, Scene: number, Deadline: number) {
  let Selected: number | null = null;
  for (let Attempt = 0; Attempt < 3 && Date.now() < Deadline; Attempt++) {
    Session.Write(SELECT_INDEX_PATH, [{ Int: Scene }]);
    const Until = Math.min(Deadline, Date.now() + Math.max(250, (Deadline - Date.now()) / 2));
    Selected = await ReadIndex(Session, SELECT_INDEX_PATH, Until);
    if (Selected === Scene || Session.Failure()) return null;
  }
  return Selected;
}

async function SceneAction(
  Config: WingConfig,
  Action: 'GO' | 'GONEXT' | 'GOPREV',
  Scene: number | null
): Promise<MonitoringActionResult> {
  const Outcome = await WithWing(Config, async (Session, _Info, Deadline) => {
    // Without an open show the console ignores show control, so check first
    // and say so rather than report a recall that never happened.
    const Replies = await Session.Read([STATUS_PATHS.Show, SCENE_INDEX_PATH], Deadline);
    const Show = ParseText(Replies.get(STATUS_PATHS.Show)?.Msg);
    if (Show == null) {
      return { Error: 'Failed to read the open show from the console, so nothing was sent.' };
    }
    if (!Show) return { Error: 'No show is open on the console, so nothing was sent.' };
    const Before = ParseIntValue(Replies.get(SCENE_INDEX_PATH)?.Msg) || null;
    if (Scene != null) {
      const Other = await SelectScene(Session, Scene, Deadline);
      if (Other != null) {
        return {
          Error: `The console did not select scene ${Scene} (it holds ${Other}), so nothing was recalled.`,
        };
      }
    }
    Session.Write('/$ctl/lib/$action', [Action]);
    // The scene may take a moment to load, so watch the active scene for a while.
    const Until = Date.now() + SCENE_CONFIRM_MS;
    let Now: number | null = null;
    for (;;) {
      const Read = await ReadIndex(Session, SCENE_INDEX_PATH, Until);
      if (Read != null) Now = Read;
      if (Now != null && (Now !== Before || Now === Scene)) break;
      if (Session.Failure() || Date.now() + 100 >= Until) break;
      await new Promise((Res) => setTimeout(Res, 100));
    }
    return { Show, Before, Now };
  });
  if ('Error' in Outcome) return { Success: false, Error: Outcome.Error };
  const { Show, Before, Now } = Outcome;
  const What =
    Scene != null ? `Scene ${Scene}` : Action === 'GONEXT' ? 'Next scene' : 'Previous scene';
  if (Now == null) {
    return { Success: true, Detail: `${What} sent in ${Show}, not confirmed by the console` };
  }
  if (Now === Scene && Now === Before) {
    return { Success: true, Detail: `${What} sent in ${Show}. It was already the active scene` };
  }
  if (Now === Scene || (Scene == null && Before != null && Now !== Before)) {
    return {
      Success: true,
      Detail: `${What}${Scene == null ? ` (${Now})` : ''} recalled in ${Show}`,
    };
  }
  if (Now !== Before) {
    return { Success: true, Detail: `${What} sent in ${Show}. The console reports scene ${Now}` };
  }
  return { Success: false, Error: `${What} was sent, but the console still reports scene ${Now}` };
}

export async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown>
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  const ConfigError = ValidateConfig(Config);
  if (ConfigError) return { Success: false, Error: ConfigError };

  if (ActionID === 'strip.mute' || ActionID === 'strip.unmute') {
    const Ref = ParseStrip(Params && Params.Strip);
    if (!Ref) {
      return {
        Success: false,
        Error: 'Strip must be like Main 1, Ch 12, Bus 3, Aux 2, Mtx 1, DCA 4 or Mgrp 1',
      };
    }
    return SetStripMute(Config, Ref, ActionID === 'strip.mute');
  }

  if (ActionID === 'scene.recall') {
    const Scene = ParseWhole(Params && Params.Scene, 1, MAX_SCENE_INDEX);
    if (Scene == null) {
      return { Success: false, Error: `Scene must be 1 to ${MAX_SCENE_INDEX}` };
    }
    return SceneAction(Config, 'GO', Scene);
  }
  if (ActionID === 'scene.next') return SceneAction(Config, 'GONEXT', null);
  if (ActionID === 'scene.previous') return SceneAction(Config, 'GOPREV', null);

  return { Success: false, Error: `Unknown WING action "${ActionID}"` };
}

// Offer the strips this check monitors (with their console names) as choices.
export function GetActionOptions(Result: MonitoringResult): MonitoringActionOptions {
  const Strips = Array.isArray(Result && Result.Strips) ? (Result.Strips as WingStripState[]) : [];
  const Choices = Strips.filter((S) => S && typeof S.Strip === 'string').map((S) => ({
    value: S.Strip,
    label: StripLabel(S),
  }));
  return Choices.length ? { Strip: Choices } : {};
}

// Bind the strip or scene into a favourite's label.
export function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  if (ActionID === 'strip.mute' || ActionID === 'strip.unmute') {
    const Ref = ParseStrip(Params && Params.Strip);
    if (!Ref) return null;
    const Verb =
      Ref.Kind === 'mgrp'
        ? ActionID === 'strip.mute'
          ? 'Engage'
          : 'Release'
        : ActionID === 'strip.mute'
          ? 'Mute'
          : 'Unmute';
    return `${Verb} ${StripKey(Ref)}`;
  }
  if (ActionID === 'scene.recall') {
    const Scene = ParseWhole(Params && Params.Scene, 1, MAX_SCENE_INDEX);
    return Scene == null ? null : `Recall Scene ${Scene}`;
  }
  return null;
}
