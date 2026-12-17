// What a connected SDK socket can send (./sdk-namespace): a `command` from any
// session, mapped onto the ControlService, and from paired devices only, the
// `rpc` management bridge and a monitor's live levels.
import type {
  SdkCommandName,
  SdkCommandResult,
  SdkLiveLevelsResponse,
  SdkRpcResponse,
} from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { IsArray } from '@showtrak/protocol/common';
import { GetHandler } from '../../main/handler-registry';
import { AuthorizeChannel, ToRemoteResult } from '../RemoteAccess';
import { ControlService } from '../ControlService';
import { CloseMonitorLiveLevels, OpenMonitorLiveLevels } from '../../main/monitoring-live';
import { RunWithAuditSource } from '../AuditLog/source';
import type { SdkAck, SdkSocket } from './sdk-namespace-handshake';

const Logger = CreateLogger('SdkServer');

// Map a wire command name + args object to a ControlService call.
async function DispatchCommand(name: unknown, rawArgs: unknown): Promise<SdkCommandResult> {
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
  const slug = String(args.slug ?? '');
  const scriptSlug = String(args.scriptSlug ?? '');
  const eventSlug = String(args.eventSlug ?? '');
  const commandId = String(args.commandId ?? '');
  // Every name below is additive: an SDK never sends a command it does not know,
  // and an older server answers a newer one's with "Unknown command" rather than
  // anything worse, so new verbs need no version handshake.
  //
  // Read as the protocol's command names so the switch is checked both ways:
  // every case must be a declared command, and every declared command must have
  // a case (the default branch below). Anything else still lands in default.
  const Command = name as SdkCommandName;
  switch (Command) {
    case 'wol.all':
      return ControlService.WakeAll();
    case 'wol.client':
      return ControlService.WakeClient(slug);
    case 'wol.group':
      return ControlService.WakeGroup(slug);
    case 'wol.tag':
      return ControlService.WakeTag(slug);
    case 'script.all':
      return ControlService.RunScriptOnAll(scriptSlug);
    case 'script.client':
      return ControlService.RunScriptOnClient(slug, scriptSlug);
    case 'script.group':
      return ControlService.RunScriptOnGroup(slug, scriptSlug);
    case 'script.tag':
      return ControlService.RunScriptOnTag(slug, scriptSlug);
    case 'event.all':
      return ControlService.TriggerEventOnAll(eventSlug);
    case 'event.client':
      return ControlService.TriggerEventOnClient(slug, eventSlug);
    case 'event.group':
      return ControlService.TriggerEventOnGroup(slug, eventSlug);
    case 'event.tag':
      return ControlService.TriggerEventOnTag(slug, eventSlug);
    case 'alerts.set':
      return ControlService.SetAlertsEnabled(!!args.enabled);
    case 'alerts.toggle':
      return ControlService.ToggleAlerts();
    case 'mode.set':
      return ControlService.SetMode(String(args.mode ?? 'SHOW'));
    case 'mode.toggle':
      return ControlService.ToggleMode();
    case 'view.set':
      return ControlService.SetView(args.mode, args.compact);
    case 'view.toggle':
      return ControlService.ToggleCompactView();
    case 'monitor.action':
      return ControlService.RunMonitorAction(
        slug,
        String(args.method ?? ''),
        String(args.actionId ?? ''),
        args.value,
        args.params
      );
    case 'freekiosk.terminal':
      return ControlService.FreeKioskCommandOnTerminal(slug, commandId, args.value);
    case 'freekiosk.group':
      return ControlService.FreeKioskCommandOnGroup(slug, commandId, args.value);
    case 'freekiosk.tag':
      return ControlService.FreeKioskCommandOnTag(slug, commandId, args.value);
    case 'freekiosk.all':
      return ControlService.FreeKioskCommandOnAll(commandId, args.value);
    case 'dummy.heartbeat':
      return ControlService.DummyHeartbeat(slug);
    case 'executions.retryFailed':
      return ControlService.RetryFailedExecutions();
    case 'executions.clearSettled':
      return ControlService.ClearSettledExecutions();
    case 'identify.client':
      return ControlService.Identify(slug);
    case 'identify.stop':
      return ControlService.StopIdentify(slug);
    case 'modal.openClient':
      return ControlService.OpenClientModal(slug);
    case 'modal.closeAll':
      return ControlService.CloseModals();
    case 'show.save':
      return ControlService.SaveShow();
    case 'system.shutdown':
      return ControlService.Shutdown();
    case 'system.shutdownForce':
      return ControlService.ShutdownForce();
    default: {
      const _Unhandled: never = Command;
      return { ok: false, detail: `Unknown command "${String(name)}"` };
    }
  }
}

function RegisterSdkCommandHandler(socket: SdkSocket): void {
  socket.on('command', (name: unknown, args: unknown, ack: SdkAck<SdkCommandResult>) => {
    void (async () => {
      try {
        const Result = await RunWithAuditSource(socket.AuditSource || 'SDK', () =>
          DispatchCommand(name, args)
        );
        if (typeof ack === 'function') ack(Result);
      } catch (e) {
        Logger.error('SDK command failed:', e);
        if (typeof ack === 'function') ack({ ok: false, detail: 'Command failed' });
      }
    })();
  });
}

// Management bridge. Dispatches to the SAME shared IPC handlers the desktop
// and Web UI use, behind the SAME deny-by-default capability model, so a
// mutation has exactly one implementation and one authorisation rule no
// matter which surface asked for it.
//
// DEVICE SESSIONS ONLY. An API key lives in plaintext in a Companion config
// file and was handed out to fire cues; silently widening every existing key
// to "can delete every group" is privilege escalation for integrations that
// never asked for it. Companion keeps the command surface it already had.
function RegisterSdkRpcBridge(socket: SdkSocket): void {
  socket.on('rpc', (channel: unknown, args: unknown, ack: SdkAck<SdkRpcResponse>) => {
    void (async () => {
      try {
        if (socket.AuthMode !== 'device') {
          return ack && ack({ error: 'forbidden' });
        }
        if (typeof channel !== 'string') return ack && ack({ error: 'invalid_channel' });
        const Decision = await AuthorizeChannel('REMOTE', channel);
        if (!Decision.allowed) return ack && ack({ error: Decision.reason || 'forbidden' });
        const Handler = GetHandler(channel);
        if (typeof Handler !== 'function') return ack && ack({ error: 'unknown_channel' });
        const Args = IsArray(args) ? args : [];
        const Result = await RunWithAuditSource(socket.AuditSource || 'ShowTrak Remote', () =>
          Handler(null, ...Args)
        );
        if (ack) ack({ result: ToRemoteResult(channel, Result) });
      } catch (e) {
        Logger.error('SDK rpc failed:', e);
        if (ack) ack({ error: 'failed' });
      }
    })();
  });
}

// Live levels: a monitor's audio meters, streamed to THIS socket only while
// its view is open, exactly as the Web UI opens them (webui-namespace-handlers.ts).
// Kept off the rpc bridge for the same reason it is there: the stream has to
// target the one socket that asked, which a shared handler cannot see.
//
// DEVICE SESSIONS ONLY, like rpc: an integration's API key was handed out to
// fire cues, not to hold a device's control connection open. Reading meters
// needs no mode or permission, as every other read does not. A stream can
// keep a device's only control connection busy, so it stops on close and on
// disconnect, which a revoked device is put through too.
function RegisterSdkLiveLevelHandlers(socket: SdkSocket): void {
  const LiveLevelsKey = `sdk:${socket.id}`;
  socket.on('monitorlive:open', (TargetID: unknown, ack: SdkAck<SdkLiveLevelsResponse>) => {
    if (socket.AuthMode !== 'device') return ack && ack({ error: 'forbidden' });
    try {
      const Snapshot = OpenMonitorLiveLevels(LiveLevelsKey, TargetID, (Frames) => {
        socket.emit('MonitorLiveLevels:Frames', Frames);
      });
      if (ack) ack({ result: Snapshot });
    } catch (e) {
      Logger.error('SDK live levels failed to open:', e);
      if (ack) ack({ error: 'failed' });
    }
  });
  socket.on('monitorlive:close', () => CloseMonitorLiveLevels(LiveLevelsKey));
  socket.on('disconnect', () => CloseMonitorLiveLevels(LiveLevelsKey));
}

export {
  DispatchCommand,
  RegisterSdkCommandHandler,
  RegisterSdkLiveLevelHandlers,
  RegisterSdkRpcBridge,
};
