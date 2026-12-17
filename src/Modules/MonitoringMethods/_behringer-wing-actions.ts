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
const SCENE_INDEX_PATH = '/$ctl/lib/$actidx';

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
    Note: `Selects the scene and presses Go. ${SHOW_NOTE}`,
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

// A whole number in [Min, Max], or null. Accepts numeric strings (OSC values).
function ParseWhole(Value: unknown, Min: number, Max: number): number | null {
  if (Value == null || Value === '' || typeof Value === 'boolean') return null;
  const N = Number(typeof Value === 'string' ? Value.trim() : Value);
  return Number.isInteger(N) && N >= Min && N <= Max ? N : null;
}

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
    return { Success: true, Detail: `${Which} ${Verb} (the console did not confirm it)` };
  }
  if (Outcome.Muted !== Mute) {
    return {
      Success: false,
      Error: `The console still reports ${Which} as ${Outcome.Muted ? 'muted' : 'unmuted'}`,
    };
  }
  return { Success: true, Detail: `${Which} ${Verb}` };
}

async function SceneAction(
  Config: WingConfig,
  Action: 'GO' | 'GONEXT' | 'GOPREV',
  Scene: number | null
): Promise<MonitoringActionResult> {
  const Outcome = await WithWing(Config, async (Session, _Info, Deadline) => {
    // Without an open show the console ignores show control, so check first
    // and say so rather than report a recall that never happened.
    const Replies = await Session.Read([STATUS_PATHS.Show], Deadline);
    const Show = ParseText(Replies.get(STATUS_PATHS.Show)?.Msg);
    if (Show == null) {
      return { Error: 'Failed to read the open show from the console, so nothing was sent.' };
    }
    if (!Show) return { Error: 'No show is open on the console, so nothing was sent.' };
    if (Action === 'GO') Session.Write('/$ctl/lib/$actionidx', [{ Int: Scene || 0 }]);
    Session.Write('/$ctl/lib/$action', [Action]);
    // A read after the writes keeps the socket open until the console has
    // answered something sent after them, so closing cannot drop a queued
    // write. The recall itself may still be loading, so the index is not
    // judged.
    await Session.Read([SCENE_INDEX_PATH], Math.min(Deadline, Date.now() + 1000));
    return { Show };
  });
  if ('Error' in Outcome) return { Success: false, Error: Outcome.Error };
  const Detail =
    Action === 'GO'
      ? `Scene ${Scene} recalled`
      : Action === 'GONEXT'
        ? 'Next scene recalled'
        : 'Previous scene recalled';
  return { Success: true, Detail: `${Detail} in ${Outcome.Show}` };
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
