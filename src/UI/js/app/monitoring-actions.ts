// Check-action controls: the ⋯ menu on the end of each check's timeline in the
// monitor view modal, and the shared helpers the right-click menu uses to offer starred
// actions across a selection.
//
// Nothing here knows what a projector is. A method declares its actions in the
// server-side catalogue (MonitoringMethodView.Actions) and they arrive with the
// method schema the editor already loads, so a check type that gains a control
// surface grows one here with no renderer change.
//
// Parameter values live in a module-level draft map rather than in the DOM, because
// this menu is re-rendered from scratch on every target push (once per check
// interval). Reading them back out of the inputs would mean a half-typed input
// code vanished the moment the check ticked. That map, and every decision that
// needs no DOM, live in ./monitoring-actions-model; this module draws the
// controls and wires them.
import type {
  MonitoringActionDef,
  MonitoringCheckView,
  MonitoringTargetView,
} from '@showtrak/protocol';
import { MonitoringMethodsCache, MonitoringTargets } from './state';
import { ConfirmationDialog, Notify } from './selection-init';
import { HandleNonFatalError, Safe } from './utils';
import {
  GroupTargetActionMethods,
  IsCheckOffline,
  MergeActionParamOptions,
  MethodsWithActions,
} from './lib/target-actions';
import type { TargetActionMethod } from './lib/target-actions';
import {
  ClearActionParamDrafts,
  DescribeActionWithParams,
  GetActionParams,
  GetGroupActionParams,
  GetMethodAction,
  GetMethodActions,
  IsActionBlocked,
  IsActionFavourited,
  OfflineBannerText,
  ResolveParamOptions,
  SetActionParamDraft,
  SetGroupActionParamDraft,
} from './monitoring-actions-model';

// Re-exported so every existing importer of ./monitoring-actions keeps working.
export {
  GetActionParams,
  GetMethodAction,
  GetMethodActions,
  IsActionBlocked,
  IsActionFavourited,
  SetActionParamDraft,
};
export { GetFavouritesForChecks, GetFavouritesForSelection } from './monitoring-actions-model';
export type { FavouriteForChecks, FavouriteForSelection } from './monitoring-actions-model';

// ---- Rendering --------------------------------------------------------------

/**
 * Which check's menu is open, if any. Module state rather than DOM state for the
 * same reason as the drafts above: the whole timeline list is rebuilt on every
 * target push, and an open menu should not snap shut each time a check ticks.
 */
let OpenMenuCheckID: string | null = null;

function RenderParamField(
  Check: MonitoringCheckView,
  Action: MonitoringActionDef,
  Field: NonNullable<MonitoringActionDef['Params']>[number],
  Params: Record<string, unknown>,
  Disabled: string
): string {
  const Value = String(Params[Field.Key] == null ? '' : Params[Field.Key]);
  const Attrs =
    `data-check-id="${Safe(String(Check.CheckID))}" data-action-id="${Safe(Action.ID)}" ` +
    `data-param-key="${Safe(Field.Key)}"`;
  const Options = ResolveParamOptions(Check, Field.Key, Field);

  if (Options.length) {
    // A value the device no longer offers is kept as its own option rather than
    // silently snapping to the first one: a starred "Set Input - Digital 2"
    // should still read as Digital 2 when the projector stops listing it.
    const Known = Options.some((Option) => Option.value === Value);
    const All =
      Known || !Value ? Options : [{ value: Value, label: `${Value} (not reported)` }, ...Options];
    const Rendered = All.map(
      (Option) =>
        `<option value="${Safe(Option.value)}"${Option.value === Value ? ' selected' : ''}>${Safe(
          Option.label
        )}</option>`
    ).join('');
    return `<select class="form-select form-select-sm monitor-action-param" ${Attrs} ${Disabled}
      aria-label="${Safe(Field.Label)}">${Rendered}</select>`;
  }

  const Type = Field.Type === 'number' ? 'number' : 'text';
  return `<input type="${Type}" class="form-control form-control-sm monitor-action-param" ${Attrs}
    value="${Safe(Value)}" placeholder="${Safe(Field.Label)}" aria-label="${Safe(Field.Label)}" ${Disabled}/>`;
}

function RenderStar(Ids: string, Favourited: boolean): string {
  return `<button type="button" class="monitor-action-star${Favourited ? ' is-on' : ''}" ${Ids}
      aria-pressed="${Favourited ? 'true' : 'false'}"
      title="${
        Favourited
          ? 'Starred: shown in the right-click menu for selected monitors'
          : 'Star this action so it appears in the right-click menu'
      }">
      <i class="bi bi-star${Favourited ? '-fill' : ''}"></i>
    </button>`;
}

/**
 * One menu row. A plain action is a single clickable row with its star at the
 * end. A parameterised one keeps its label, then its picker, then a small run
 * button; the row itself can't be the trigger, or choosing an input from the
 * picker would fire it.
 */
function RenderAction(
  Check: MonitoringCheckView,
  Action: MonitoringActionDef,
  Blocked: boolean,
  BlockedReason: string
): string {
  const Params = GetActionParams(Check, Action);
  const Favourited = IsActionFavourited(Check.Method, Action, Params);
  const Disabled = Blocked ? 'disabled' : '';
  const Ids = `data-check-id="${Safe(String(Check.CheckID))}" data-action-id="${Safe(Action.ID)}"`;
  const Title = Blocked ? BlockedReason : Action.Note || Action.Label;
  const Destructive = Action.Destructive ? ' is-destructive' : '';
  const Label = `<i class="bi bi-${Safe(Action.Icon)}"></i><span>${Safe(Action.Label)}</span>`;

  if (Action.Params && Action.Params.length) {
    const Fields = Action.Params.map((Field) =>
      RenderParamField(Check, Action, Field, Params, Disabled)
    ).join('');
    return `
      <div class="monitor-action has-params">
        <span class="monitor-action-label">${Label}</span>
        ${Fields}
        <button type="button" class="monitor-action-btn monitor-action-go${Destructive}" ${Ids}
          title="${Safe(Title)}" aria-label="${Safe(Action.Label)}" ${Disabled}>
          <i class="bi bi-play"></i>
        </button>
        ${RenderStar(Ids, Favourited)}
      </div>`;
  }

  return `
    <div class="monitor-action">
      <button type="button" class="monitor-action-btn monitor-action-label${Destructive}" ${Ids}
        role="menuitem" title="${Safe(Title)}" ${Disabled}>${Label}</button>
      ${RenderStar(Ids, Favourited)}
    </div>`;
}

/**
 * The status timeline for one check, with a ⋯ button on its end that opens the
 * check's controls as a compact menu. A method that declares no actions gets the
 * bare timeline back, unchanged.
 */
export function RenderTimelineWithActions(Check: MonitoringCheckView, Timeline: string): string {
  const Menu = RenderCheckActionsMenu(Check);
  if (!Menu) return Timeline;
  const CheckID = Safe(String(Check.CheckID));
  const Open = OpenMenuCheckID === String(Check.CheckID);
  return `<div class="status-timeline-with-actions">
      ${Timeline}
      <button type="button" class="monitor-actions-toggle${Open ? ' is-open' : ''}"
        data-check-id="${CheckID}" title="Controls" aria-label="Controls"
        aria-haspopup="menu" aria-expanded="${Open ? 'true' : 'false'}">
        <i class="bi bi-three-dots"></i>
      </button>
      ${Menu}
    </div>`;
}

/**
 * The controls menu for one check, or '' when its method declares no actions.
 * Always rendered (so its contents stay current), shown only while open.
 */
export function RenderCheckActionsMenu(Check: MonitoringCheckView): string {
  const Actions = GetMethodActions(Check.Method);
  if (!Actions.length) return '';

  // An offline check means ShowTrak cannot reach the device at all, so every
  // button would fail the same way, except an action declared
  // AllowedWhileOffline, a recovery action that is wanted most at exactly that
  // moment. Degraded is left enabled on purpose: a projector sitting in standby
  // reads as degraded, and powering it on is exactly what the operator opened
  // this menu to do.
  const Offline = IsCheckOffline(Check);
  const BlockedReason = 'This check is offline; ShowTrak cannot reach the device';

  const Groups = new Map<string, MonitoringActionDef[]>();
  for (const Action of Actions) {
    const List = Groups.get(Action.Group) || [];
    List.push(Action);
    Groups.set(Action.Group, List);
  }

  const Body = [...Groups.entries()]
    .map(
      ([Group, List]) =>
        `<div class="monitor-actions-menu-group">${Safe(Group)}</div>${List.map((Action) =>
          RenderAction(Check, Action, IsActionBlocked(Action, Offline), BlockedReason)
        ).join('')}`
    )
    .join('');

  const Banner = Offline
    ? `<div class="monitor-actions-menu-note"><i class="bi bi-exclamation-triangle"></i><span>${Safe(
        OfflineBannerText(BlockedReason, Actions)
      )}</span></div>`
    : '';

  const Open = OpenMenuCheckID === String(Check.CheckID);
  return `<div class="monitor-actions-menu${Open ? ' is-open' : ''}" role="menu"
      data-check-id="${Safe(String(Check.CheckID))}">${Banner}${Body}</div>`;
}

/**
 * Pin the open menu under its ⋯ button, flipping above it when there is no room
 * below. Fixed rather than absolute so the modal's scroll area can't clip it.
 * Called after every render, since a render replaces the menu element.
 */
export function PositionOpenActionsMenu(): void {
  if (OpenMenuCheckID == null) return;
  const Selector = `[data-check-id="${CSS.escape(OpenMenuCheckID)}"]`;
  const Menu = document.querySelector<HTMLElement>(`.monitor-actions-menu${Selector}`);
  const Toggle = document.querySelector<HTMLElement>(`.monitor-actions-toggle${Selector}`);
  if (!Menu || !Toggle) {
    // The check went away (deleted, or the modal moved on): nothing to anchor to.
    OpenMenuCheckID = null;
    return;
  }
  const Gap = 4;
  const Edge = 8;
  const Anchor = Toggle.getBoundingClientRect();
  const Width = Menu.offsetWidth;
  const Height = Menu.offsetHeight;
  const Left = Math.min(Math.max(Edge, Anchor.right - Width), window.innerWidth - Width - Edge);
  const Below = Anchor.bottom + Gap;
  const Top =
    Below + Height > window.innerHeight - Edge ? Math.max(Edge, Anchor.top - Height - Gap) : Below;
  Menu.style.left = `${Left}px`;
  Menu.style.top = `${Top}px`;
}

/** Close whichever menu is open, without a full re-render. */
export function CloseActionsMenu(): void {
  if (OpenMenuCheckID == null) return;
  OpenMenuCheckID = null;
  $('.monitor-actions-menu.is-open').removeClass('is-open');
  $('.monitor-actions-toggle.is-open').removeClass('is-open').attr('aria-expanded', 'false');
}

// ---- A target's Actions tab -------------------------------------------------

function RenderGroupAction(
  TargetID: number,
  Group: TargetActionMethod,
  Action: MonitoringActionDef,
  Disabled: string,
  BlockedReason: string
): string {
  const Ids =
    `data-target-id="${Safe(String(TargetID))}" data-method="${Safe(Group.Method)}" ` +
    `data-action-id="${Safe(Action.ID)}"`;
  const Title = Disabled ? BlockedReason : Action.Note || Action.Label;
  const Destructive = Action.Destructive ? ' is-destructive' : '';
  const Button = (Inner: string, Label: string) =>
    `<button type="button" class="monitor-group-action-btn${Destructive}" ${Ids}
      title="${Safe(Title)}" aria-label="${Safe(Label)}" ${Disabled}>${Inner}</button>`;

  if (!Action.Params || !Action.Params.length) {
    return Button(`<i class="bi bi-${Safe(Action.Icon)}"></i> ${Safe(Action.Label)}`, Action.Label);
  }

  // A parameterised action is its label, its picker(s), then a run button, so
  // choosing from the picker never fires it by accident.
  const Params = GetGroupActionParams(TargetID, Group, Action);
  const Fields = Action.Params.map((Field) => {
    const Value = String(Params[Field.Key] == null ? '' : Params[Field.Key]);
    const Attrs = `${Ids} data-param-key="${Safe(Field.Key)}" aria-label="${Safe(Field.Label)}"`;
    const Options = MergeActionParamOptions(Group.Checks, Field);
    if (Options.length) {
      const Rendered = Options.map(
        (Option) =>
          `<option value="${Safe(Option.value)}"${Option.value === Value ? ' selected' : ''}>${Safe(
            Option.label
          )}</option>`
      ).join('');
      return `<select class="form-select form-select-sm monitor-group-action-param" ${Attrs} ${Disabled}>${Rendered}</select>`;
    }
    const Type = Field.Type === 'number' ? 'number' : 'text';
    return `<input type="${Type}" class="form-control form-control-sm monitor-group-action-param" ${Attrs}
      value="${Safe(Value)}" placeholder="${Safe(Field.Label)}" ${Disabled}/>`;
  }).join('');
  return `<span class="monitor-group-action-with-params">
      <span class="monitor-group-action-label"><i class="bi bi-${Safe(Action.Icon)}"></i> ${Safe(
        Action.Label
      )}</span>
      ${Fields}
      ${Button('<i class="bi bi-play"></i>', Action.Label)}
    </span>`;
}

/**
 * The Actions tab for a monitoring target: one panel per check type that
 * declares actions, titled with the type, holding its actions in their declared
 * groups. A press goes to EVERY check of that type on the target (the server's
 * RunAction already fans out per check), so a target watching four projectors
 * powers all four on with one button.
 */
export function RenderTargetActionsPane(Target: MonitoringTargetView): string {
  const Groups = GroupTargetActionMethods(Target.Checks, MonitoringMethodsCache);
  if (!Groups.length) {
    const Offering = MethodsWithActions(MonitoringMethodsCache);
    const Which = Offering.length
      ? ` Actions are available for ${Offering.join(', ')} checks.`
      : '';
    return `<div class="monitor-group-actions-empty"><i class="bi bi-info-circle"></i><span>No actions are available for this target. None of its checks are a type that can control a device.${Safe(
      Which
    )}</span></div>`;
  }

  const TargetID = Number(Target.TargetID);
  return Groups.map((Group) => {
    const Count = Group.Checks.length;
    const Offline = Group.Checks.filter(IsCheckOffline).length;
    // Every check offline means every press would fail the same way. Some
    // offline is left enabled: the rest still take it, and the toast reports
    // which part of the batch refused. Degraded never blocks: a projector in
    // standby reads as degraded, and powering it on is the point.
    const Blocked = Offline === Count;
    const BlockedReason =
      Count === 1
        ? 'This check is offline; ShowTrak cannot reach the device'
        : `All ${Count} ${Group.Name} checks are offline; ShowTrak cannot reach them`;

    const Scope =
      Count === 1
        ? `Sent to this target's ${Group.Name} check.`
        : `Sent to all ${Count} of this target's ${Group.Name} checks.`;
    const OfflineNote = Blocked
      ? `<div class="monitor-group-actions-note"><i class="bi bi-exclamation-triangle"></i><span>${Safe(
          OfflineBannerText(BlockedReason, Group.Actions)
        )}</span></div>`
      : Offline
        ? `<div class="monitor-group-actions-note"><i class="bi bi-exclamation-triangle"></i><span>${Offline} of ${Count} ${Safe(
            Group.Name
          )} checks ${Offline === 1 ? 'is' : 'are'} offline and will not respond.</span></div>`
        : '';

    const ByGroup = new Map<string, MonitoringActionDef[]>();
    for (const Action of Group.Actions) {
      const List = ByGroup.get(Action.Group) || [];
      List.push(Action);
      ByGroup.set(Action.Group, List);
    }
    const Body = [...ByGroup.entries()]
      .map(
        ([Name, List]) =>
          `<div class="monitor-group-actions-group">
            <span class="monitor-group-actions-group-title">${Safe(Name)}</span>
            <div class="monitor-group-actions-group-body">${List.map((Action) =>
              RenderGroupAction(
                TargetID,
                Group,
                Action,
                IsActionBlocked(Action, Blocked) ? 'disabled' : '',
                BlockedReason
              )
            ).join('')}</div>
          </div>`
      )
      .join('');

    return `<div class="monitor-group-actions" data-method="${Safe(Group.Method)}">
        <div class="monitor-group-actions-head">
          <h6 class="monitor-group-actions-title">${Safe(Group.Name)}</h6>
          <span class="monitor-group-actions-scope">${Safe(Scope)}</span>
        </div>
        ${OfflineNote}
        ${Body}
      </div>`;
  }).join('');
}

/** Drop every draft and close the menu. Called when the view modal closes. */
export function ResetActionParamDrafts(): void {
  ClearActionParamDrafts();
  OpenMenuCheckID = null;
}

// ---- Running ----------------------------------------------------------------

/**
 * Fire one action across the given targets and report what happened.
 *
 * A mixed result is reported as a mixed result: "3/6 - the projector is busy"
 * rather than a bare failure, because when five projectors took the command and
 * one refused, the operator needs to know which half of that they are looking at.
 */
export async function RunMonitoringAction(
  TargetIDs: number[],
  Method: string,
  ActionID: string,
  Params: Record<string, unknown>,
  Label: string,
  CheckIDs: number[] | null = null
): Promise<void> {
  try {
    const [Err, Summary] = await window.API.RunMonitoringAction(
      TargetIDs,
      Method,
      ActionID,
      Params,
      CheckIDs
    );
    if (Err) return Notify(String(Err), 'error');
    if (!Summary) return Notify(`${Label}: no response.`, 'error');
    if (Summary.Failed) {
      const Reason = Summary.Results.find((Entry) => !Entry.Success)?.Error || 'failed';
      return Notify(
        `${Label}: ${Summary.Succeeded}/${Summary.Total} - ${Reason}`,
        Summary.Succeeded ? 'warning' : 'error'
      );
    }
    const Where =
      Summary.Total === 1
        ? Summary.Results[0]?.Detail || Label
        : `${Label} sent to ${Summary.Total} monitors`;
    Notify(Where, 'success');
  } catch (err) {
    HandleNonFatalError('MonitoringActions:Run', err);
  }
}

// ---- Wiring -----------------------------------------------------------------

function FindCheck(
  CheckID: string
): { Target: MonitoringTargetView; Check: MonitoringCheckView } | null {
  for (const Target of MonitoringTargets) {
    const Check = (Target.Checks || []).find((Entry) => String(Entry.CheckID) === CheckID);
    if (Check) return { Target, Check };
  }
  return null;
}

/**
 * The values to send: `Params`, with whatever the fields beside the pressed
 * button hold at this moment, so what is asked about and sent is what the
 * operator sees. Read before any question, never after it.
 */
function ParamsBeside(Button: Element, Params: Record<string, unknown>): Record<string, unknown> {
  const Row = Button.closest('.monitor-action, .monitor-group-action-with-params');
  const Shown = { ...Params };
  for (const Field of Row?.querySelectorAll<HTMLInputElement>('[data-param-key]') || []) {
    const Key = Field.getAttribute('data-param-key')!;
    if (Field.value !== String(Shown[Key] ?? '')) Shown[Key] = Field.value;
  }
  return Shown;
}

/**
 * Delegated handlers for the controls menu. Delegated rather than bound because
 * the menu is replaced wholesale on every target push, so anything bound to the
 * elements themselves would be thrown away with them.
 */
export function WireMonitoringActions(Rerender: () => void): void {
  const Host = '#MONITOR_HISTORY_TIMELINES';
  WireActionsMenu(Host, Rerender);
  WireCheckActions(Host, Rerender);
  WireTargetActions(Host);
  WireActionStars(Host);
}

/** Opening, dismissing and placing a check's ⋯ menu. */
function WireActionsMenu(Host: string, Rerender: () => void): void {
  $(document).on('click', `${Host} .monitor-actions-toggle`, function (e) {
    e.stopPropagation();
    const CheckID = String($(this).attr('data-check-id') || '');
    OpenMenuCheckID = OpenMenuCheckID === CheckID ? null : CheckID;
    Rerender();
  });

  // Clicking anywhere outside the open menu, or Escape, dismisses it, the same
  // as the right-click menu. Escape is stopped so it doesn't close the modal too.
  $(document).on('mousedown', (e) => {
    if (OpenMenuCheckID == null) return;
    if ($(e.target).closest('.monitor-actions-menu, .monitor-actions-toggle').length) return;
    CloseActionsMenu();
  });
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape' || OpenMenuCheckID == null) return;
      e.stopPropagation();
      CloseActionsMenu();
    },
    true
  );
  // The menu is fixed-position, so it has to follow its button when the modal
  // scrolls or the window resizes.
  document.addEventListener('scroll', PositionOpenActionsMenu, true);
  window.addEventListener('resize', PositionOpenActionsMenu);
}

/** A check's menu: its parameter pickers and its action buttons. */
function WireCheckActions(Host: string, Rerender: () => void): void {
  // Parameter edits go to the draft map, not the DOM, so they survive the next
  // re-render. The star has to redraw too: which favourite it represents changes
  // the moment the parameter does.
  $(document).on('input change', `${Host} .monitor-action-param`, function () {
    const $El = $(this);
    const Changed = SetActionParamDraft(
      String($El.attr('data-check-id') || ''),
      String($El.attr('data-action-id') || ''),
      String($El.attr('data-param-key') || ''),
      String($El.val() ?? '')
    );
    // Leaving the field sends a `change` for a value already drawn. Pressing the
    // run button is what leaves it, so a redraw then would swap the button away
    // in the middle of the press.
    if (Changed) Rerender();
  });

  $(document).on('click', `${Host} .monitor-action-btn`, async function () {
    const Found = FindCheck(String($(this).attr('data-check-id') || ''));
    if (!Found) return;
    const ActionID = String($(this).attr('data-action-id') || '');
    const Action = GetMethodAction(Found.Check.Method, ActionID);
    if (!Action) return;
    const Params = ParamsBeside(this as Element, GetActionParams(Found.Check, Action));

    if (Action.Destructive) {
      const What = DescribeActionWithParams(Action, Params, (Field) =>
        ResolveParamOptions(Found.Check, Field.Key, Field)
      );
      const Confirmed = await ConfirmationDialog(
        `${What} on "${Found.Target.Nickname || Found.Check.Address}"?`,
        { ConfirmLabel: Action.Label }
      );
      if (!Confirmed) return;
    }

    // Like any menu, running an item dismisses it.
    CloseActionsMenu();
    await RunMonitoringAction(
      [Number(Found.Target.TargetID)],
      Found.Check.Method,
      ActionID,
      Params,
      Action.Label
    );
  });
}

/** A target's Actions tab: its parameter pickers and its buttons. */
function WireTargetActions(Host: string): void {
  // Drafts only, no re-render: there is no star here whose meaning depends on
  // the value.
  $(document).on('input change', `${Host} .monitor-group-action-param`, function () {
    const $El = $(this);
    SetGroupActionParamDraft(
      String($El.attr('data-target-id') || ''),
      String($El.attr('data-method') || ''),
      String($El.attr('data-action-id') || ''),
      String($El.attr('data-param-key') || ''),
      String($El.val() ?? '')
    );
  });

  $(document).on('click', `${Host} .monitor-group-action-btn`, async function () {
    const TargetID = String($(this).attr('data-target-id') || '');
    const Method = String($(this).attr('data-method') || '');
    const ActionID = String($(this).attr('data-action-id') || '');
    const Target = MonitoringTargets.find((Entry) => String(Entry.TargetID) === TargetID);
    if (!Target) return;
    const Group = GroupTargetActionMethods(Target.Checks, MonitoringMethodsCache).find(
      (Entry) => Entry.Method === Method
    );
    const Action = Group?.Actions.find((Entry) => Entry.ID === ActionID);
    if (!Group || !Action) return;
    const Params = ParamsBeside(
      this as Element,
      GetGroupActionParams(Target.TargetID, Group, Action)
    );

    if (Action.Destructive) {
      const Where =
        Group.Checks.length === 1
          ? `"${Target.Nickname || Group.Checks[0]!.Address}"`
          : `all ${Group.Checks.length} ${Group.Name} checks on "${Target.Nickname}"`;
      const What = DescribeActionWithParams(Action, Params, (Field) =>
        MergeActionParamOptions(Group.Checks, Field)
      );
      const Confirmed = await ConfirmationDialog(`${What} on ${Where}?`, {
        ConfirmLabel: Action.Label,
      });
      if (!Confirmed) return;
    }

    await RunMonitoringAction([Number(Target.TargetID)], Method, ActionID, Params, Action.Label);
  });
}

/** Starring an action, which puts it in the right-click menu. */
function WireActionStars(Host: string): void {
  $(document).on('click', `${Host} .monitor-action-star`, async function () {
    const Found = FindCheck(String($(this).attr('data-check-id') || ''));
    if (!Found) return;
    const ActionID = String($(this).attr('data-action-id') || '');
    const Action = GetMethodAction(Found.Check.Method, ActionID);
    if (!Action) return;

    const Params = ParamsBeside(this as Element, GetActionParams(Found.Check, Action));
    const Next = !IsActionFavourited(Found.Check.Method, Action, Params);
    try {
      const [Err] = await window.API.SetMonitoringActionFavourite(
        Found.Check.Method,
        ActionID,
        Params,
        Next
      );
      if (Err) return Notify(String(Err), 'error');
      // The server pushes the authoritative list back, which redraws this panel
      // and the context menu together; the toast just confirms which way it went.
      Notify(
        Next
          ? 'Starred: it is now in the right-click menu for selected monitors.'
          : 'Removed from the right-click menu.',
        'success',
        2000
      );
    } catch (err) {
      HandleNonFatalError('MonitoringActions:Star', err);
    }
  });
}
