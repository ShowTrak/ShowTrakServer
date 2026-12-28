// SDK control API (`/sdk`) Socket.IO namespace.
//
// The external-integration surface: the ShowTrak Server SDK (and anything built
// on it: the Companion module, the ShowTrak Remote app) connects here to drive
// the instance in real time and receive live status pushes. Supports multiple
// concurrent clients natively (Socket.IO fan-out).
//
// Two mechanisms, mirroring the Web UI namespace but purpose-built and simpler:
//   1. PUSH: one renderer sink (shared RendererBus) forwards an allowlist of
//      state channels to every connected socket, serialized for the wire.
//   2. COMMAND: a single `command` event dispatches to the transport-agnostic
//      ControlService once the handshake has authenticated.
//   3. RPC: a single `rpc` event dispatches to the SAME shared IPC handlers the
//      desktop uses, behind the SAME capability model as the Web UI (see
//      ../RemoteAccess). Deny by default, and available to PAIRED DEVICES ONLY.
//
// Auth is REQUIRED, and comes in two flavours that are NOT interchangeable:
//
//   API key:     a 48-hex secret, auto-generated on first boot, presented on
//                every handshake. This is how integrations connect. It is copied
//                into a config file by hand, so it is long and never typed.
//
//   Device token: issued when a ShowTrak Remote device pairs (with the
//                workspace PIN, a scanned pairing code, or nothing when PIN
//                protection is off) and kept with this installation.
//                Revocable per device from Settings.
//
// The distinction matters beyond bookkeeping: a device session is stamped with
// AuthMode 'device', which is what the management bridge will gate on. An API key
// must never inherit privileges its holder did not ask for; a Companion install
// wants to fire cues, not delete groups.
//
// No key configured / disabled feature / wrong credential → refused at the
// handshake. Every branch that reaches next() without an error hands out control
// of a live show, so there is no default-allow path.
//
// This file wires the namespace and hydrates each session. The handshake gate
// and the credentials it checks are in ./sdk-namespace-handshake, the pushes in
// ./sdk-namespace-push, and what a connected socket can send (the command map,
// the rpc bridge, live levels) in ./sdk-namespace-handlers.

import type { AlertRuleView } from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as SettingsManager } from '../SettingsManager';
import { Manager as ClientManager } from '../ClientManager';
import { Manager as GroupManager } from '../GroupManager';
import { Manager as TagManager } from '../TagManager';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as ScriptWhitelistManager } from '../ScriptWhitelistManager';
import { Manager as ModeManager } from '../ModeManager';
import { Manager as AlertsManager } from '../AlertsManager';
import { Manager as MonitoringTargetManager } from '../MonitoringTargetManager';
import { Manager as DummyClientManager } from '../DummyClientManager';
import { Manager as FreeKioskManager } from '../FreeKioskManager';
import { Manager as AdoptionManager } from '../AdoptionManager';
import { Manager as MonitoringActionFavourites } from '../MonitoringActionFavourites';
import {
  Manager as ScriptExecutionManager,
  ToPublicScriptExecution,
} from '../ScriptExecutionManager';
import {
  ToPublicClient,
  ToPublicGroup,
  ToPublicMonitor,
  ToPublicDummy,
  ToPublicFreeKiosk,
} from './serializers';
import { Manager as RemoteDeviceManager } from '../RemoteDeviceManager';
import { ToPublicSettings } from '../RemoteAccess';
import { MaskSecrets } from '../RemoteAccess/stored-secrets';
import {
  AuthenticateSdkSocket,
  EndSessionsNotAdmitted,
  EnsureApiKey,
  GetSdkConfig,
} from './sdk-namespace-handshake';
import type { SdkIOServer, SdkNamespace, SdkSocket } from './sdk-namespace-handshake';
import {
  ConnectedSockets,
  RegisterSdkPushSinks,
  SDK_DEVICE_ONLY_PUSH,
  SDK_PUSH_ALLOWLIST,
} from './sdk-namespace-push';
import {
  DispatchCommand,
  RegisterSdkCommandHandler,
  RegisterSdkLiveLevelHandlers,
  RegisterSdkRpcBridge,
} from './sdk-namespace-handlers';

const Logger = CreateLogger('SdkServer');

async function SendSdkInitialState(socket: SdkSocket): Promise<void> {
  try {
    const [cErr, clients] = await ClientManager.GetAll();
    const [gErr, groups] = await GroupManager.GetAll();
    socket.emit(
      'SetFullClientList',
      cErr || !clients ? [] : clients.map(ToPublicClient),
      gErr ? [] : (groups || []).map(ToPublicGroup)
    );

    try {
      const [, monitors] = await MonitoringTargetManager.GetAll();
      socket.emit('SetFullMonitoringTargetList', (monitors || []).map(ToPublicMonitor));
    } catch {
      socket.emit('SetFullMonitoringTargetList', []);
    }

    try {
      const [, dummies] = await DummyClientManager.GetAll();
      socket.emit('SetFullDummyClientList', (dummies || []).map(ToPublicDummy));
    } catch {
      socket.emit('SetFullDummyClientList', []);
    }

    try {
      const [, kiosks] = await FreeKioskManager.GetAll();
      socket.emit('SetFullFreeKioskTerminalList', (kiosks || []).map(ToPublicFreeKiosk));
    } catch {
      socket.emit('SetFullFreeKioskTerminalList', []);
    }

    try {
      const Tags = await TagManager.GetAllViews();
      socket.emit('SetTagList', Tags || []);
    } catch {
      socket.emit('SetTagList', []);
    }

    try {
      const Scripts = await ScriptWhitelistManager.DecorateCatalog(
        (await ScriptManager.GetScripts()) || []
      );
      socket.emit('SetScriptList', Scripts);
    } catch {
      socket.emit('SetScriptList', []);
    }

    socket.emit('ModeUpdated', ModeManager.Get());
    socket.emit('AlertActionsUpdated', AlertsManager.GetActionsEnabled());

    // Work already in flight and devices already waiting. Both lists are
    // pushed to every session as they change, so without a snapshot here a
    // session joining mid-run would not see a running script, or a device
    // waiting for adoption, until the next change. SDKs that predate these
    // events simply have no listener for them.
    try {
      const Executions = await ScriptExecutionManager.GetAllExecutions();
      socket.emit('UpdateScriptExecutions', (Executions || []).map(ToPublicScriptExecution));
    } catch {
      socket.emit('UpdateScriptExecutions', []);
    }
    try {
      socket.emit('SetDevicesPendingAdoption', AdoptionManager.GetClientsPendingAdoption());
    } catch {
      socket.emit('SetDevicesPendingAdoption', []);
    }

    // The rest of what the Web UI hydrates with, each on its own so one
    // failing read cannot cost the session the others. Device sessions only:
    // an integration never asked for alert rules or layout settings, and
    // sending them would only grow every Companion connect.
    if (socket.AuthMode === 'device') {
      try {
        socket.emit('UpdateSettings', ToPublicSettings(await SettingsManager.GetAll()), []);
      } catch {
        /* intentional: the app falls back to its own layout defaults */
      }
      try {
        socket.emit('SetFullMonitoringActionFavouriteList', MonitoringActionFavourites.GetAll());
      } catch {
        socket.emit('SetFullMonitoringActionFavouriteList', []);
      }
      try {
        const [aErr, Rules] = await AlertsManager.GetAll();
        socket.emit(
          'SetFullAlertRuleList',
          aErr ? [] : (MaskSecrets('SetFullAlertRuleList', Rules || []) as AlertRuleView[])
        );
      } catch {
        socket.emit('SetFullAlertRuleList', []);
      }
    }
  } catch (e) {
    Logger.error('SDK initial state failed:', e);
  }
}

function SetupSdkNamespace(io: SdkIOServer) {
  const sdk = io.of('/sdk') as unknown as SdkNamespace;

  // Ensure a key exists so the operator can always find one in Settings.
  EnsureApiKey().catch(() => {});

  // Before another show can be opened: the first start after they moved out of the
  // show takes them from the one that is open now.
  void RemoteDeviceManager.Init();

  RegisterSdkPushSinks(sdk);

  sdk.use((socket, next) => {
    void AuthenticateSdkSocket(socket, next);
  });

  // Eject the sockets belonging to a revoked device. Revocation has to reach a
  // LIVE session, not just the next handshake: the reason an operator revokes is
  // usually a phone that is out of their hands right now, and a connected socket
  // never re-presents its credential.
  BroadcastManager.on('RemoteDeviceRevoked', (DeviceID: unknown) => {
    const Target = typeof DeviceID === 'string' ? DeviceID : null;
    const Sockets = ConnectedSockets(sdk);
    for (const Socket of Sockets) {
      // A null DeviceID means "revoke all", so every device session goes.
      if (Socket.AuthMode !== 'device') continue;
      if (Target && Socket.DeviceID !== Target) continue;
      try {
        Socket.emit('revoked');
        Socket.disconnect(true);
      } catch {
        /* intentional: one dead socket must not block ejecting the rest */
      }
    }
  });

  // The key was changed or the SDK API switched off. That has to reach the
  // sessions already open too: the key is changed to revoke an integration.
  BroadcastManager.on('SdkSettingsChanged', () => {
    void EndSessionsNotAdmitted(() => ConnectedSockets(sdk));
  });

  sdk.on('connection', async (socket) => {
    Logger.log('SDK client connected', {
      id: socket.id,
      ip: socket.handshake.address,
      mode: socket.AuthMode,
    });

    // Hand back a token minted during this handshake. This is the only time the
    // plaintext exists outside the device (only its hash was persisted), so it
    // is emitted before any state and cleared immediately afterwards.
    if (socket.PendingDeviceToken) {
      const DeviceToken = socket.PendingDeviceToken;
      socket.PendingDeviceToken = null;
      // The pairing branch of the handshake set DeviceID along with the token.
      socket.emit('paired', { deviceId: socket.DeviceID as string, deviceToken: DeviceToken });
    }

    // Before anything is awaited: Socket.IO drops an event that arrives while
    // nothing listens for it, and its ack is then never called.
    RegisterSdkCommandHandler(socket);
    RegisterSdkRpcBridge(socket);
    RegisterSdkLiveLevelHandlers(socket);

    // The settings can have changed between the handshake and here, when this
    // socket was not among the connected ones yet.
    if ((await EndSessionsNotAdmitted(() => [socket])) > 0) return;
    await SendSdkInitialState(socket);
  });

  return sdk;
}

export {
  SetupSdkNamespace,
  DispatchCommand,
  GetSdkConfig,
  SDK_PUSH_ALLOWLIST,
  SDK_DEVICE_ONLY_PUSH,
};
