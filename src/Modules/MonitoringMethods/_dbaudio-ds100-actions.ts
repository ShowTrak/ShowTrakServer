// d&b DS100 operator actions: scene recall, next and previous, each sent once
// and confirmed by reading the scene back.
import { EncodeOscMessage, type OscArg } from './_osc-shared';
import type { MonitoringActionDef, MonitoringActionResult, MonitoringTargetLike } from './types';
import {
  FormatScene,
  ParseConfig,
  QueryDs100,
  SameScene,
  SCENE_NEXT_PATH,
  SCENE_PREVIOUS_PATH,
  SCENE_RECALL_PATH,
  SendDs100,
  ValidateConfig,
  type Ds100ProbeWants,
  type SceneIndex,
} from './_dbaudio-ds100-probe';

// Pauses before reading the scene back after a recall. A scene load is not
// instant, so a second read follows if the first still shows the old scene.
const READBACK_DELAYS_MS = [300, 1000];

// --- Actions -------------------------------------------------------------------------
//
// Params carry no Default, Min or Max on purpose: the shared normaliser would
// otherwise turn a missing or out-of-range number into a real scene instead of
// letting RunAction refuse it.

export const Actions: MonitoringActionDef[] = [
  {
    ID: 'scene.recall',
    Label: 'Recall Scene',
    Icon: 'collection-play',
    Group: 'Scenes',
    Destructive: true,
    Params: [
      {
        Key: 'Major',
        Label: 'Scene number',
        Type: 'number',
        Required: true,
        Note: 'The major scene number, 0–999. Scene 7.00 is 7.',
      },
      {
        Key: 'Minor',
        Label: 'Minor number',
        Type: 'number',
        Note: 'Optional, 0–99. Scene 12.05 is scene number 12, minor number 5. Leave blank for .00.',
      },
    ],
    Note: 'Recalls a scene stored in the R1 project, then reads the scene back to confirm it.',
  },
  {
    ID: 'scene.next',
    Label: 'Next Scene',
    Icon: 'skip-forward',
    Group: 'Scenes',
    Destructive: true,
    Note: 'Recalls the next scene in the R1 project.',
  },
  {
    ID: 'scene.previous',
    Label: 'Previous Scene',
    Icon: 'skip-backward',
    Group: 'Scenes',
    Destructive: true,
    Note: 'Recalls the previous scene in the R1 project.',
  },
];

// A whole number in [Min, Max], or null. Accepts numeric strings.
export function ParseWhole(Value: unknown, Min: number, Max: number): number | null {
  if (Value == null || Value === '' || typeof Value === 'boolean') return null;
  const N = Number(typeof Value === 'string' ? Value.trim() : Value);
  return Number.isInteger(N) && N >= Min && N <= Max ? N : null;
}

function IsBlank(Value: unknown): boolean {
  return Value == null || (typeof Value === 'string' && Value.trim() === '');
}

// `/scene/recall ,i major` for an .00 scene, `,ii major minor` otherwise. The
// document lists both forms; the single-int one is used for .00 so a firmware
// that predates the minor form still recalls the scene.
export function SceneRecallPacket(Scene: SceneIndex): Buffer {
  const Args: OscArg[] = [{ Int: Scene.Major }];
  if (Scene.Minor) Args.push({ Int: Scene.Minor });
  return EncodeOscMessage(SCENE_RECALL_PATH, Args);
}

const SCENE_WANTS: Ds100ProbeWants = { Scene: true, Room: false, Outputs: [] };

function SceneText(Scene: SceneIndex | null, Name: string | null): string {
  return Name ? `${FormatScene(Scene)} (${Name})` : FormatScene(Scene);
}

export async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown>
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  const ConfigError = ValidateConfig(Config);
  if (ConfigError) return { Success: false, Error: ConfigError };

  let Wanted: SceneIndex | null = null;
  let Packet: Buffer;
  if (ActionID === 'scene.recall') {
    const Major = ParseWhole(Params && Params.Major, 0, 999);
    if (Major == null) return { Success: false, Error: 'Scene number must be 0 to 999' };
    const MinorRaw = Params && Params.Minor;
    const Minor = IsBlank(MinorRaw) ? 0 : ParseWhole(MinorRaw, 0, 99);
    if (Minor == null) return { Success: false, Error: 'Minor number must be 0 to 99' };
    Wanted = { Major, Minor };
    Packet = SceneRecallPacket(Wanted);
  } else if (ActionID === 'scene.next') {
    Packet = EncodeOscMessage(SCENE_NEXT_PATH);
  } else if (ActionID === 'scene.previous') {
    Packet = EncodeOscMessage(SCENE_PREVIOUS_PATH);
  } else {
    return { Success: false, Error: `Unknown DS100 action "${ActionID}"` };
  }

  // A UDP send cannot fail on its own, so prove the device is answering first;
  // otherwise the press would report success to a silent DS100.
  const Pre = await QueryDs100(Config, SCENE_WANTS);
  if (!Pre.Reachable) return { Success: false, Error: `${Pre.Error} Nothing was sent.` };
  const Before = Pre.Snapshot.Scene;

  const SendError = await SendDs100(Config, Packet);
  if (SendError) return { Success: false, Error: SendError };

  // Read the scene back. A lost read-back still reports what was sent; only a
  // definite answer decides success. Scene loads take a moment, so a read that
  // still shows the old scene is repeated once before it counts.
  let After: { Scene: SceneIndex | null; Name: string | null } | null = null;
  for (const Delay of READBACK_DELAYS_MS) {
    await new Promise((Res) => setTimeout(Res, Delay));
    const Post = await QueryDs100(Config, SCENE_WANTS);
    After = Post.Reachable ? { Scene: Post.Snapshot.Scene, Name: Post.Snapshot.SceneName } : null;
    if (!After || !After.Scene) continue;
    if (Wanted ? SameScene(After.Scene, Wanted) : !SameScene(After.Scene, Before)) break;
  }

  if (Wanted) {
    if (After && After.Scene && !SameScene(After.Scene, Wanted)) {
      return {
        Success: false,
        Error: `The DS100 still reports scene ${SceneText(After.Scene, After.Name)}. Check that scene ${FormatScene(Wanted)} exists in the R1 project.`,
      };
    }
    if (After && After.Scene) {
      return { Success: true, Detail: `Scene ${SceneText(After.Scene, After.Name)} recalled` };
    }
    return { Success: true, Detail: `Scene ${FormatScene(Wanted)} recall sent` };
  }

  const Word = ActionID === 'scene.next' ? 'Next' : 'Previous';
  if (After && After.Scene && Before && !SameScene(After.Scene, Before)) {
    return {
      Success: true,
      Detail: `Scene ${SceneText(After.Scene, After.Name)} recalled (was ${FormatScene(Before)})`,
    };
  }
  if (After && After.Scene && Before) {
    return {
      Success: false,
      Error: `The DS100 still reports scene ${SceneText(After.Scene, After.Name)}. There may be no ${Word.toLowerCase()} scene in the R1 project.`,
    };
  }
  return { Success: true, Detail: `${Word} scene sent` };
}

// Bind the scene into a favourite's label.
export function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  if (ActionID !== 'scene.recall') return null;
  const Major = ParseWhole(Params && Params.Major, 0, 999);
  if (Major == null) return null;
  const MinorRaw = Params && Params.Minor;
  const Minor = IsBlank(MinorRaw) ? 0 : ParseWhole(MinorRaw, 0, 99);
  if (Minor == null) return null;
  return `Recall Scene ${FormatScene({ Major, Minor })}`;
}
