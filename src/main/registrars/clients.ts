// IPC registrar: client lifecycle + per-client actions (get, update, critical
// entity marking, adopt/unadopt/replace, identify, wake-on-lan). Extracted
// verbatim from main.ts.

import { BuildSecureOffer, GetClientEncryptionMode } from '../../Modules/SecureTransport/policy';
import { CreateLogger } from '../../Modules/Logger';
import { RPC } from '../rpc';
import { createTupleHandler, validationErrorTuple } from '../ipc/create-handler';
import { UpdateFullClientList } from '../broadcast-bridge';
import { TriggerScriptDeployment } from '../deployment';
import type {
  CriticalUSBDevicePayloadResult,
  CriticalUSBNamePayloadResult,
  CriticalApplicationPayloadResult,
} from '../../Modules/IPCValidation';
import type {
  ClientSystemCheckKey,
  CriticalDisplayPayload,
  CriticalAudioDevicePayload,
  CriticalNetworkInterfacePayload,
  CriticalStorageVolumePayload,
  ClientSystemCheckPayload,
  AudioLevelRequest,
} from '@showtrak/protocol';
import { Manager as ClientManager } from '../../Modules/ClientManager';
import { Manager as AdoptionManager } from '../../Modules/AdoptionManager';
import { Manager as ServerManager } from '../../Modules/Server';
import { Manager as AlertsManager } from '../../Modules/AlertsManager';
import { Manager as IdentifyManager } from '../../Modules/IdentifyManager';
import { Manager as WOLManager } from '../../Modules/WOLManager';
import {
  IsWakeOnLanAllowed,
  WOL_DISABLED_MESSAGE,
  WOL_SETTING_KEY,
} from '../../Modules/WOLManager/policy';
import { Manager as ScriptExecutionManager } from '../../Modules/ScriptExecutionManager';
import { Manager as SettingsManager } from '../../Modules/SettingsManager';
import { Manager as IPCValidation } from '../../Modules/IPCValidation';
import { RecordAction } from '../../Modules/AuditLog/edits';
import { Entity, Line } from '../../Modules/AuditLog/message';
import { ClientDisplayName } from '../../Modules/AuditLog/status';
import { AuditStep } from '../../Modules/Shared/audit-names';

const Logger = CreateLogger('Main');

function register(): void {
  RPC.handle('GetClient', async (_Event: unknown, UUID: unknown) => {
    let ValidUUID: string;
    try {
      ValidUUID = IPCValidation.UUID(UUID);
    } catch {
      return null;
    }
    const [Err, Client] = await ClientManager.Get(ValidUUID);
    if (Err) return null;
    if (!Client) return null;
    return Client;
  });

  RPC.handle(
    'UpdateClient',
    createTupleHandler<[string, Record<string, unknown>], unknown>(
      (UUID: unknown, Data: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.ClientUpdatePayload(Data),
      ],
      (UUID: string, Data: Record<string, unknown>) => ClientManager.Update(UUID, Data)
    )
  );

  RPC.handle(
    'MarkClientUSBDeviceCritical',
    createTupleHandler<[string, CriticalUSBDevicePayloadResult], unknown>(
      (UUID: unknown, Device: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.CriticalUSBDevicePayload(Device),
      ],
      (UUID: string, Device: CriticalUSBDevicePayloadResult) =>
        ClientManager.MarkUSBDeviceCritical(UUID, Device)
    )
  );

  RPC.handle(
    'RemoveClientUSBDeviceCritical',
    createTupleHandler<[string, string], unknown>(
      (UUID: unknown, SerialNumber: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.USBSerialNumber(SerialNumber),
      ],
      (UUID: string, SerialNumber: string) =>
        ClientManager.RemoveUSBDeviceCritical(UUID, SerialNumber)
    )
  );

  RPC.handle(
    'MarkClientUSBNameCritical',
    createTupleHandler<[string, CriticalUSBNamePayloadResult], unknown>(
      (UUID: unknown, Device: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.CriticalUSBNamePayload(Device),
      ],
      (UUID: string, Device: CriticalUSBNamePayloadResult) =>
        ClientManager.MarkUSBNameCritical(UUID, Device)
    )
  );

  RPC.handle(
    'RemoveClientUSBNameCritical',
    createTupleHandler<[string, CriticalUSBNamePayloadResult], unknown>(
      (UUID: unknown, Device: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.CriticalUSBNamePayload(Device),
      ],
      (UUID: string, Device: CriticalUSBNamePayloadResult) =>
        ClientManager.RemoveUSBNameCritical(UUID, Device)
    )
  );

  RPC.handle(
    'MarkClientApplicationCritical',
    createTupleHandler<[string, CriticalApplicationPayloadResult], unknown>(
      (UUID: unknown, Application: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.CriticalApplicationPayload(Application),
      ],
      (UUID: string, Application: CriticalApplicationPayloadResult) =>
        ClientManager.MarkApplicationCritical(UUID, Application)
    )
  );

  RPC.handle(
    'RemoveClientApplicationCritical',
    createTupleHandler<[string, string], unknown>(
      (UUID: unknown, ApplicationName: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.CriticalApplicationPayload({ Name: ApplicationName }).Name,
      ],
      (UUID: string, ApplicationName: string) =>
        ClientManager.RemoveApplicationCritical(UUID, ApplicationName)
    )
  );

  RPC.handle(
    'MarkClientDisplayCritical',
    createTupleHandler<[string, CriticalDisplayPayload], unknown>(
      (UUID: unknown, Display: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.CriticalDisplayPayload(Display),
      ],
      (UUID: string, Display: CriticalDisplayPayload) =>
        ClientManager.MarkDisplayCritical(UUID, Display)
    )
  );

  RPC.handle(
    'RemoveClientDisplayCritical',
    createTupleHandler<[string, string], unknown>(
      (UUID: unknown, DisplayID: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.DisplayID(DisplayID),
      ],
      (UUID: string, DisplayID: string) => ClientManager.RemoveDisplayCritical(UUID, DisplayID)
    )
  );

  RPC.handle(
    'MarkClientAudioDeviceCritical',
    createTupleHandler<[string, CriticalAudioDevicePayload], unknown>(
      (UUID: unknown, Device: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.CriticalAudioDevicePayload(Device),
      ],
      (UUID: string, Device: CriticalAudioDevicePayload) =>
        ClientManager.MarkAudioDeviceCritical(UUID, Device)
    )
  );

  RPC.handle(
    'RemoveClientAudioDeviceCritical',
    createTupleHandler<[string, string], unknown>(
      (UUID: unknown, EndpointID: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.AudioEndpointID(EndpointID),
      ],
      (UUID: string, EndpointID: string) =>
        ClientManager.RemoveAudioDeviceCritical(UUID, EndpointID)
    )
  );

  RPC.handle(
    'MarkClientNetworkInterfaceCritical',
    createTupleHandler<[string, CriticalNetworkInterfacePayload], unknown>(
      (UUID: unknown, Interface: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.CriticalNetworkInterfacePayload(Interface),
      ],
      (UUID: string, Interface: CriticalNetworkInterfacePayload) =>
        ClientManager.MarkNetworkInterfaceCritical(UUID, Interface)
    )
  );

  RPC.handle(
    'RemoveClientNetworkInterfaceCritical',
    createTupleHandler<[string, string], unknown>(
      (UUID: unknown, Name: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.NetworkInterfaceName(Name),
      ],
      (UUID: string, Name: string) => ClientManager.RemoveNetworkInterfaceCritical(UUID, Name)
    )
  );

  RPC.handle(
    'MarkClientStorageVolumeCritical',
    createTupleHandler<[string, CriticalStorageVolumePayload], unknown>(
      (UUID: unknown, Volume: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.CriticalStorageVolumePayload(Volume),
      ],
      (UUID: string, Volume: CriticalStorageVolumePayload) =>
        ClientManager.MarkStorageVolumeCritical(UUID, Volume)
    )
  );

  RPC.handle(
    'RemoveClientStorageVolumeCritical',
    createTupleHandler<[string, string], unknown>(
      (UUID: unknown, MountPoint: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.StorageMountPoint(MountPoint),
      ],
      (UUID: string, MountPoint: string) =>
        ClientManager.RemoveStorageVolumeCritical(UUID, MountPoint)
    )
  );

  RPC.handle(
    'MarkClientSystemCheck',
    createTupleHandler<[string, ClientSystemCheckPayload], unknown>(
      (UUID: unknown, Check: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.ClientSystemCheckPayload(Check),
      ],
      (UUID: string, Check: ClientSystemCheckPayload) => ClientManager.MarkSystemCheck(UUID, Check)
    )
  );

  RPC.handle(
    'RemoveClientSystemCheck',
    createTupleHandler<[string, ClientSystemCheckKey], unknown>(
      (UUID: unknown, Key: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.SystemCheckKey(Key),
      ],
      (UUID: string, Key: ClientSystemCheckKey) => ClientManager.RemoveSystemCheck(UUID, Key)
    )
  );

  // Change a live machine's audio level or mute. Not a management mutation: it
  // works in SHOW mode, and remote surfaces gate it with the script permission.
  RPC.handle(
    'SetClientAudioLevel',
    createTupleHandler<[string, AudioLevelRequest], boolean>(
      (UUID: unknown, Request: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.AudioLevelRequest(Request),
      ],
      (UUID: string, Request: AudioLevelRequest) => ServerManager.SetClientAudioLevel(UUID, Request)
    )
  );

  // Manually record an extra MAC for a client, for machines whose NIC the
  // server has never observed (never yet connected, or a card only used on a
  // network the server cannot see) but which still need waking.
  RPC.handle(
    'AddClientMacAddress',
    createTupleHandler<[string, string], boolean>(
      (UUID: unknown, MacAddress: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.MacAddress(MacAddress),
      ],
      (UUID: string, MacAddress: string) =>
        ClientManager.AddMacAddress(UUID, MacAddress, { Source: 'Manual' })
    )
  );

  // Forget a MAC. A still-live reported address returns on the client's next NIC
  // report by design; removal is for retiring addresses the machine no longer has.
  RPC.handle(
    'RemoveClientMacAddress',
    createTupleHandler<[string, string], boolean>(
      (UUID: unknown, MacAddress: unknown) => [
        IPCValidation.UUID(UUID),
        IPCValidation.MacAddress(MacAddress),
      ],
      (UUID: string, MacAddress: string) => ClientManager.RemoveMacAddress(UUID, MacAddress)
    )
  );

  // Start identify mode on a single client (adopted or pending adoption).
  // Rejected for integrated (SDK) clients which cannot render the overlay.
  RPC.handle(
    'IdentifyClient',
    createTupleHandler<[string], boolean>(
      (UUID: unknown) => IPCValidation.UUID(UUID),
      (UUID: string) => IdentifyManager.Identify(UUID)
    )
  );

  RPC.handle(
    'StopIdentifyingClient',
    createTupleHandler<[string], boolean>(
      (UUID: unknown) => IPCValidation.UUID(UUID),
      (UUID: string) => IdentifyManager.Stop(UUID)
    )
  );

  // Forget the key a client proves itself with, for one that was reset or
  // reinstalled and is now refused because encryption is required.
  RPC.handle(
    'ResetClientEncryptionKey',
    createTupleHandler<[string], boolean>(
      (UUID: unknown) => IPCValidation.UUID(UUID),
      (UUID: string) => ClientManager.ResetEncryptionKey(UUID)
    )
  );

  RPC.handle(
    'AdoptDevice',
    createTupleHandler<[string], boolean>(
      (UUID: unknown) => IPCValidation.UUID(UUID),
      async (UUID: string) => {
        Logger.log('Adopting device:', UUID);
        const [CreateErr] = await ClientManager.Create(UUID);
        if (CreateErr && CreateErr !== 'Client already exists') return [CreateErr, null];
        await AdoptionManager.SetState(UUID, 'Adopting');
        // With the server's certificate when client encryption is on, so the
        // client pins it as it is adopted (older clients ignore the payload).
        const Offer = BuildSecureOffer(await GetClientEncryptionMode(), false);
        await ServerManager.SendMessageByGroup(
          UUID,
          'Adopt',
          Offer ? { Secure: Offer } : undefined
        );
        await TriggerScriptDeployment([UUID], 'client-adopted');
        return [null, true];
      },
      { invalidFallback: false }
    )
  );

  RPC.handle(
    'UnadoptClient',
    createTupleHandler<[string], boolean>(
      (UUID: unknown) => IPCValidation.UUID(UUID),
      async (UUID: string) => {
        Logger.log('Unadopting device:', UUID);
        await ServerManager.SendMessageByGroup(UUID, 'Unadopt');
        const [DeleteErr] = await ClientManager.Delete(UUID);
        if (DeleteErr) return [DeleteErr, null];
        await UpdateFullClientList();
        return [null, true];
      },
      { invalidFallback: false }
    )
  );

  RPC.handle(
    'CreateUnassignedClients',
    createTupleHandler<[{ Name: string; Count: number }], unknown>(
      (Payload: unknown) => IPCValidation.UnassignedClientCreatePayload(Payload),
      async (Payload: { Name: string; Count: number }) => {
        // The renderer hides the entry point when the feature is off, but the
        // setting is re-read here because that is the only authoritative gate:
        // a stale or bypassed renderer must not be able to create slots. Fails
        // closed if the read throws.
        let Allowed = false;
        try {
          Allowed = !!(await SettingsManager.GetValue('SYSTEM_ALLOW_UNASSIGNED_CLIENTS'));
        } catch (error) {
          Logger.error('Failed to read unassigned client setting', error);
          return ['Failed to verify that unassigned clients are enabled', null];
        }
        if (!Allowed) return ['Unassigned clients are disabled', null];

        const [CreateErr, Created] = await ClientManager.CreateUnassigned(
          Payload.Name,
          Payload.Count
        );
        if (CreateErr) return [CreateErr, null];
        if (!Created) return ['Failed to create unassigned clients', null];

        await UpdateFullClientList();
        return [null, Created.length];
      },
      { invalidFallback: null }
    )
  );

  RPC.handle(
    'ReplaceClient',
    createTupleHandler<[string, string], boolean>(
      (CurrentUUID: unknown, ReplacementUUID: unknown) => [
        IPCValidation.UUID(CurrentUUID, 'CurrentUUID'),
        IPCValidation.UUID(ReplacementUUID, 'ReplacementUUID'),
      ],
      async (CurrentUUID: string, ReplacementUUID: string) => {
        if (CurrentUUID === ReplacementUUID) {
          return ['Replacement client must be different', null];
        }

        const Pending = AdoptionManager.GetClientsPendingAdoption();
        const ReplacementPending = Array.isArray(Pending)
          ? Pending.find(
              (Device: { UUID?: unknown } | null) =>
                String(Device && Device.UUID) === ReplacementUUID
            )
          : null;
        if (!ReplacementPending) {
          return ['Replacement device is no longer pending adoption', null];
        }

        const [ReplaceErr] = await ClientManager.ReplaceClient(CurrentUUID, ReplacementUUID);
        if (ReplaceErr) return [ReplaceErr, null];

        await AlertsManager.Reload();

        await AdoptionManager.SetState(ReplacementUUID, 'Adopting');
        await ServerManager.SendMessageByGroup(ReplacementUUID, 'Adopt');
        await TriggerScriptDeployment([ReplacementUUID], 'client-replaced');

        return [null, true];
      },
      { invalidFallback: false }
    )
  );

  RPC.handle('WakeOnLan', async (_Event: unknown, List: unknown) => {
    let Targets: string[];
    try {
      Targets = IPCValidation.UUIDList(List || [], 'WakeOnLan targets');
    } catch (error) {
      return validationErrorTuple(error);
    }
    // Every wake is sent from here: the desktop window, the Web UI, ShowTrak
    // Remote, the SDK's wol.* commands and the OSC and HTTP routes (through the
    // window) all end in this handler. Each of them hides or refuses Wake on
    // LAN when the preference is off, but this is the authoritative gate: a
    // surface that only hid the control, or a stale one, must not get a packet
    // sent by asking anyway. Nothing is queued either, so no task appears.
    if (!IsWakeOnLanAllowed(await SettingsManager.GetValue(WOL_SETTING_KEY))) {
      Logger.warn('WakeOnLan refused: Wake on LAN is turned off in ShowTrak Preferences');
      return [WOL_DISABLED_MESSAGE, null];
    }
    await ScriptExecutionManager.ClearSettled();
    const tasks = Targets.map(async (UUID: string) => {
      // Resolve the client and its eligibility BEFORE queueing anything so the
      // no-op cases below never create a task (and therefore never surface a UI
      // notification). Only clients we will actually wake get an entry.
      const [ClientErr, Client] = await ClientManager.Get(UUID);
      // The client vanished between validation and now; nothing to wake, and no
      // task was queued, so stay silent.
      if (ClientErr || !Client) return;
      // WOL isn't possible/needed here: no MAC on record (unsupported) or the
      // client is already online. Silently skip; don't spam with notifications.
      const MacAddresses = Client.GetWakeableMacAddresses();
      if (!MacAddresses.length || Client.Online) return;

      const RequestID = await ScriptExecutionManager.AddInternalTaskToQueue(UUID, 'Wake on LAN');
      // No RequestID means the task was never queued (the client vanished between
      // the check above and enqueue); there is nothing to complete.
      if (!RequestID) return;
      // A machine with several NICs can only be woken via whichever one the
      // server can actually reach, and we cannot know which that is, so wake all
      // of them. Sent sequentially rather than in parallel because each Wake
      // already floods every local interface with 20 packets.
      const Failures: string[] = [];
      for (const MacAddress of MacAddresses) {
        const [WOLErr] = await WOLManager.Wake(MacAddress);
        if (WOLErr) Failures.push(`${MacAddress}: ${WOLErr}`);
      }
      // Only a total failure is worth surfacing: if any address got a packet out,
      // the machine has been woken as well as we can manage, and a partial error
      // would just be noise (a retired NIC's MAC failing is expected).
      const WOLErr =
        Failures.length === MacAddresses.length
          ? Failures.join('; ') || 'Wake on LAN failed'
          : null;
      await ScriptExecutionManager.Complete(RequestID, WOLErr);
      await AuditStep(() =>
        RecordAction({
          EntityType: 'client',
          EntityID: UUID,
          EntityName: ClientDisplayName(Client),
          Summary: Line('Sent Wake-on-LAN to ', Entity(ClientDisplayName(Client))),
          Severity: WOLErr ? 'error' : 'info',
          Details: WOLErr ? [WOLErr] : [`${MacAddresses.length} MAC address(es)`],
        })
      );
    });
    await Promise.allSettled(tasks);
    return [null, true];
  });
}

export { register };
