// What the Web UI namespace (./webui-namespace) pushes to signed-in browsers:
// the desktop renderer's pushes, allowlisted and serialized for the web wire,
// and batched client changes as patches against what the browsers last got.
import { EmitToSockets } from './push-fanout';
import { DiffIntoBaseline, RegisterClientPushSink } from './client-push';
import type { ClientPatch, ClientView, GroupView } from '@showtrak/protocol';
import { ToPublicClient, ToPublicGroup } from './serializers';
import { RegisterRendererSink } from '../../main/renderer-bus';
import { PUSH_ALLOWLIST, SUPPRESSED_BULK_ACTIONS, ToPublicSettings } from '../RemoteAccess';
import { MaskSecrets } from '../RemoteAccess/stored-secrets';
import type { WebNamespace, WebSocket } from './webui-namespace-session';

// Source shape accepted by the public client serializer (used when transforming
// push payloads for the web wire).
type PublicClientInput = Parameters<typeof ToPublicClient>[0];

// Serialize a push payload for the web wire. Most channels already carry plain
// objects; client-bearing channels must be run through ToPublicClient so the
// browser receives the same shape the desktop renderer consumes.
function TransformWebPush(channel: string, args: unknown[]): unknown[] {
  switch (channel) {
    case 'SetFullClientList':
      return [
        ((args[0] as PublicClientInput[]) || []).map(ToPublicClient),
        ((args[1] as GroupView[]) || []).map(ToPublicGroup),
      ];
    case 'ClientUpdated':
      return [ToPublicClient(args[0] as PublicClientInput)];
    case 'USBDeviceAdded':
    case 'USBDeviceRemoved':
      return [ToPublicClient(args[0] as PublicClientInput), args[1]];
    // The browser has no settings pane, so it gets the public rows and no groups.
    case 'UpdateSettings':
      return [ToPublicSettings(args[0] as unknown[]), []];
    case 'SetFullMonitoringTargetList':
    case 'MonitoringTargetUpdated':
    case 'SetFullAlertRuleList':
      return [MaskSecrets(channel, args[0])];
    default:
      return args;
  }
}

// What the authed browsers last received for each client, field by field (the
// public projection): the full list, then every patch applied on top. Shared by
// every socket, which works because each one is handed a full list (resetting
// this) at a moment when every other socket is exactly at it: a full-list push
// reaches them all, and a socket's own initial state flushes the pending
// patches first. Cleared whenever no browser is listening.
const WebBaselines = new Map<string, Record<string, unknown>>();

function ResetWebBaselines(Views: readonly ClientView[]): void {
  WebBaselines.clear();
  for (const View of Views) {
    // Copies: patches update a baseline in place.
    if (View && typeof View.UUID === 'string') WebBaselines.set(View.UUID, { ...View });
  }
}

function AuthedSockets(ui: WebNamespace): WebSocket[] {
  const sockets = ui.sockets && typeof ui.sockets.values === 'function' ? ui.sockets.values() : [];
  const Targets: WebSocket[] = [];
  for (const socket of sockets) {
    if (socket && socket.Authed) Targets.push(socket);
  }
  return Targets;
}

function RegisterWebUiPushSinks(ui: WebNamespace): void {
  // Renderer sink: forward allowlisted pushes to every authed web socket. One
  // sink services the whole namespace (not per-socket) so it stays in lockstep
  // with the desktop window sink.
  RegisterRendererSink((channel: string, ...args: unknown[]) => {
    if (!PUSH_ALLOWLIST.has(channel)) return;
    if (channel === 'OSCBulkAction' && SUPPRESSED_BULK_ACTIONS.has(String(args[0]))) return;
    const Targets = AuthedSockets(ui);
    // Nobody to serve: skip projecting the payload.
    if (Targets.length === 0) {
      if (channel === 'SetFullClientList') WebBaselines.clear();
      return;
    }
    let payload: unknown[];
    try {
      payload = TransformWebPush(channel, args);
    } catch {
      return;
    }
    if (channel === 'SetFullClientList') ResetWebBaselines(payload[0] as ClientView[]);
    EmitToSockets(ui, Targets, channel, payload);
  });

  // Client changes, batched (see ./client-push): every authed browser gets one
  // ClientPatches message per flush with only the fields that changed.
  RegisterClientPushSink((Batch) => {
    const Targets = AuthedSockets(ui);
    if (Targets.length === 0) {
      // The next browser starts from a full list, which resets these anyway.
      WebBaselines.clear();
      return;
    }
    const Patches: ClientPatch[] = [];
    for (let Index = 0; Index < Batch.Clients.length; Index++) {
      const UUID = Batch.Clients[Index]!.UUID;
      let Baseline = WebBaselines.get(UUID);
      if (!Baseline) {
        Baseline = {};
        WebBaselines.set(UUID, Baseline);
      }
      const Patch = DiffIntoBaseline(UUID, Baseline, Batch.PublicOf(Index));
      if (Patch) Patches.push(Patch);
    }
    if (Patches.length) EmitToSockets(ui, Targets, 'ClientPatches', [Patches]);
  });
}

export { RegisterWebUiPushSinks, ResetWebBaselines };
