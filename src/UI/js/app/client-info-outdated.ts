// The view modal of an outdated client: which version it runs, which it needs,
// and the ways to update it. It takes the place of every tab, since nothing such
// a client reports is used (see src/common/client-support). The tabs come back by
// themselves once it is updated: every live push of the client runs this again.
import type { ClientView } from '@showtrak/protocol';
import { AppMode, Capabilities } from './state';
import { CloseAllModals } from './modals';
import { ConfirmationDialog, Notify, ShowExecutionToastIfActive } from './lib/toasts';
import { DescribeOutdatedClient, type OutdatedClientPanel } from './lib/outdated-client';
import { HandleNonFatalError, Safe } from './utils';

const MODAL_BODY = '#SHOWTRAK_CLIENT_INFO .modal-body';
const PANEL = '#CLIENT_INFO_OUTDATED';

let Shown: ClientView | null = null;
// What is drawn: the panel is drawn again for every push of the client, one a
// second, and replacing a button under the pointer would eat the click.
let Drawn = '';

function UpdateRow(
  Row: { ID: string; Label: string; Detail: string; Button: string },
  Block: string | null
): string {
  return `<div class="client-info-outdated-row">
    <div class="client-info-outdated-row-text">
      <div class="client-info-outdated-row-label">${Safe(Row.Label)}</div>
      <div class="client-info-outdated-row-detail">${Safe(Row.Detail)}</div>
    </div>
    <button type="button" class="btn btn-light" id="${Row.ID}" ${
      Block ? `disabled title="${Safe(Block)}"` : ''
    }>${Safe(Row.Button)}</button>
  </div>`;
}

function PanelHtml(Panel: OutdatedClientPanel, CanDelete: boolean): string {
  return `<div class="client-info-outdated-hero">
      <i class="bi bi-exclamation-triangle" aria-hidden="true"></i>
      <div>
        <div class="client-info-outdated-title">${Safe(Panel.Name)} is outdated</div>
        <div class="client-info-outdated-text">It runs ShowTrak Client ${Safe(Panel.Version)}. This server needs ${Safe(Panel.Needs)} or newer.</div>
      </div>
    </div>
    ${UpdateRow(
      {
        ID: 'CLIENT_INFO_OUTDATED_CHECK',
        Label: 'Over its own network',
        Detail: 'The client downloads the update from the internet.',
        Button: 'Check for Updates',
      },
      Panel.CheckBlock
    )}
    ${UpdateRow(
      {
        ID: 'CLIENT_INFO_OUTDATED_SEND',
        Label: 'From this server',
        Detail: 'For a client without an internet connection.',
        Button: 'Open Update Manager',
      },
      Panel.SendBlock
    )}
    ${Panel.Hint ? `<div class="client-info-outdated-hint">${Safe(Panel.Hint)}</div>` : ''}
    ${
      CanDelete
        ? '<button type="button" class="btn btn-delete" id="CLIENT_INFO_OUTDATED_DELETE">Delete Client</button>'
        : ''
    }`;
}

async function CheckForUpdates(): Promise<void> {
  if (!Shown) return;
  await window.API.CheckForUpdatesOnClient(Shown.UUID);
  ShowExecutionToastIfActive();
}

async function DeleteClient(): Promise<void> {
  if (!Shown) return;
  const { UUID } = Shown;
  const Label = Shown.Nickname || Shown.Hostname || 'this client';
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

async function OpenUpdateManager(): Promise<void> {
  // Imported when asked for: the Update Manager imports the client list.
  const { OpenUpdateManagerModal } = await import('./update-manager');
  await OpenUpdateManagerModal();
}

function Bind(ID: string, Run: () => Promise<void>): void {
  $(`#${ID}`).on('click', function () {
    $(this).prop('disabled', true);
    Run()
      .catch((err) => HandleNonFatalError('ClientInfo:Outdated', err))
      .finally(() => $(this).prop('disabled', false));
  });
}

/** Back to the ordinary window: the client was updated, or the modal closed. */
export function ClearClientInfoOutdated(): void {
  Shown = null;
  if (!Drawn) return;
  Drawn = '';
  $(MODAL_BODY).removeClass('is-outdated');
  $(PANEL).addClass('d-none').empty();
}

/**
 * Show an outdated client's panel in place of the tabs. Returns whether the
 * client is one: there is nothing else to draw for it then.
 */
export function RenderClientInfoOutdated(Client: ClientView): boolean {
  if (!Client.Outdated) {
    ClearClientInfoOutdated();
    return false;
  }
  Shown = Client;
  const Html = PanelHtml(
    DescribeOutdatedClient(Client, { AppMode, CanUpdate: !Capabilities.isWeb }),
    AppMode === 'EDIT' && Capabilities.canManageClients
  );
  if (Html === Drawn) return true;
  Drawn = Html;
  $(MODAL_BODY).addClass('is-outdated');
  $(PANEL).html(Html).removeClass('d-none');
  Bind('CLIENT_INFO_OUTDATED_CHECK', CheckForUpdates);
  Bind('CLIENT_INFO_OUTDATED_SEND', OpenUpdateManager);
  Bind('CLIENT_INFO_OUTDATED_DELETE', DeleteClient);
  return true;
}

/** Draw the open panel again after a switch between Show and Edit mode. */
export function RefreshClientInfoOutdated(): void {
  if (Shown) RenderClientInfoOutdated(Shown);
}
