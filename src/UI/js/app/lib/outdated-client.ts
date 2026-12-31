// What an outdated client can be done with, and what its window says: pure, so
// it can be tested without the window (../client-info-outdated draws it).
//
// Two ways to update one. Asked to check for updates it downloads the newest
// release itself, over its own internet connection; from the Update Manager it
// is sent a release this server downloaded. Both restart it, so both are for
// Edit mode only, like every other client action in the window.
import type { ClientView } from '@showtrak/protocol';
import { IsManualUpdatePlatform } from '../../../../common/client-platform';
import { MINIMUM_CLIENT_VERSION_LABEL } from '../../../../common/client-support';
import { IsVersionAtLeast } from '../../../../common/client-version';

/** ShowTrak Client 3.1.1 was the first that could be asked to check for updates. */
const FIRST_REMOTE_CHECK = [3, 1, 1];
/** And 3.4.0 the first that could be sent one. */
const FIRST_SENT_UPDATE = [3, 4, 0];

type UpdatableClient = Pick<ClientView, 'Online' | 'OperatingSystem' | 'Version'>;

const OFFLINE = 'This client is offline. It can be updated once it is back.';
const SHOW_MODE = 'Switch to Edit mode to update this client.';
const BY_HAND = 'This client has to be updated on its own machine.';

function UpdateBlock(
  Client: UpdatableClient,
  AppMode: string,
  First: readonly number[]
): string | null {
  if (IsManualUpdatePlatform(Client.OperatingSystem) || !IsVersionAtLeast(Client.Version, First)) {
    return BY_HAND;
  }
  if (!Client.Online) return OFFLINE;
  return AppMode === 'EDIT' ? null : SHOW_MODE;
}

/** Why a client cannot be asked to check for updates right now, or null when it can. */
export function GetUpdateCheckBlock(Client: UpdatableClient, AppMode: string): string | null {
  return UpdateBlock(Client, AppMode, FIRST_REMOTE_CHECK);
}

/** The same for sending it an update from this server. */
export function GetSentUpdateBlock(Client: UpdatableClient, AppMode: string): string | null {
  return UpdateBlock(Client, AppMode, FIRST_SENT_UPDATE);
}

export interface OutdatedClientPanel {
  Name: string;
  Version: string;
  Needs: string;
  /** Null when it can be done; otherwise the button is greyed out. */
  CheckBlock: string | null;
  SendBlock: string | null;
  /** The one thing in the way, said once under the buttons. */
  Hint: string | null;
}

/** What an outdated client's window shows. */
export function DescribeOutdatedClient(
  Client: UpdatableClient & Pick<ClientView, 'UUID' | 'Nickname' | 'Hostname'>,
  { AppMode, CanUpdate }: { AppMode: string; CanUpdate: boolean }
): OutdatedClientPanel {
  const InBrowser = 'Update this client from ShowTrak Server.';
  const CheckBlock = CanUpdate ? GetUpdateCheckBlock(Client, AppMode) : InBrowser;
  const SendBlock = CanUpdate ? GetSentUpdateBlock(Client, AppMode) : InBrowser;
  return {
    Name: String(Client.Nickname || Client.Hostname || Client.UUID),
    Version: String(Client.Version || ''),
    Needs: MINIMUM_CLIENT_VERSION_LABEL,
    CheckBlock,
    SendBlock,
    Hint: CheckBlock || null,
  };
}
