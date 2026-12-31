// Client Info modal: OpenClientInfo (opens + live-refresh loop) and
// RenderClientInfoDetails (renders every tab/section). Read-only in Show mode;
// in Edit mode a ShowTrak Client is edited here too (client-info-edit.ts).
// Cross-references back into selection-init are call-time only (safe cycle).
import { Capabilities } from './state/capabilities';
import type { ClientView } from '@showtrak/protocol';
import { openModal } from './lib/modal';
import {
  AllClients,
  ClientInfoOpenUUID,
  ClientInfoRefreshTimer,
  FormatClientVersionLabel,
  IsIntegratedClientEntity,
  __clientInfoRefreshInFlight,
  setClientInfoOpenUUID,
  setClientInfoRefreshTimer,
  setMonitorHistoryModalContext,
  setMonitorHistorySeries,
  setMonitorHistoryTooltipHover,
  set__clientInfoRefreshInFlight,
} from './state';
import { HandleNonFatalError } from './utils';
import { GetClientConnectionDisplayText, GetClientStatusDisplayText } from './client-list';
import {
  CanAcceptClientKeyChange,
  GetClientDuplicateIdentityText,
  GetClientElevationDisplay,
  GetClientKeyChangeText,
  GetClientNewKeyText,
} from './lib/client-list-layout';
import {
  HideStatusTimelineTooltip,
  LoadHistorySamplesForContext,
  RenderMonitoringHistoryModal,
} from './monitoring';
import { CloseAllModals } from './modals';
import { Notify } from './selection-init';
import { ClearClientInfoOutdated, RenderClientInfoOutdated } from './client-info-outdated';
import {
  BindClientInfoAudioHandlers,
  ClearClientInfoAudio,
  RenderClientInfoAudio,
} from './client-info-audio';
import {
  BindClientInfoUSBHandlers,
  ClearClientInfoUSB,
  RenderClientInfoUSB,
} from './client-info-usb';
import {
  BindClientInfoDisplayHandlers,
  ClearClientInfoDisplays,
  RenderClientInfoDisplays,
} from './client-info-displays';
import {
  BindClientInfoNetworkHandlers,
  ClearClientInfoNetwork,
  RenderClientInfoNetwork,
} from './client-info-network';
import {
  BindClientInfoStorageHandlers,
  ClearClientInfoStorage,
  RenderClientInfoStorage,
} from './client-info-storage';
import {
  ResetClientInfoTab,
  SelectClientInfoTab,
  SetClientInfoAlarmTabs,
  SetClientInfoKind,
} from './client-info-nav';
import { ClientAlarmTabs } from './lib/client-info-alarms';
import type { ClientInfoTabKey } from './lib/client-info-tabs';
import { MountClientInfoEditor, RefreshClientInfoEditor } from './client-info-edit';
import { RenderClientInfoTerminal } from './client-info-terminal';
import { RenderClientInfoFiles } from './client-info-files';
import { RenderClientInfoRemoteDesktop } from './client-info-remote-desktop';
import {
  BindClientInfoSystemHandlers,
  ClearClientInfoSystem,
  RenderClientInfoSystem,
} from './client-info-health';
import {
  BindClientInfoApplicationHandlers,
  ClearClientInfoApplications,
  RenderClientInfoApplications,
} from './client-info-applications';
import {
  BindClientInfoServiceHandlers,
  ClearClientInfoServices,
  RenderClientInfoServices,
} from './client-info-services';

/** Open a client's view modal, optionally on a given tab (the tile cog opens Info). */
export async function OpenClientInfo(UUID: string, Options: { Tab?: ClientInfoTabKey } = {}) {
  try {
    await CloseAllModals();
  } catch (err) {
    HandleNonFatalError('SelectionInit:NonFatal', err);
  }
  let Client = null;
  try {
    Client = await window.API.GetClient(UUID);
  } catch (e) {
    console.error('Failed to fetch client', e);
  }
  if (!Client) return Notify('Client not found.', 'error');

  const { Hostname, IP } = Client;

  // Slug, nickname, group and the other editable fields are filled by the
  // editor layer (MountClientInfoEditor) in whichever mode applies.
  $('#CLIENT_INFO_HOSTNAME').val(Hostname || '');
  $('#CLIENT_INFO_IP').val(IP || 'Unknown IP');
  $('#CLIENT_INFO_UUID').val(UUID);
  $('#CLIENT_INFO_VERSION').val(FormatClientVersionLabel(Client));
  $('#CLIENT_INFO_STATUS').val(GetClientStatusDisplayText(Client));

  ResetClientInfoTab();
  RenderClientInfoDetails(Client);

  // Drive the shared status-timeline graph (same modal used by monitoring
  // targets and dummy clients) for this client.
  setMonitorHistoryModalContext({ type: 'client', id: UUID });
  setMonitorHistorySeries([]);
  setMonitorHistoryTooltipHover(null);
  await Promise.all([
    MountClientInfoEditor(Client).catch((err) =>
      HandleNonFatalError('OpenClientInfo:MountEditor', err)
    ),
    LoadHistorySamplesForContext({ Force: true }).catch((err) =>
      HandleNonFatalError('OpenClientInfo:LoadHistory', err)
    ),
  ]);
  RenderMonitoringHistoryModal();
  if (Options.Tab) SelectClientInfoTab(Options.Tab);

  const RefreshOpenClient = async () => {
    if (!ClientInfoOpenUUID) return;
    const Fresh = await window.API.GetClient(ClientInfoOpenUUID);
    if (Fresh) {
      $('#CLIENT_INFO_STATUS').val(GetClientStatusDisplayText(Fresh));
      RenderClientInfoDetails(Fresh);
    }
  };
  BindClientInfoUSBHandlers(() => ClientInfoOpenUUID, RefreshOpenClient, Notify);
  BindClientInfoDisplayHandlers(() => ClientInfoOpenUUID, RefreshOpenClient, Notify);
  BindClientInfoAudioHandlers(() => ClientInfoOpenUUID, RefreshOpenClient, Notify);
  BindClientInfoNetworkHandlers(() => ClientInfoOpenUUID, RefreshOpenClient, Notify);
  BindClientInfoStorageHandlers(() => ClientInfoOpenUUID, RefreshOpenClient, Notify);
  BindClientInfoSystemHandlers(() => ClientInfoOpenUUID, RefreshOpenClient, Notify);

  BindClientInfoApplicationHandlers(() => ClientInfoOpenUUID, RefreshOpenClient, Notify);
  BindClientInfoServiceHandlers(() => ClientInfoOpenUUID, RefreshOpenClient, Notify);

  $('#CLIENT_INFO_RESET_KEY')
    .off('click.clientinfo')
    .on('click.clientinfo', async () => {
      const Target = ClientInfoOpenUUID;
      if (!Target) return;
      const [Err] = ((await window.API.ResetClientEncryptionKey(Target)) || []) as [
        unknown,
        unknown,
      ];
      if (Err) {
        await Notify(`Failed to reset the encryption key: ${Err}`, 'error');
        return;
      }
      await Notify('Encryption key reset. The client will reconnect with a new one.', 'success');
      await RefreshOpenClient();
    });

  const DismissNewKey = async (Target: string | null) => {
    const [Err] = await window.API.DismissNewClientKey(Target);
    if (Err) await Notify(`Failed to dismiss the new encryption key: ${Err}`, 'error');
    await RefreshOpenClient();
  };
  $('#CLIENT_INFO_NEW_KEY_DISMISS')
    .off('click.clientinfo')
    .on('click.clientinfo', () => ClientInfoOpenUUID && DismissNewKey(ClientInfoOpenUUID));
  $('#CLIENT_INFO_NEW_KEY_DISMISS_ALL')
    .off('click.clientinfo')
    .on('click.clientinfo', () => DismissNewKey(null));

  // mark modal as open for this UUID and clear when hidden
  setClientInfoOpenUUID(UUID);
  try {
    const $modal = $('#SHOWTRAK_CLIENT_INFO');
    $modal.off('hidden.bs.modal.clientinfo').on('hidden.bs.modal.clientinfo', function () {
      setClientInfoOpenUUID(null);
      ClearClientInfoOutdated();
      if (ClientInfoRefreshTimer) {
        clearInterval(ClientInfoRefreshTimer);
        setClientInfoRefreshTimer(null);
      }
      set__clientInfoRefreshInFlight(false);

      // Shared status-timeline modal state teardown.
      setMonitorHistoryModalContext(null);
      setMonitorHistorySeries([]);
      setMonitorHistoryTooltipHover(null);
      HideStatusTimelineTooltip();

      // Dispose all popovers to prevent stuck state
      try {
        const popovers = document.querySelectorAll('[data-bs-toggle="popover"]');
        for (const el of popovers) {
          const instance = bootstrap.Popover.getInstance(el);
          if (instance) instance.dispose();
        }
      } catch (e) {
        // ignore popover cleanup errors
      }
    });
  } catch (err) {
    HandleNonFatalError('SelectionInit:NonFatal', err);
  }

  openModal('SHOWTRAK_CLIENT_INFO');

  // Start periodic refresh as a safety net in case events are missed
  try {
    if (ClientInfoRefreshTimer) {
      clearInterval(ClientInfoRefreshTimer);
      setClientInfoRefreshTimer(null);
    }
    setClientInfoRefreshTimer(
      setInterval(async () => {
        if (!ClientInfoOpenUUID) return;
        if (__clientInfoRefreshInFlight) return;
        set__clientInfoRefreshInFlight(true);
        try {
          const fresh = await window.API.GetClient(ClientInfoOpenUUID);
          if (fresh) RenderClientInfoDetails(fresh);
        } catch (err) {
          HandleNonFatalError('SelectionInit:NonFatal', err);
        }
        set__clientInfoRefreshInFlight(false);
      }, 4000)
    );
  } catch (err) {
    HandleNonFatalError('SelectionInit:NonFatal', err);
  }
}

// The notice about a client's new encryption key, with what dismisses it.
function RenderNewKeyNotice(Client: ClientView): void {
  const Text = GetClientNewKeyText(Client);
  $('#CLIENT_INFO_NEW_KEY_TEXT').text(Text || '');
  $('#CLIENT_INFO_NEW_KEY').toggleClass('d-none', !Text);
  // Dismissed in the server's own window only, like Reset Encryption Key.
  $('#CLIENT_INFO_NEW_KEY_ACTIONS').toggleClass('d-none', !!Capabilities.isWeb);
  // Switching to Required can give every client a new key at once.
  $('#CLIENT_INFO_NEW_KEY_DISMISS_ALL').toggleClass(
    'd-none',
    AllClients.filter((Each) => GetClientNewKeyText(Each)).length < 2
  );
}

// The tabs that are live on the client. None may keep the others, or the rest
// of the dialog, from being drawn.
function RenderLiveSessions(Client: ClientView): void {
  try {
    RenderClientInfoTerminal(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:Terminal', err);
  }

  try {
    RenderClientInfoRemoteDesktop(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:RemoteDesktop', err);
  }

  try {
    RenderClientInfoFiles(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:Files', err);
  }
}

// What an SDK client has none of: it reports no hardware and no operating system.
const CLIENT_ONLY_SECTIONS = [
  '#CLIENT_INFO_USB_SECTION',
  '#CLIENT_INFO_DISPLAYS_SECTION',
  '#CLIENT_INFO_AUDIO_INPUTS_SECTION',
  '#CLIENT_INFO_AUDIO_OUTPUTS_SECTION',
  '#CLIENT_INFO_NETWORK_V4_SECTION',
  '#CLIENT_INFO_NETWORK_V6_SECTION',
  '#CLIENT_INFO_STORAGE_SECTION',
  '#CLIENT_INFO_RUNNING_APPS_SECTION',
  '#CLIENT_INFO_SERVICES_SECTION',
  '#CLIENT_INFO_POWER_SECTION',
  '#CLIENT_INFO_TEMPERATURE_SECTION',
  '#CLIENT_INFO_SYSTEM_SECTION',
].join(', ');

export function RenderClientInfoDetails(Client: ClientView) {
  if (RenderClientInfoOutdated(Client)) return;

  const IsIntegrated = IsIntegratedClientEntity(Client);

  try {
    $(CLIENT_ONLY_SECTIONS).toggleClass('d-none', IsIntegrated);
    SetClientInfoKind(IsIntegrated ? 'integrated' : 'client');
    SetClientInfoAlarmTabs(ClientAlarmTabs(Client));
  } catch (err) {
    HandleNonFatalError('SelectionInit:NonFatal', err);
  }

  try {
    $('#CLIENT_INFO_OPERATING_SYSTEM').val(
      (Client && Client.OperatingSystem ? String(Client.OperatingSystem) : '') || ''
    );
  } catch (err) {
    HandleNonFatalError('SelectionInit:NonFatal', err);
  }

  try {
    $('#CLIENT_INFO_STATUS').val(GetClientStatusDisplayText(Client));
    // The refusal wording is longer than the field: the tooltip carries all of it.
    const ConnectionText = GetClientConnectionDisplayText(Client);
    // A client refusing this server has nothing to press here: the tooltip
    // says what does put it right.
    const ConnectionHelp =
      Client.EncryptionBlock === 'certificate'
        ? `${ConnectionText}. If this machine replaced the old server, import the old server's identity (Show File and Folders > Import Server Identity). Otherwise factory reset the client at its own machine.`
        : ConnectionText;
    $('#CLIENT_INFO_CONNECTION').val(ConnectionText).attr('title', ConnectionHelp);
    const Elevation = GetClientElevationDisplay(Client);
    $('#CLIENT_INFO_ELEVATION').val(Elevation.Text).attr('title', Elevation.Title);
    $('#CLIENT_INFO_ELEVATION_WRAPPER').toggleClass('d-none', !!Client.Integrated);
    const Duplicate = GetClientDuplicateIdentityText(Client);
    $('#CLIENT_INFO_DUPLICATE_IDENTITY_TEXT').text(Duplicate || '');
    $('#CLIENT_INFO_DUPLICATE_IDENTITY').toggleClass('d-none', !Duplicate);
    const KeyChange = GetClientKeyChangeText(Client, !Capabilities.isWeb);
    $('#CLIENT_INFO_KEY_CHANGE_TEXT').text(KeyChange || '');
    $('#CLIENT_INFO_KEY_CHANGE').toggleClass('d-none', !KeyChange);
    RenderNewKeyNotice(Client);
    // Only a key that differs from the one on record has something to reset: a
    // client refused for it, or one let in without its Live Terminal and
    // administrator scripts. And only on the server itself: a browser is not
    // allowed to (see Modules/RemoteAccess).
    $('#CLIENT_INFO_RESET_KEY').toggleClass(
      'd-none',
      !!Capabilities.isWeb ||
        (Client.EncryptionBlock !== 'key' && !CanAcceptClientKeyChange(Client))
    );
  } catch (err) {
    HandleNonFatalError('SelectionInit:NonFatal', err);
  }

  RenderLiveSessions(Client);

  // Info, Variables, Wake on LAN and Actions: read-only parts follow the live
  // client; fields being edited are left alone.
  try {
    RefreshClientInfoEditor(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:RefreshEditor', err);
  }

  if (IsIntegrated) {
    try {
      ClearClientInfoSystem();
      ClearClientInfoUSB();
      ClearClientInfoDisplays();
      ClearClientInfoAudio();
      ClearClientInfoApplications();
      ClearClientInfoServices();
      ClearClientInfoNetwork();
      ClearClientInfoStorage();
    } catch (err) {
      HandleNonFatalError('SelectionInit:NonFatal', err);
    }
    return;
  }

  // USB devices
  try {
    RenderClientInfoUSB(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:RenderUSB', err);
  }

  // Displays
  try {
    RenderClientInfoDisplays(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:RenderDisplays', err);
  }

  // Audio endpoints
  try {
    RenderClientInfoAudio(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:RenderAudio', err);
  }

  // System checks: CPU, memory and uptime (Usage tab), power and thermal.
  try {
    RenderClientInfoSystem(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:RenderSystem', err);
  }

  // Running applications
  try {
    RenderClientInfoApplications(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:RenderApplications', err);
  }

  // Background services
  try {
    RenderClientInfoServices(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:RenderServices', err);
  }

  // Network Interfaces
  try {
    RenderClientInfoNetwork(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:RenderNetwork', err);
  }

  // Storage volumes
  try {
    RenderClientInfoStorage(Client);
  } catch (err) {
    HandleNonFatalError('ClientInfo:RenderStorage', err);
  }
}
