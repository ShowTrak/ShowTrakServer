// The decisions behind the check-action controls, with no DOM: which actions a
// method declares, the values an action's parameters hold (the draft map, kept
// here rather than in the inputs for the reason ./monitoring-actions gives),
// whether a star draws lit, whether offline blocks an action, and which starred
// actions a selection offers. Split out of ./monitoring-actions, which draws the
// controls, wires them and re-exports what its importers use from here.
import type {
  MonitoringActionDef,
  MonitoringActionFavouriteView,
  MonitoringCheckView,
  MonitoringTargetView,
} from '@showtrak/protocol';
import { MonitoringActionFavourites, MonitoringMethodsCache, MonitoringTargets } from './state';
import { MergeActionParamOptions } from './lib/target-actions';
import type { TargetActionMethod } from './lib/target-actions';

/** Draft parameter values, keyed `<CheckID>|<ActionID>|<ParamKey>`. */
const ActionParamDrafts = new Map<string, string>();

function DraftKey(CheckID: number | string, ActionID: string, ParamKey: string): string {
  return `${CheckID}|${ActionID}|${ParamKey}`;
}

/** The actions a method declares, or an empty list for a read-only check type. */
export function GetMethodActions(Method: string): MonitoringActionDef[] {
  const Meta = MonitoringMethodsCache.find((Entry) => Entry.ID === Method);
  return Meta && Array.isArray(Meta.Actions) ? Meta.Actions : [];
}

export function GetMethodAction(Method: string, ActionID: string): MonitoringActionDef | null {
  return GetMethodActions(Method).find((Action) => Action.ID === ActionID) || null;
}

/**
 * The choices offered for one action parameter on one check: whatever the device
 * itself reported this probe (ActionOptions), else the field's own static
 * Options, else none, in which case the field renders as free text.
 */
export function ResolveParamOptions(
  Check: MonitoringCheckView,
  ParamKey: string,
  Field: { Options?: Array<string | { value: string; label?: string }> }
): Array<{ value: string; label: string }> {
  const Dynamic = Check.ActionOptions && Check.ActionOptions[ParamKey];
  if (Array.isArray(Dynamic) && Dynamic.length) return Dynamic;
  const Static = Array.isArray(Field.Options) ? Field.Options : [];
  return Static.map((Option) =>
    typeof Option === 'object'
      ? { value: String(Option.value), label: String(Option.label ?? Option.value) }
      : { value: String(Option), label: String(Option) }
  );
}

/** Current parameter values for one action on one check, as the server wants them. */
export function GetActionParams(
  Check: MonitoringCheckView,
  Action: MonitoringActionDef
): Record<string, unknown> {
  const Params: Record<string, unknown> = {};
  for (const Field of Action.Params || []) {
    const Draft = ActionParamDrafts.get(DraftKey(Check.CheckID, Action.ID, Field.Key));
    if (Draft != null) {
      Params[Field.Key] = Draft;
      continue;
    }
    // No draft yet: fall back to the device's first reported choice, then the
    // field's declared default. Preferring the device means Set Input opens on
    // an input the projector actually has rather than on an empty box.
    const Options = ResolveParamOptions(Check, Field.Key, Field);
    if (Options.length) Params[Field.Key] = Options[0]!.value;
    else Params[Field.Key] = Field.Default == null ? '' : Field.Default;
  }
  return Params;
}

/**
 * Whether two parameter sets name the same favourite, compared the way the
 * server's canonical key does: per declared field, coerced to a string.
 *
 * This only decides whether the star draws lit. The server re-derives the
 * identity when the star is pressed, so a disagreement here can at worst show a
 * stale star until the favourite list pushes back, never create a duplicate.
 */
function SameParams(
  Action: MonitoringActionDef,
  A: Record<string, unknown>,
  B: Record<string, unknown>
): boolean {
  for (const Field of Action.Params || []) {
    const Left = A[Field.Key];
    const Right = B[Field.Key];
    if (String(Left == null ? '' : Left) !== String(Right == null ? '' : Right)) return false;
  }
  return true;
}

export function IsActionFavourited(
  Method: string,
  Action: MonitoringActionDef,
  Params: Record<string, unknown>
): boolean {
  return MonitoringActionFavourites.some(
    (Favourite) =>
      Favourite.Method === Method &&
      Favourite.ActionID === Action.ID &&
      SameParams(Action, Favourite.Params || {}, Params)
  );
}

/**
 * Whether an action's control is disabled. Offline blocks every action except
 * one its method declares AllowedWhileOffline.
 */
export function IsActionBlocked(Action: MonitoringActionDef, Offline: boolean): boolean {
  return Offline && !Action.AllowedWhileOffline;
}

/**
 * The offline banner, naming whatever stays available so a lone enabled button
 * under a "cannot reach the device" warning does not read as a mistake.
 */
export function OfflineBannerText(BlockedReason: string, Actions: MonitoringActionDef[]): string {
  const Still = Actions.filter((Action) => Action.AllowedWhileOffline).map(
    (Action) => Action.Label
  );
  if (!Still.length) return BlockedReason;
  return `${BlockedReason}. ${Still.join(', ')} can still be sent.`;
}

// ---- A target's Actions tab -------------------------------------------------

/**
 * Draft owner for a whole target's checks of one method, standing in for a
 * CheckID in the draft map so the Actions tab's pickers keep their value across
 * re-renders without colliding with any one check's ⋯ menu.
 */
function GroupDraftOwner(TargetID: number | string, Method: string): string {
  return `target:${TargetID}:${Method}`;
}

/** Parameter values for an action sent to every check of one method on a target. */
export function GetGroupActionParams(
  TargetID: number | string,
  Group: TargetActionMethod,
  Action: MonitoringActionDef
): Record<string, unknown> {
  const Params: Record<string, unknown> = {};
  for (const Field of Action.Params || []) {
    const Draft = ActionParamDrafts.get(
      DraftKey(GroupDraftOwner(TargetID, Group.Method), Action.ID, Field.Key)
    );
    if (Draft != null) {
      Params[Field.Key] = Draft;
      continue;
    }
    const Options = MergeActionParamOptions(Group.Checks, Field);
    if (Options.length) Params[Field.Key] = Options[0]!.value;
    else Params[Field.Key] = Field.Default == null ? '' : Field.Default;
  }
  return Params;
}

// ---- Confirmation text -------------------------------------------------------

/** Whether `Text` already opens with the word(s) `Noun`, as "Preset 3" does. */
function OpensWith(Text: string, Noun: string): boolean {
  return Text.toLowerCase().startsWith(`${Noun.toLowerCase()} `);
}

/**
 * An action with the values it is about to be sent with, for the question asked
 * before it runs: "Recall Preset 12", "Set Input - Digital 2", "Load Snapshot -
 * Snapshot bank Main, Snapshot 4". A picked value reads as its label, and a field
 * left empty is not mentioned.
 */
export function DescribeActionWithParams(
  Action: MonitoringActionDef,
  Params: Record<string, unknown>,
  OptionsFor: (
    Field: NonNullable<MonitoringActionDef['Params']>[number]
  ) => Array<{ value: string; label: string }>
): string {
  const Fields = Action.Params || [];
  const Values = Fields.map((Field) => {
    const Value = String(Params[Field.Key] ?? '').trim();
    const Picked = Value ? OptionsFor(Field).find((Option) => Option.value === Value) : undefined;
    return { Field, Text: Picked ? Picked.label : Value, Picked: !!Picked };
  }).filter((Entry) => Entry.Text);
  const Only = Values[0];
  if (!Only) return Action.Label;

  // "Recall Preset" already names its one value, a "Preset" or "Preset number".
  const Noun = Action.Label.split(' ').pop()!;
  const Named = [Only.Field.Key, Only.Field.Label.split(' ')[0]!].some(
    (Name) => Name.toLowerCase() === Noun.toLowerCase()
  );
  if (Fields.length === 1 && Named) {
    if (OpensWith(Only.Text, Noun)) return Action.Label.slice(0, -Noun.length) + Only.Text;
    return `${Action.Label}${Only.Picked ? ' -' : ''} ${Only.Text}`;
  }
  const List = Values.map(({ Field, Text }) =>
    OpensWith(Text, Field.Label) ? Text : `${Field.Label} ${Text}`
  );
  return `${Action.Label} - ${List.join(', ')}`;
}

// ---- Drafts -----------------------------------------------------------------

/**
 * Record a parameter edit so it survives the panel's next re-render. False when
 * that is the value it already had.
 */
export function SetActionParamDraft(
  CheckID: string,
  ActionID: string,
  ParamKey: string,
  Value: string
): boolean {
  const Key = DraftKey(CheckID, ActionID, ParamKey);
  if (ActionParamDrafts.get(Key) === Value) return false;
  ActionParamDrafts.set(Key, Value);
  return true;
}

/** Record a parameter edit on a target's Actions tab (see GroupDraftOwner). */
export function SetGroupActionParamDraft(
  TargetID: string,
  Method: string,
  ActionID: string,
  ParamKey: string,
  Value: string
): void {
  ActionParamDrafts.set(DraftKey(GroupDraftOwner(TargetID, Method), ActionID, ParamKey), Value);
}

/** Drop every draft. */
export function ClearActionParamDrafts(): void {
  ActionParamDrafts.clear();
}

// ---- Selection helpers (right-click menu) -----------------------------------

/** A starred action paired with the selected targets it can actually run on. */
export interface FavouriteForSelection {
  Favourite: MonitoringActionFavouriteView;
  TargetIDs: number[];
}

/**
 * Which starred actions apply to a selection, and to which of its targets.
 *
 * Same rule the script and remote-event menus follow: an action is offered when
 * ANY selected target can take it, and running it touches only those that can.
 * A favourite no selected target can take is left off the menu entirely rather
 * than shown as an entry that would report failures for everything.
 */
export function GetFavouritesForSelection(TargetIDs: string[]): FavouriteForSelection[] {
  const Selected: MonitoringTargetView[] = TargetIDs.map((ID) =>
    MonitoringTargets.find((Target) => String(Target.TargetID) === String(ID))
  ).filter((Target): Target is MonitoringTargetView => Boolean(Target));

  const Out: FavouriteForSelection[] = [];
  for (const Favourite of MonitoringActionFavourites) {
    const Applicable = Selected.filter((Target) =>
      (Target.Checks || []).some((Check) => Check.Method === Favourite.Method)
    ).map((Target) => Number(Target.TargetID));
    if (Applicable.length) Out.push({ Favourite, TargetIDs: Applicable });
  }
  return Out;
}

export interface FavouriteForChecks {
  Favourite: MonitoringActionFavouriteView;
  TargetIDs: number[];
  CheckIDs: number[];
}

/**
 * The starred actions that apply to a selection of check rows, each narrowed to
 * the selected checks of its method: a favourite for PJLink offered on a
 * selection holding one PJLink check and one ping check runs on that one check.
 */
export function GetFavouritesForChecks(CheckIDs: string[]): FavouriteForChecks[] {
  const Wanted = new Set(CheckIDs.map(String));
  const Found: MonitoringCheckView[] = [];
  for (const Target of MonitoringTargets) {
    for (const Check of Target.Checks || []) {
      if (Wanted.has(String(Check.CheckID))) Found.push(Check);
    }
  }
  const Out: FavouriteForChecks[] = [];
  for (const Favourite of MonitoringActionFavourites) {
    const Matching = Found.filter((Check) => Check.Method === Favourite.Method);
    if (!Matching.length) continue;
    Out.push({
      Favourite,
      TargetIDs: [...new Set(Matching.map((Check) => Number(Check.TargetID)))],
      CheckIDs: Matching.map((Check) => Number(Check.CheckID)),
    });
  }
  return Out;
}
