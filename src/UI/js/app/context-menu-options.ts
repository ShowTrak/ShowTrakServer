// The rows of the right-click / mobile context menu for the current selection.
//
// Split out of wire-context-menu.ts, which keeps the menu's mechanics
// (rendering, placement, keyboard navigation, tap-to-confirm). What the menu
// OFFERS for a selection lives here: one section per kind of selected entity,
// each action running against the compatible subset of the selection.
import type { ClientView, IntegratedAction } from '@showtrak/protocol';
import {
  AllClients,
  AppMode,
  MonitoringTargets,
  ScriptList,
  Selected,
  Tags,
  setScriptList,
} from './state';
import { GetSettingValue } from './settings';
import { Capabilities } from './state/capabilities';
import { HandleNonFatalError } from './utils';
import { ExecuteScript, TriggerIntegratedEvent } from './modals';
import {
  ApplyIdentifyStateLocally,
  GetIdentifyTargetByUUID,
  Notify,
  ShowExecutionToastIfActive,
  StopIdentifyingForUUIDs,
} from './selection-init';
import { ClearSelection, SelectAll } from './selection';
import { OWN_QUESTIONS, type MenuQuestions } from './menu-questions';
import { BulkEditTitleFor, OpenBulkEdit } from './bulk-edit';
import {
  GetScriptElevationBlock,
  GetScriptSkipReason,
  ResolveScriptTargets,
  type ScriptSkipReason,
} from './lib/script-targeting';
import {
  CheckOptions,
  FreeKioskOptions,
  MonitorOptions,
  ResetDummyClientsOption,
} from './context-menu-target-options';
import { GetUpdateCheckBlock } from './lib/outdated-client';
import { IsArray } from '@showtrak/protocol/common';
import { TERMINAL_SETTING_KEY } from '../../../common/terminal';
import { DescribeFilesBlock, FILES_SETTING_KEY, GetFilesBlock } from '../../../common/files';
import {
  DescribeRemoteDesktopBlock,
  GetRemoteDesktopBlockReason,
  REMOTE_DESKTOP_SETTING_KEY,
} from '../../../common/remote-desktop';

// One row in the right-click / mobile context menu. `Type` selects how the row
// renders (informational label, section header, divider, or actionable item);
// the remaining fields are only meaningful for `Action` (and `Info`) rows.
export interface ContextMenuRow {
  Type: string;
  Title?: string;
  Class?: string;
  Shortcut?: string;
  Icon?: string;
  IconColour?: string;
  // Selected clients the action will skip, and why; listed in a popover on
  // the row's info icon.
  SkippedOn?: { Name: string; Reason: ScriptSkipReason }[];
  // Why the action cannot be used right now. The row is greyed out and does
  // nothing; this is what it says when pointed at.
  Disabled?: string;
  // Runs something against the selected entities, so it may clear the
  // selection afterwards (see UI_CLEAR_SELECTION_AFTER_ACTION).
  ActsOnSelection?: boolean;
  // Opens something in the main window, which Multiview brings to the front for it.
  OpensMainWindow?: boolean;
  // A row that Multiview has its own way of doing.
  InMultiview?: 'remote-desktop' | 'select-all';
}

/** A row with what it does. */
export interface ContextMenuOption extends ContextMenuRow {
  // Resolves to `false` when the user backed out of a confirmation.
  Action?: (Ask?: MenuQuestions) => unknown;
}

// Script and remote-event icons are tinted with their assigned colour.
const CONTEXT_COLOUR_PALETTE = [
  '#e74c3c',
  '#e67e22',
  '#f1c40f',
  '#2ecc71',
  '#3498db',
  '#9b59b6',
  '#bdc3c7',
  '#7f8c8d',
];
const ColourFromIndex = (Index: unknown) =>
  typeof Index === 'number' && Index >= 0 && Index <= 7 ? CONTEXT_COLOUR_PALETTE[Index] : '#bdc3c7';

const IsIntegratedClient = (Client: ClientView) =>
  !!(Client && (Client.Integrated || Client.OperatingSystem === 'Integrated'));

/**
 * Build the menu rows for a selection: the current one (`Selected`) by default.
 *
 * A client's Actions tab passes just that client and leaves out the rows that
 * manage the selection itself (Clear Selection, Select All), which mean nothing
 * there, and Remote Desktop, Live Terminal and Files, which are tabs next to it.
 */
export async function BuildContextMenuOptions(
  Selection: readonly string[] = Selected,
  {
    IncludeSelectionRows = true,
    IncludeTerminalRow = true,
  }: { IncludeSelectionRows?: boolean; IncludeTerminalRow?: boolean } = {}
): Promise<ContextMenuOption[]> {
  const Options: ContextMenuOption[] = [];

  if (Selection.length == 0 && IncludeSelectionRows) {
    Options.push({
      Type: 'Info',
      Title: 'No Targets Selected',
      Class: 'text-muted',
    });
  }

  if (Selection.length > 0) {
    // Actions are grouped into sections by the type of selected entity:
    //  - ShowTrak Clients -> remote (OS) clients: scripts filtered to their
    //                        platform, then Identify and Wake on LAN.
    //  - SDK Clients      -> integrated clients, from their declared actions.
    //  - Monitors         -> monitoring targets (monitor: prefixed selection).
    //  - Checks           -> list-view check rows (check: prefixed selection).
    //  - Dummy Clients    -> dummy clients (dummy: prefixed selection).
    //  - FreeKiosk        -> FreeKiosk terminals (kiosk: prefixed selection).
    // Clear Selection / Select All follow under "Other".
    // Every option offered by ANY selected type is displayed, but each action
    // only runs against the compatible subset of the selection. A section is
    // only rendered when it has at least one option.
    setScriptList(ScriptList.sort((a, b) => (a.Weight || 0) - (b.Weight || 0)));

    const { MonitorTargetIDs, CheckIDs, DummyUUIDs, KioskUUIDs, ClientUUIDs } =
      PartitionSelection(Selection);

    const SelectedClients = ClientUUIDs.map((UUID) =>
      AllClients.find((c) => c && c.UUID === UUID)
    ).filter((c): c is NonNullable<typeof c> => Boolean(c));
    const RemoteClients = SelectedClients.filter((Client) => !IsIntegratedClient(Client));
    const IntegratedClients = SelectedClients.filter((Client) => IsIntegratedClient(Client));

    // Sections are grouped by client type, each under a header naming the
    // type, and separated by a divider; the first section has no leading
    // divider.
    let SectionsRendered = 0;
    const PushSection = (Title: string) => {
      if (SectionsRendered > 0) Options.push({ Type: 'Divider' });
      Options.push({ Type: 'Header', Title });
      SectionsRendered += 1;
    };

    // --- ShowTrak Clients (remote clients) -------------------------------
    // Scripts, then Identify and Wake on LAN. For an outdated client the ways to
    // update it, and Wake on LAN.
    const ClientOptions: ContextMenuOption[] = [];

    // A script is offered if it is compatible with ANY selected remote client;
    // running it targets only the remote clients whose OS it supports.
    if (RemoteClients.length > 0) PushScriptOptions(ClientOptions, RemoteClients);

    if (
      IncludeTerminalRow &&
      Selection.length === 1 &&
      RemoteClients[0] &&
      !RemoteClients[0].Outdated
    ) {
      await PushLiveOptions(ClientOptions, RemoteClients[0]);
    }

    PushOutdatedOptions(
      ClientOptions,
      RemoteClients.filter((Client) => Client.Outdated)
    );

    PushIdentifyOptions(ClientOptions, Selection);

    // Wake on LAN only applies to real adopted clients. Monitoring, check, dummy
    // and FreeKiosk rows were partitioned out above, and devices pending
    // adoption in the Discover lane are plain UUIDs with no AllClients entry.
    const WolTargets = SelectedClients.map((Client) => Client.UUID);
    // The browser never receives SYSTEM_ALLOW_WOL (settings reach it through a
    // public allowlist), so it uses the capability hint the server sends at
    // connect, which already folds in the WEBUI_ALLOW_WOL permission.
    const WolEnabled = Capabilities.isWeb
      ? Capabilities.wolEnabled
      : !!(await GetSettingValue('SYSTEM_ALLOW_WOL'));
    if (WolEnabled && WolTargets.length > 0) {
      ClientOptions.push(WakeOnLanOption(WolTargets));
    }

    if (ClientOptions.length > 0) {
      PushSection('ShowTrak Clients');
      Options.push(...ClientOptions);
    }

    // --- Remote Events (integrated clients) -----------------------------
    if (IntegratedClients.length > 0) {
      const EventOptions = IntegratedEventOptions(IntegratedClients);
      if (EventOptions.length > 0) {
        PushSection('SDK Clients');
        Options.push(...EventOptions);
      }
    }

    if (MonitorTargetIDs.length > 0) {
      PushSection('Monitors');
      Options.push(...MonitorOptions(MonitorTargetIDs));
    }

    if (CheckIDs.length > 0) {
      PushSection('Checks');
      Options.push(...CheckOptions(CheckIDs));
    }

    if (DummyUUIDs.length > 0) {
      PushSection('Dummy Clients');
      Options.push(ResetDummyClientsOption(DummyUUIDs));
    }

    if (KioskUUIDs.length > 0) {
      // Collected first so that with every action switched off in the FreeKiosk
      // preferences the section, divider included, is left out entirely.
      const KioskOptions = FreeKioskOptions(KioskUUIDs);
      if (KioskOptions.length > 0) {
        PushSection('FreeKiosk');
        Options.push(...KioskOptions);
      }
    }

    if (SectionsRendered > 0) {
      Options.push({ Type: 'Divider' });
    }
  }

  if (!IncludeSelectionRows) return Options;

  PushSelectionRows(Options, Selection);

  return Options;
}

// Partition the selection by entity type. Monitoring, dummy and FreeKiosk
// tiles carry prefixed selection UUIDs (monitor:<TargetID>, dummy:<UUID>,
// kiosk:<UUID>); everything else is a plain adopted-client UUID.
function PartitionSelection(Selection: readonly string[]) {
  const MonitorTargetIDs: string[] = [];
  // The list view's check rows (check:<CheckID>).
  const CheckIDs: string[] = [];
  const DummyUUIDs: string[] = [];
  const KioskUUIDs: string[] = [];
  const ClientUUIDs: string[] = [];
  for (const UUID of Selection) {
    const Value = String(UUID);
    if (Value.startsWith('monitor:')) MonitorTargetIDs.push(Value.slice('monitor:'.length));
    else if (Value.startsWith('check:')) CheckIDs.push(Value.slice('check:'.length));
    else if (Value.startsWith('dummy:')) DummyUUIDs.push(Value.slice('dummy:'.length));
    else if (Value.startsWith('kiosk:')) KioskUUIDs.push(Value.slice('kiosk:'.length));
    else ClientUUIDs.push(UUID);
  }
  // A check whose target is also selected is already covered by the
  // target's actions; offering it again would run it twice.
  const SelectedTargetIDs = new Set(MonitorTargetIDs.map(String));
  for (let Index = CheckIDs.length - 1; Index >= 0; Index--) {
    const Parent = MonitoringTargets.find((Target) =>
      (Target.Checks || []).some((Check) => String(Check.CheckID) === CheckIDs[Index])
    );
    if (Parent && SelectedTargetIDs.has(String(Parent.TargetID))) CheckIDs.splice(Index, 1);
  }
  return { MonitorTargetIDs, CheckIDs, DummyUUIDs, KioskUUIDs, ClientUUIDs };
}

function PushScriptOptions(ClientOptions: ContextMenuOption[], RemoteClients: ClientView[]) {
  for (const Script of ScriptList) {
    // A client is a valid target only if the script is enabled, supports
    // its OS AND the script's whitelist admits it. A script with zero
    // admitted clients in the current selection is skipped entirely (not shown);
    // with a mix, it shows once and runs only for the admitted subset.
    // (Rules live in ./lib/script-targeting, which is pure and tested.)
    // Tags are passed so a tag-restricted script is offered on the
    // machines that tag covers, not just the ones named outright.
    const Targets = ResolveScriptTargets(Script, RemoteClients, Tags);
    if (!Targets.length) continue;
    // Each script carries a chosen Bootstrap Icons name (bare, no "bi-"),
    // set via the Script Manager's icon picker; fall back to the generic
    // terminal glyph for older scripts without one.
    const ScriptIconName =
      typeof Script.Icon === 'string' && Script.Icon.trim() ? Script.Icon.trim() : 'terminal';
    const SkippedOn = RemoteClients.flatMap((Client) => {
      const Reason = GetScriptSkipReason(Script, Client, Tags);
      return Reason ? [{ Name: Client.Nickname || Client.Hostname || Client.UUID, Reason }] : [];
    });
    // A script that runs as administrator, with no client in the
    // selection able to run it that way: shown, greyed out, saying why.
    const ElevationBlock = GetScriptElevationBlock(
      Script,
      RemoteClients.filter((Client) => Targets.includes(Client.UUID))
    );
    ClientOptions.push({
      Type: 'Action',
      Title: `${Script.Name}`,
      Class: '',
      ...(ElevationBlock ? { Disabled: ElevationBlock } : {}),
      // Scripts show their chosen icon tinted with their assigned colour.
      Icon: `bi-${ScriptIconName}`,
      IconColour: ColourFromIndex(Script.Colour),
      SkippedOn,
      ActsOnSelection: true,
      Action: async function (Ask = OWN_QUESTIONS) {
        if (ElevationBlock) return false;
        const Plural = Targets.length == 1 ? '' : 's';
        // A script that runs with administrator rights says so when it asks.
        const AsAdministrator = Script.Elevated === true ? ' as administrator' : '';
        // Servers predating levels only send the boolean.
        const Level = Script.ConfirmationLevel || (Script.Confirmation ? 'Standard' : 'None');
        if (Level === 'Critical') {
          const Confirmation = await Ask.ConfirmCritical({
            title: Script.Name,
            message: `Are you sure you want to run "${Script.Name}"${AsAdministrator} on ${Targets.length} client${Plural}?`,
            items: Targets.map((UUID) => {
              const Client = RemoteClients.find((c) => c.UUID === UUID);
              return (Client && (Client.Nickname || Client.Hostname)) || UUID;
            }),
            confirmLabel: 'Run Script',
          });
          if (!Confirmation) return false;
        } else if (Level === 'Standard') {
          const Confirmation = await Ask.Confirm(
            `Are you sure you want to run "${Script.Name}"${AsAdministrator} on ${Targets.length} client${Plural}?`,
            { ConfirmLabel: 'Run Script' }
          );
          if (!Confirmation) return false;
        }
        await ExecuteScript(Script.ID, Targets, true);
      },
    });
  }
}

// Remote Desktop, Live Terminal and Files, in the order of their tabs: one client at a
// time, in the desktop window only, whenever the feature is on.
async function PushLiveOptions(ClientOptions: ContextMenuOption[], Client: ClientView) {
  if (Capabilities.isWeb) return;
  const IsOn = async (Key: string) => (await GetSettingValue(Key)) !== false;
  if (await IsOn(REMOTE_DESKTOP_SETTING_KEY)) ClientOptions.push(RemoteDesktopOption(Client));
  // A client that cannot have a terminal right now (offline, too old, not
  // encrypted) says why on the tab this opens. The others are greyed out with it.
  if (await IsOn(TERMINAL_SETTING_KEY)) ClientOptions.push(LiveTerminalOption(Client.UUID));
  if (await IsOn(FILES_SETTING_KEY)) ClientOptions.push(FilesOption(Client));
}

function LiveTerminalOption(TerminalUUID: string): ContextMenuOption {
  return {
    Type: 'Action',
    Title: 'Live Terminal',
    OpensMainWindow: true,
    Class: 'text-light',
    Icon: 'bi-terminal',
    IconColour: '#9aa4b2',
    Action: async function () {
      // Imported lazily: the view modal imports this module for its Actions.
      const { OpenClientInfo } = await import('./client-info-modal');
      await OpenClientInfo(TerminalUUID, { Tab: 'terminal' });
    },
  };
}

function RemoteDesktopOption(Client: ClientView): ContextMenuOption {
  const Reason = GetRemoteDesktopBlockReason(Client, true);
  return {
    Type: 'Action',
    Title: 'Remote Desktop',
    InMultiview: 'remote-desktop',
    Class: 'text-light',
    Icon: 'bi-display',
    IconColour: '#9aa4b2',
    ...(Reason ? { Disabled: DescribeRemoteDesktopBlock(Reason) } : {}),
    Action: async function () {
      if (Reason) return false;
      if (Client.RemoteDesktop?.Popout) {
        const { ShowRemoteDesktopWindow } = await import('./client-info-remote-desktop');
        ShowRemoteDesktopWindow(Client.UUID);
        return;
      }
      const { OpenClientInfo } = await import('./client-info-modal');
      await OpenClientInfo(Client.UUID, { Tab: 'remote-desktop' });
    },
  };
}

function FilesOption(Client: ClientView): ContextMenuOption {
  const Block = GetFilesBlock(Client, true);
  return {
    Type: 'Action',
    Title: 'Files',
    OpensMainWindow: true,
    Class: 'text-light',
    Icon: 'bi-folder',
    IconColour: '#9aa4b2',
    ...(Block ? { Disabled: DescribeFilesBlock(Block) } : {}),
    Action: async function () {
      if (Block) return false;
      const { OpenClientInfo } = await import('./client-info-modal');
      await OpenClientInfo(Client.UUID, { Tab: 'files' });
    },
  };
}

// What there is for outdated clients in the server's own window: a browser may
// not update clients.
function PushOutdatedOptions(ClientOptions: ContextMenuOption[], Clients: ClientView[]) {
  if (Capabilities.isWeb || Clients.length === 0) return;
  const Blocks = Clients.map((Client) => GetUpdateCheckBlock(Client, AppMode));
  const Ready = Clients.filter((_Client, Index) => Blocks[Index] === null);
  ClientOptions.push({
    Type: 'Action',
    Title: 'Check for Updates',
    Class: 'text-light',
    Icon: 'bi-cloud-arrow-down',
    IconColour: '#3498db',
    ActsOnSelection: true,
    ...(Ready.length === 0 ? { Disabled: Blocks[0]! } : {}),
    Action: async function () {
      if (Ready.length === 0) return false;
      for (const Client of Ready) await window.API.CheckForUpdatesOnClient(Client.UUID);
      ShowExecutionToastIfActive();
    },
  });
  ClientOptions.push({
    Type: 'Action',
    Title: 'Update Manager',
    OpensMainWindow: true,
    Class: 'text-light',
    Icon: 'bi-hdd-network',
    IconColour: '#3498db',
    Action: async function () {
      const { OpenUpdateManagerModal } = await import('./update-manager');
      await OpenUpdateManagerModal();
    },
  });
}

function PushIdentifyOptions(ClientOptions: ContextMenuOption[], Selection: readonly string[]) {
  // Identify / Stop Identifying for selected clients.
  const IdentifyTargets = Selection.map((UUID) => GetIdentifyTargetByUUID(UUID)).filter(
    (Target) => Target && Target.Eligible
  );
  const IdentifyStartTargets = IdentifyTargets.filter((Target) => !Target.IsIdentifying);
  const IdentifyStopTargets = IdentifyTargets.filter((Target) => Target.IsIdentifying);

  if (IdentifyStartTargets.length > 0) {
    ClientOptions.push({
      Type: 'Action',
      Title: IdentifyStartTargets.length === 1 ? 'Identify Client' : 'Identify Clients',
      Class: 'text-light',
      Icon: 'bi-broadcast-pin',
      IconColour: '#2ecc71',
      ActsOnSelection: true,
      Action: async function () {
        try {
          const UUIDs = IdentifyStartTargets.map((Target) => Target.UUID);
          const Results = await Promise.all(UUIDs.map((UUID) => window.API.IdentifyClient(UUID)));
          const Succeeded: string[] = [];
          const Failed: { UUID: string; Error: unknown }[] = [];
          Results.forEach((Result, Index) => {
            const Err = IsArray(Result) ? Result[0] : null;
            // Results is mapped 1:1 from UUIDs, so Index is always in range
            if (Err) Failed.push({ UUID: UUIDs[Index]!, Error: Err });
            else Succeeded.push(UUIDs[Index]!);
          });
          if (Succeeded.length) ApplyIdentifyStateLocally(Succeeded, true);
          const Errors = Failed.map((Entry) => Entry.Error).filter(Boolean);
          if (Errors.length) Notify(String(Errors[0]), 'error');
        } catch (err) {
          HandleNonFatalError('SelectionInit:Identify', err);
        }
      },
    });
  }

  if (IdentifyStopTargets.length > 0) {
    ClientOptions.push({
      Type: 'Action',
      Title: IdentifyStopTargets.length === 1 ? 'Stop Identifying' : 'Stop Identifying Selected',
      Class: 'text-light',
      Icon: 'bi-slash-circle',
      IconColour: '#f1c40f',
      ActsOnSelection: true,
      Action: async function () {
        try {
          await StopIdentifyingForUUIDs(IdentifyStopTargets.map((Target) => Target.UUID));
        } catch (err) {
          HandleNonFatalError('SelectionInit:StopIdentify', err);
        }
      },
    });
  }
}

function WakeOnLanOption(WolTargets: string[]): ContextMenuOption {
  return {
    Type: 'Action',
    Title: 'Wake on LAN',
    Class: 'text-light',
    Icon: 'bi-power',
    IconColour: '#2ecc71',
    ActsOnSelection: true,
    Action: async function () {
      window.API.WakeOnLan(WolTargets);
      ShowExecutionToastIfActive();
    },
  };
}

// An event is offered if ANY selected integrated client declares it;
// triggering it targets only the integrated clients that declare it.
function IntegratedEventOptions(IntegratedClients: ClientView[]): ContextMenuOption[] {
  const EventCatalogue = new Map<string, IntegratedAction>();
  const EventTargets = new Map<string, string[]>();
  for (const Client of IntegratedClients) {
    const Actions = Array.isArray(Client.IntegratedActions) ? Client.IntegratedActions : [];
    for (const Action of Actions) {
      if (!Action || !Action.ID) continue;
      if (!EventCatalogue.has(Action.ID)) EventCatalogue.set(Action.ID, Action);
      if (!EventTargets.has(Action.ID)) EventTargets.set(Action.ID, []);
      EventTargets.get(Action.ID)!.push(Client.UUID);
    }
  }
  return [...EventCatalogue.values()]
    .sort((a, b) => String(a.Label || '').localeCompare(String(b.Label || '')))
    .map((Event) => ({
      Type: 'Action',
      Title: `${Event.Label || Event.ID}`,
      Class: '',
      // Events mirror scripts: the icon the integrated client declared,
      // tinted with the event's colour. Clients on an SDK that predates
      // icons send none, and the server defaults them to the terminal
      // glyph; the fallback here covers anything that slipped through.
      Icon: `bi-${
        typeof Event.Icon === 'string' && Event.Icon.trim() ? Event.Icon.trim() : 'terminal'
      }`,
      IconColour: ColourFromIndex(Event.ColourIndex),
      ActsOnSelection: true,
      Action: async function () {
        await TriggerIntegratedEvent(Event.ID, EventTargets.get(Event.ID) || []);
      },
    }));
}

function PushSelectionRows(Options: ContextMenuOption[], Selection: readonly string[]) {
  // Selection management stays last, under its own header.
  Options.push({ Type: 'Header', Title: 'Other' });
  // Only in Edit mode, and only for more than one thing: a single one is edited
  // in its own view modal.
  const EditTitle = BulkEditTitleFor(Selection);
  if (EditTitle) {
    Options.push({
      Type: 'Action',
      Title: EditTitle,
      OpensMainWindow: true,
      Class: 'text-light',
      Icon: 'bi-pencil-square',
      IconColour: '#2ecc71',
      Action: async function () {
        await OpenBulkEdit(Selection);
      },
    });
  }
  if (Selection.length > 0) {
    Options.push({
      Type: 'Action',
      Title: 'Clear Selection',
      Class: 'text-light',
      Shortcut: 'Ctrl/Cmd+D',
      Icon: 'bi-x-circle',
      IconColour: '#e74c3c',
      Action: async function () {
        ClearSelection();
      },
    });
  }
  Options.push({
    Type: 'Action',
    Title: 'Select All',
    InMultiview: 'select-all',
    Class: 'text-light',
    Shortcut: 'Ctrl/Cmd+A',
    Icon: 'bi-check-all',
    IconColour: '#3498db',
    Action: async function () {
      SelectAll();
    },
  });
}
