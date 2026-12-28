// What the SDK namespace (./sdk-namespace) pushes: the allowlisted renderer
// channels, projected for the SDK wire (some to paired devices only), and every
// batched client change as a ClientUpdated.
import { EmitToSockets } from './push-fanout';
import { RegisterClientPushSink } from './client-push';
import type {
  AssertTrue,
  ChannelListCheck,
  GroupView,
  SdkDeviceOnlyPushChannel,
  SdkPushChannel,
} from '@showtrak/protocol';
import {
  ToPublicClient,
  ToPublicGroup,
  ToPublicMonitor,
  ToPublicDummy,
  ToPublicFreeKiosk,
} from './serializers';
import { RegisterRendererSink } from '../../main/renderer-bus';
import { ToPublicSettings } from '../RemoteAccess';
import { MaskSecrets } from '../RemoteAccess/stored-secrets';
import type { SdkNamespace, SdkSocket } from './sdk-namespace-handshake';

type PublicClientInput = Parameters<typeof ToPublicClient>[0];
type PublicMonitorInput = Parameters<typeof ToPublicMonitor>[0];
type PublicDummyInput = Parameters<typeof ToPublicDummy>[0];
type PublicFreeKioskInput = Parameters<typeof ToPublicFreeKiosk>[0];

// Channels forwarded to every connected SDK socket (raw PushToRenderers names).
// Monitors and dummies ride their own list/update channels (as the Web UI does);
// the SDK projects each entity into a client-shaped view so integrations treat
// clients, monitors and dummies uniformly. Exactly the protocol's SdkPushChannel
// (checked below), so a push cannot be forwarded without being declared there.
const SDK_PUSH_CHANNELS = [
  'SetFullClientList',
  'ClientUpdated',
  'SetFullMonitoringTargetList',
  'MonitoringTargetUpdated',
  'SetFullDummyClientList',
  'DummyClientUpdated',
  'SetFullFreeKioskTerminalList',
  'FreeKioskTerminalUpdated',
  'SetScriptList',
  'SetTagList',
  'ModeUpdated',
  'AlertActionsUpdated',
  'UpdateScriptExecutions',
  'Notify',
  // Management screens need more than a status grid does. These carry the state
  // a device editing the workspace has to see change under it: pending
  // adoptions appearing, an alert rule being edited at the desk, a USB device
  // plugged into a machine someone is standing at.
  'SetDevicesPendingAdoption',
  'SetFullAlertRuleList',
  'USBDeviceAdded',
  'USBDeviceRemoved',
  'SetOSCList',
  // What the Web UI's alerts tray, sounds and editors live on, so ShowTrak Remote
  // can offer the same: a fired alert and its sound, a changed favourite or audio
  // asset, a new audit log line. None carries a secret.
  'CreateShowTrakAlert',
  'PlaySound',
  'PlayCustomAudio',
  'AudioAssetsUpdated',
  'SetFullMonitoringActionFavouriteList',
  'AuditLogAppended',
  // Settings ONLY as the Web UI gets them: reduced to the public display keys
  // (TransformSdkPush), never the list as it is broadcast.
  'UpdateSettings',
  // Deliberately still excluded, matching the Web UI: desktop-only channels
  // (menu actions, show-file, fullscreen, native/app updates, network discovery)
  // and ANYTHING carrying settings: settings hold the SDK API key and the
  // workspace PIN, so a surface that could read them could mint its own access.
] as const;
type _SdkPushChannelsMatch = AssertTrue<ChannelListCheck<SdkPushChannel, typeof SDK_PUSH_CHANNELS>>;
const SDK_PUSH_ALLOWLIST = new Set<string>(SDK_PUSH_CHANNELS);

// Allowlisted channels that only a paired device (ShowTrak Remote) is sent.
// They feed management screens and the alert tray's sounds; an integration
// holding an API key never reads them, and some are heavy: PlayCustomAudio
// carries a whole audio file, AuditLogAppended fires on every edit. Sending them
// to every Companion connection would cost each one bandwidth for nothing.
//
// No API-key consumer depends on them: SDK releases before 1.7 do not listen
// for any of them, and from 1.7 on they are documented as device-only. The
// show-time state an integration does read (clients, tags, scripts, mode,
// executions, alerts raised, pending adoption) stays on the shared push.
// Exactly the protocol's SdkDeviceOnlyPushChannel (checked below).
const SDK_DEVICE_ONLY_CHANNELS = [
  'SetFullAlertRuleList',
  'USBDeviceAdded',
  'USBDeviceRemoved',
  'SetOSCList',
  'PlaySound',
  'PlayCustomAudio',
  'AudioAssetsUpdated',
  'SetFullMonitoringActionFavouriteList',
  'AuditLogAppended',
  'UpdateSettings',
] as const;
type _SdkDeviceOnlyChannelsMatch = AssertTrue<
  ChannelListCheck<SdkDeviceOnlyPushChannel, typeof SDK_DEVICE_ONLY_CHANNELS>
>;
const SDK_DEVICE_ONLY_PUSH = new Set<string>(SDK_DEVICE_ONLY_CHANNELS);

// Serialize a push payload for the SDK wire (same client projection the Web UI
// and desktop consume). Monitor/dummy channels are projected to the client shape.
function TransformSdkPush(channel: string, args: unknown[]): unknown[] {
  switch (channel) {
    case 'UpdateSettings':
      // The broadcast carries every setting, the SDK API key and the workspace PIN
      // among them. A remote surface gets the public display keys and nothing else.
      return [ToPublicSettings(args[0] as unknown[]), []];
    case 'SetFullClientList':
      return [
        ((args[0] as PublicClientInput[]) || []).map(ToPublicClient),
        ((args[1] as GroupView[]) || []).map(ToPublicGroup),
      ];
    case 'ClientUpdated':
      return [ToPublicClient(args[0] as PublicClientInput)];
    case 'SetFullMonitoringTargetList':
      return [((args[0] as PublicMonitorInput[]) || []).map(ToPublicMonitor)];
    case 'MonitoringTargetUpdated':
      return [ToPublicMonitor(args[0] as PublicMonitorInput)];
    case 'SetFullDummyClientList':
      return [((args[0] as PublicDummyInput[]) || []).map(ToPublicDummy)];
    case 'DummyClientUpdated':
      return [ToPublicDummy(args[0] as PublicDummyInput)];
    case 'SetFullFreeKioskTerminalList':
      return [((args[0] as PublicFreeKioskInput[]) || []).map(ToPublicFreeKiosk)];
    case 'FreeKioskTerminalUpdated':
      return [ToPublicFreeKiosk(args[0] as PublicFreeKioskInput)];
    case 'SetFullAlertRuleList':
      return [MaskSecrets(channel, args[0])];
    default:
      return args;
  }
}

function ConnectedSockets(sdk: SdkNamespace): SdkSocket[] {
  return sdk.sockets && typeof sdk.sockets.values === 'function'
    ? Array.from(sdk.sockets.values())
    : [];
}

function RegisterSdkPushSinks(sdk: SdkNamespace): void {
  // Forward allowlisted pushes to every connected socket (all are authed; the
  // handshake middleware refuses unauthenticated connections).
  RegisterRendererSink((channel: string, ...args: unknown[]) => {
    if (!SDK_PUSH_ALLOWLIST.has(channel)) return;
    let Targets = ConnectedSockets(sdk);
    if (SDK_DEVICE_ONLY_PUSH.has(channel)) {
      Targets = Targets.filter((Socket) => Socket.AuthMode === 'device');
    }
    if (Targets.length === 0) return;
    let payload: unknown[];
    try {
      payload = TransformSdkPush(channel, args);
    } catch {
      return;
    }
    EmitToSockets(sdk, Targets, channel, payload);
  });

  // Client changes, batched (see ./client-push). The SDK contract is unchanged:
  // the same ClientUpdated event carrying the full public client. Only the
  // redundant states inside one flush interval are dropped; the latest is
  // always delivered, and its projection is shared with the Web UI.
  RegisterClientPushSink((Batch) => {
    const Targets = ConnectedSockets(sdk);
    if (Targets.length === 0) return;
    for (let Index = 0; Index < Batch.Clients.length; Index++) {
      EmitToSockets(sdk, Targets, 'ClientUpdated', [Batch.PublicOf(Index)]);
    }
  });
}

export { ConnectedSockets, RegisterSdkPushSinks, SDK_DEVICE_ONLY_PUSH, SDK_PUSH_ALLOWLIST };
