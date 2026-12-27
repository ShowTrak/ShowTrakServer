// The client editor's Actions pane: what the right-click menu offers for this
// client, then Check for Updates, Schedule FOG Task and Replace Client where
// they apply, and Delete Client. Each runs only in Edit mode, one at a time.
import type { ClientView } from '@showtrak/protocol';
import { PendingAdoption } from './state';
import { HandleNonFatalError, Safe } from './utils';
import { ConfirmationDialog, Notify, ShowExecutionToastIfActive } from './selection-init';
import { OpenFogTaskModal } from './fog';
import type { ContextMenuOption } from './context-menu-options';
import { CloseAllModals, OpenClientReplacementModal } from './modals';
import {
  Busy,
  Editing,
  LinkedFogHost,
  MountToken,
  Mounted,
  ReloadClient,
  setBusy,
  type FogState,
} from './client-info-edit-state';

interface ActionRow {
  Kind: 'action' | 'divider';
  Title?: string;
  Class?: string;
  Icon?: string;
  IconColour?: string;
  Run?: () => unknown;
  /** Why it cannot be run right now; the button is greyed out and says so. */
  Disabled?: string;
}

let ActionRows: ActionRow[] = [];
let ManageRows: ActionRow[] = [];
let ActionsSignature = '';

/** Forget what was last drawn, so the next RenderActions draws afresh. */
export function ResetActionsSignature(): void {
  ActionsSignature = '';
}

/** Forget the rows and what was drawn (the editor is unmounting). */
export function ResetActionRows(): void {
  ActionRows = [];
  ManageRows = [];
  ActionsSignature = '';
}

/** Run the row a clicked button refers to: `run:<index>` or `manage:<index>`. */
export function RunActionRef(Ref: string): void {
  const [List, Index] = Ref.split(':');
  const Row = (List === 'manage' ? ManageRows : ActionRows)[Number(Index)];
  if (Row) void RunAction(Row);
}

function ClientLabel(Client: ClientView): string {
  return Client.Nickname || Client.Hostname || String(Client.UUID);
}

// The context menu's rows for just this client, minus the selection management.
// Dividers are kept between sections but never doubled or left at an end.
function ToActionRows(Options: ContextMenuOption[]): ActionRow[] {
  const Rows: ActionRow[] = [];
  for (const Option of Options) {
    if (Option.Type === 'Divider') {
      if (Rows.length && Rows[Rows.length - 1]!.Kind !== 'divider') Rows.push({ Kind: 'divider' });
      continue;
    }
    if (Option.Type !== 'Action' || !Option.Action) continue;
    Rows.push({
      Kind: 'action',
      Title: Option.Title,
      Class: Option.Class,
      Icon: Option.Icon,
      IconColour: Option.IconColour,
      Run: Option.Action,
      Disabled: Option.Disabled,
    });
  }
  while (Rows.length && Rows[Rows.length - 1]!.Kind === 'divider') Rows.pop();
  return Rows;
}

function BuildManageRows(Client: ClientView, Fog: FogState, Integrated: boolean): ActionRow[] {
  const UUID = String(Client.UUID);
  const Rows: ActionRow[] = [];

  // Asks the ShowTrak Client agent to update itself; an SDK client has none.
  if (!Integrated) {
    Rows.push({
      Kind: 'action',
      Title: 'Check for Updates',
      Class: 'text-light',
      Icon: 'bi-cloud-arrow-down',
      IconColour: '#3498db',
      Run: async () => {
        await window.API.CheckForUpdatesOnClient(UUID);
        ShowExecutionToastIfActive();
      },
    });
  }

  // Only when FOG is up, this client is linked, and some task type is allowed.
  if (Fog.Available && Fog.LinkedID && Fog.TaskTypes.length) {
    Rows.push({
      Kind: 'action',
      Title: 'Schedule FOG Task',
      Class: 'text-info',
      Icon: 'bi-hdd-network',
      IconColour: '#3498db',
      Run: async () => {
        const Host = LinkedFogHost();
        await OpenFogTaskModal(UUID, ClientLabel(Client), Host ? Host.ImageName : null);
      },
    });
  }

  // Replacing swaps an offline client's identity onto a device awaiting adoption.
  if (!Client.Online) {
    const Candidates = (Array.isArray(PendingAdoption) ? PendingAdoption : []).filter(
      (Device) => Device && Device.UUID && String(Device.UUID) !== UUID
    );
    if (Candidates.length) {
      Rows.push({
        Kind: 'action',
        Title: 'Replace Client',
        Class: 'text-warning',
        Icon: 'bi-arrow-left-right',
        IconColour: '#e67e22',
        Run: async () => OpenClientReplacementModal(Client),
      });
    }
  }
  return Rows;
}

export async function RenderActions(): Promise<void> {
  if (!Mounted) return;
  const Token = MountToken;
  const { UUID, Client, Fog, Integrated } = Mounted;

  let Options: ContextMenuOption[] = [];
  try {
    // Imported lazily: the menu builder pulls in ./settings and the audio stack.
    const { BuildContextMenuOptions } = await import('./context-menu-options');
    Options = await BuildContextMenuOptions([UUID], {
      IncludeSelectionRows: false,
      IncludeTerminalRow: false,
    });
  } catch (err) {
    HandleNonFatalError('ClientInfoEdit:BuildActions', err);
  }
  if (Token !== MountToken || !Mounted) return;

  ActionRows = ToActionRows(Options);
  ManageRows = BuildManageRows(Client, Fog, Integrated);

  // Redrawn only when something visible changed: the refresh runs every few
  // seconds, and replacing the buttons under the pointer would eat clicks.
  const Signature = JSON.stringify([
    Editing,
    Busy,
    ActionRows.map((Row) => [
      Row.Kind,
      Row.Title,
      Row.Class,
      Row.Icon,
      Row.IconColour,
      Row.Disabled,
    ]),
    ManageRows.map((Row) => Row.Title),
  ]);
  if (Signature === ActionsSignature) return;
  ActionsSignature = Signature;

  const Disabled = !Editing || Busy ? 'disabled' : '';
  const Button = (Row: ActionRow, Ref: string) =>
    Row.Kind === 'divider'
      ? '<div class="client-info-action-divider" role="separator"></div>'
      : `<button type="button" class="client-info-action ${Safe(Row.Class || '')}" data-client-action="${Ref}" ${Row.Disabled ? `disabled title="${Safe(Row.Disabled)}"` : Disabled}>
          <i class="bi ${Safe(Row.Icon || 'bi-lightning')}" style="color: ${Safe(Row.IconColour || 'inherit')}" aria-hidden="true"></i>
          <span>${Safe(Row.Title || '')}</span>
        </button>`;

  const ActionsHtml = ActionRows.length
    ? ActionRows.map((Row, Index) => Button(Row, `run:${Index}`)).join('')
    : '<div class="mac-address-empty">No actions are available for this client.</div>';

  $('#CLIENT_INFO_ACTIONS').html(`
    <div class="rounded-3 p-2 bg-ghost-light"><h6 class="mb-0">Actions</h6></div>
    <div class="client-info-action-list">${ActionsHtml}</div>
    <div class="rounded-3 p-2 bg-ghost-light"><h6 class="mb-0">Manage</h6></div>
    <div class="client-info-action-list">
      ${ManageRows.map((Row, Index) => Button(Row, `manage:${Index}`)).join('')}
    </div>
    <button type="button" class="btn btn-delete" id="CLIENT_INFO_DELETE" ${Disabled}>Delete Client</button>
  `);
  $('#CLIENT_INFO_DELETE')
    .off('click')
    .on('click', () => void DeleteClient());
}

async function RunAction(Row: ActionRow): Promise<void> {
  if (!Row.Run || Busy || !Mounted || !Editing) return;
  setBusy(true);
  await RenderActions();
  try {
    await Row.Run();
  } catch (err) {
    HandleNonFatalError('ClientInfoEdit:RunAction', err);
  } finally {
    setBusy(false);
    // Identify flips to Stop Identifying, and so on.
    await ReloadClient();
    await RenderActions();
  }
}

async function DeleteClient(): Promise<void> {
  if (!Mounted || !Editing) return;
  const { UUID, Client } = Mounted;
  const Label = Client.Nickname || Client.Hostname || 'this client';
  // Confirmed over the open modal, so Cancel leaves the operator where they were.
  const Confirmed = await ConfirmationDialog(
    `Delete ${Label}? It will need to be adopted again to come back.`,
    { ConfirmLabel: 'Delete Client' }
  );
  if (!Confirmed) return;
  const [Err] = ((await window.API.UnadoptClient(UUID)) || []) as [unknown, unknown];
  if (Err) {
    await Notify(`Failed to delete client: ${Err}`, 'error');
    return;
  }
  await CloseAllModals();
  await Notify(`Deleted ${Label}.`, 'success');
}
