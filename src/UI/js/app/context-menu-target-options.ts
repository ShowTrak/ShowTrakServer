// The context menu's sections for monitors, list-view checks, dummy clients
// and FreeKiosk terminals: what each offers for the selected entities of its
// kind. Split out of context-menu-options.ts, which assembles the whole menu.
import type { ContextMenuOption } from './context-menu-options';
import { FreeKioskCommandsCache, FreeKioskTerminals, Settings } from './state';
import { GetFreeKioskDisplayMode } from './freekiosk';
import { HandleNonFatalError } from './utils';
import { Notify } from './selection-init';
import { OWN_QUESTIONS } from './menu-questions';
import {
  GetFavouritesForChecks,
  GetFavouritesForSelection,
  GetMethodAction,
  RunMonitoringAction,
  type FavouriteForSelection,
} from './monitoring-actions';
import {
  FREEKIOSK_MENU_POLL_SETTING_KEY,
  FreeKioskMenuSettingKey,
  IsFreeKioskMenuActionEnabled,
} from './lib/freekiosk-menu';

/**
 * A starred check action as a menu row: confirmed first when the action is
 * destructive ("<Label> on <What>?"), then run on `TargetIDs`, narrowed to
 * `CheckIDs` when given.
 */
function FavouriteOption(
  { Favourite, TargetIDs }: FavouriteForSelection,
  What: string,
  CheckIDs?: number[]
): ContextMenuOption {
  const Action = GetMethodAction(Favourite.Method, Favourite.ActionID);
  return {
    Type: 'Action',
    Title: Favourite.Label,
    Class: Action && Action.Destructive ? 'text-warning' : 'text-light',
    Icon: `bi-${Favourite.Icon || 'lightning'}`,
    IconColour: Action && Action.Destructive ? '#e74c3c' : '#9b59b6',
    ActsOnSelection: true,
    Action: async function (Ask = OWN_QUESTIONS) {
      if (Action && Action.Destructive) {
        const Confirmed = await Ask.Confirm(`${Favourite.Label} on ${What}?`, {
          ConfirmLabel: Favourite.Label,
        });
        if (!Confirmed) return false;
      }
      await RunMonitoringAction(
        TargetIDs,
        Favourite.Method,
        Favourite.ActionID,
        Favourite.Params || {},
        Favourite.Label,
        CheckIDs
      );
    },
  };
}

// --- Monitoring targets --------------------------------------------
export function MonitorOptions(MonitorTargetIDs: string[]): ContextMenuOption[] {
  const Options: ContextMenuOption[] = [];

  // Starred check actions first: they are the things an operator reaches
  // for mid-show (power a row of projectors on, close their shutters),
  // whereas Run Checks Now is a diagnostic. A favourite is offered when
  // ANY selected monitor has a check of its method and runs only on those
  // (the same rule the script and remote-event sections above follow).
  for (const Entry of GetFavouritesForSelection(MonitorTargetIDs)) {
    const Count = Entry.TargetIDs.length;
    Options.push(FavouriteOption(Entry, Count === 1 ? 'this monitor' : `${Count} monitors`));
  }

  Options.push({
    Type: 'Action',
    Title: 'Run Checks Now',
    Class: 'text-light',
    Icon: 'bi-arrow-repeat',
    IconColour: '#3498db',
    ActsOnSelection: true,
    Action: async function () {
      Notify(
        MonitorTargetIDs.length === 1
          ? 'Running checks...'
          : `Running checks on ${MonitorTargetIDs.length} monitors...`,
        'info'
      );
      try {
        await Promise.all(
          MonitorTargetIDs.map((TargetID) => window.API.RunAllMonitoringChecksNow(String(TargetID)))
        );
      } catch (err) {
        HandleNonFatalError('SelectionInit:RunChecksNow', err);
      }
    },
  });
  return Options;
}

// --- Individual checks (list view) -----------------------------------
// The same actions as a target's, narrowed to exactly the checks that are
// selected: a starred action runs on the selected checks of its method
// and on no other check of their targets.
export function CheckOptions(CheckIDs: string[]): ContextMenuOption[] {
  const Options: ContextMenuOption[] = [];
  const CheckWord = (Count: number) => (Count === 1 ? 'this check' : `${Count} checks`);

  for (const Entry of GetFavouritesForChecks(CheckIDs)) {
    Options.push(FavouriteOption(Entry, CheckWord(Entry.CheckIDs.length), Entry.CheckIDs));
  }

  Options.push({
    Type: 'Action',
    Title: CheckIDs.length === 1 ? 'Run Check Now' : 'Run Checks Now',
    Class: 'text-light',
    Icon: 'bi-arrow-repeat',
    IconColour: '#3498db',
    ActsOnSelection: true,
    Action: async function () {
      Notify(
        CheckIDs.length === 1 ? 'Running check...' : `Running ${CheckIDs.length} checks...`,
        'info'
      );
      try {
        await Promise.all(
          CheckIDs.map((CheckID) => window.API.RunMonitoringCheckNow(Number(CheckID)))
        );
      } catch (err) {
        HandleNonFatalError('SelectionInit:RunCheckNow', err);
      }
    },
  });
  return Options;
}

// --- Dummy clients --------------------------------------------------
export function ResetDummyClientsOption(DummyUUIDs: string[]): ContextMenuOption {
  return {
    Type: 'Action',
    Title: 'Reset to Idle',
    Class: 'text-light',
    Icon: 'bi-arrow-counterclockwise',
    IconColour: '#e67e22',
    ActsOnSelection: true,
    Action: async function () {
      Notify(
        DummyUUIDs.length === 1
          ? 'Resetting to idle...'
          : `Resetting ${DummyUUIDs.length} dummy clients to idle...`,
        'info'
      );
      try {
        await Promise.all(DummyUUIDs.map((UUID) => window.API.ResetDummyClientToIdle(UUID)));
      } catch (err) {
        HandleNonFatalError('SelectionInit:ResetDummyToIdle', err);
      }
    },
  };
}

// --- FreeKiosk terminals ---------------------------------------------
export function FreeKioskOptions(KioskUUIDs: string[]): ContextMenuOption[] {
  const Plural = KioskUUIDs.length === 1 ? 'terminal' : `${KioskUUIDs.length} terminals`;
  const KioskOptions: ContextMenuOption[] = [];

  if (IsFreeKioskMenuActionEnabled(Settings, FREEKIOSK_MENU_POLL_SETTING_KEY)) {
    KioskOptions.push({
      Type: 'Action',
      Title: 'Poll Now',
      Class: 'text-light',
      Icon: 'bi-arrow-repeat',
      IconColour: '#3498db',
      ActsOnSelection: true,
      Action: async function () {
        const [Err, Summary] = await window.API.RunFreeKioskTerminalsNow(KioskUUIDs);
        if (Err) return Notify(Err, 'error');
        Notify(`Polled ${Summary?.Succeeded ?? 0}/${Summary?.Total ?? 0} ${Plural}.`, 'info');
      },
    });
  }

  // Every bulk-capable command the server declares. Sourcing the list from
  // the server's command map means a command added there appears here
  // with no renderer change and, more importantly, that nothing appears
  // here which the server would refuse.
  // A selection can span terminals in different display modes, so a
  // mode-specific command is offered only when it applies to EVERY one of
  // them. Offering it for the majority would put an action on the menu
  // that silently does nothing on the rest, and the server refuses those
  // anyway, so the menu would be promising a partial failure.
  const KioskModes = KioskUUIDs.map((UUID) =>
    GetFreeKioskDisplayMode(
      FreeKioskTerminals.find((Entry) => String(Entry.UUID) === UUID)?.Settings
    )
  );

  for (const Command of FreeKioskCommandsCache) {
    if (!Command.Bulk) continue;
    if (Command.Params && Command.Params.length) continue; // needs a form
    if (Command.Modes && !KioskModes.every((Mode) => Command.Modes!.includes(Mode))) continue;
    if (!IsFreeKioskMenuActionEnabled(Settings, FreeKioskMenuSettingKey(Command.ID))) continue;
    KioskOptions.push({
      Type: 'Action',
      Title: Command.Label,
      // Destructive commands keep white text; the red icon and the
      // confirmation mark them out.
      Class: 'text-light',
      Icon: `bi-${Command.Icon}`,
      IconColour: Command.Destructive ? '#e74c3c' : '#9b59b6',
      ActsOnSelection: true,
      Action: async function (Ask = OWN_QUESTIONS) {
        if (Command.Destructive) {
          const Confirmed = await Ask.Confirm(
            `${Command.Label} on ${KioskUUIDs.length === 1 ? 'this terminal' : Plural}?`,
            { ConfirmLabel: Command.Label }
          );
          if (!Confirmed) return false;
        }
        const [Err, Summary] = await window.API.SendFreeKioskCommand(KioskUUIDs, Command.ID);
        if (Err) return Notify(Err, 'error');
        if (Summary && Summary.Failed) {
          const Reason = Summary.Results.find((Entry) => !Entry.Success)?.Error;
          return Notify(
            `${Command.Label}: ${Summary.Succeeded}/${Summary.Total} - ${Reason || 'failed'}`,
            'error'
          );
        }
        Notify(`${Command.Label} sent to ${Plural}.`, 'success');
      },
    });
  }

  return KioskOptions;
}
