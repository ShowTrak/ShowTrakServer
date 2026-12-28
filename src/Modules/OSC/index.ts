import { CreateLogger } from '../Logger';
import type { DebugTrafficEntry, OSCRoute, OSCRouteValueList } from '@showtrak/protocol';
import { OSC_PORT } from '../Config/constants';
import { Manager as Broadcast } from '../Broadcast';
import { RunWithAuditSource } from '../AuditLog/source';
import { RegisterControlRoutes } from './osc-routes-control';
import { RegisterMonitorRoutes } from './osc-routes-monitor';
import { RegisterFreeKioskRoutes } from './osc-routes-freekiosk';
import type { OSCArg, OSCMeta, OSCRequest, OSCRouteCallback } from './osc-route-helpers';
import { IsTransientNetworkError, DescribeError } from '@showtrak/protocol/runtime';

const Logger = CreateLogger('OSC');

import { Server } from 'node-osc';

// Minimal shape of the node-osc Server we use, so the mutable handle stays typed.
// `_sock` is node-osc's internal dgram socket: the library never attaches an
// 'error' handler to it, so we reach in to add one (see StartOSCServer).
interface OSCSocketLike {
  on(event: 'error', handler: (err: Error) => void): void;
}
interface OSCServerInstance {
  on(event: 'message', handler: (route: unknown, info?: OSCRemoteInfo) => void): void;
  on(event: 'bundle', handler: (bundle: unknown, info?: OSCRemoteInfo) => void): void;
  on(event: 'error', handler: (err: Error, info?: OSCRemoteInfo) => void): void;
  close(cb?: () => void): void;
  _sock?: OSCSocketLike;
}

// The live OSC server. Recreated when the OSC port setting changes (driven by
// main/live-settings via OSC.RestartServer), so the binding moves to the new
// port without an app restart. The listener's own settings (enabled, port) are
// pushed in rather than read here, to keep it decoupled and testable; the only
// setting this module reads is the Wake on LAN preference, per request, because
// a route has to answer with what is true at that moment.
let OSCServer: OSCServerInstance | null = null;
let CurrentOSCPort: number | null = null;

// Clamp a requested port to a valid range, falling back to the compiled-in
// default when unset or out of range.
function NormalizeOSCPort(Value: unknown): number {
  const Port = Number(Value);
  if (!Number.isFinite(Port) || Port < 1 || Port > 65535) return OSC_PORT;
  return Math.round(Port);
}

function StartOSCServer(Port: number): void {
  try {
    OSCServer = new Server(Port, '0.0.0.0', () => {
      Logger.log(`OSC Server is listening on port ${Port}`);
    });
    OSCServer!.on('message', HandleOSCMessage);
    OSCServer!.on('bundle', HandleOSCBundle);
    // A bind failure (port already in use) or a transient network error is
    // emitted asynchronously on the underlying dgram socket, so the constructor's
    // try/catch can't catch it. Listen on the socket directly; node-osc exposes
    // it as `_sock`.
    const Sock = OSCServer!._sock;
    const SocketGuarded = Boolean(Sock && typeof Sock.on === 'function');
    if (SocketGuarded) {
      Sock!.on('error', (Err) => HandleOSCSocketError(Port, Err));
    }
    // node-osc emits 'error' on the Server for undecodable inbound packets. An
    // EventEmitter with no 'error' listener throws, so a single malformed UDP
    // datagram would crash the app; absorb them here as a warning instead.
    //
    // Since node-osc 11 the Server also re-emits socket errors, without the
    // remote-info argument that every decode failure carries. Those are already
    // covered by the `_sock` listener above, so only the rinfo-bearing case is a
    // bad packet; anything else falls through to the socket handling (which the
    // `_sock` listener does directly when it is available).
    OSCServer!.on('error', (Err, Info) => {
      if (!Info) {
        if (!SocketGuarded) HandleOSCSocketError(Port, Err);
        return;
      }
      Logger.warn(`Ignoring malformed OSC packet: ${DescribeError(Err)}`);
    });
    CurrentOSCPort = Port;
  } catch (Err) {
    OSCServer = null;
    Logger.error(`Failed to start OSC server on port ${Port}:`, Err);
    Broadcast.emit('Notify', `Failed to start OSC server on port ${Port}`, 'error');
  }
}

// Handle an asynchronous error on the OSC listener's socket. Transient network
// errors (interface loss) are logged and ignored; a bound 0.0.0.0 listener
// recovers on its own. A bind failure means the port is unusable, so we tear the
// dead socket down and surface it to the operator.
function HandleOSCSocketError(Port: number, Err: Error): void {
  if (IsTransientNetworkError(Err)) {
    Logger.warn(`OSC socket transient network error on port ${Port}: ${DescribeError(Err)}`);
    return;
  }
  Logger.error(`OSC socket error on port ${Port}: ${DescribeError(Err)}`);
  Broadcast.emit('Notify', `OSC server error on port ${Port}: ${DescribeError(Err)}`, 'error');
  StopOSCServer();
}

// Stop the OSC listener entirely (OSC control disabled). Safe to call when
// already stopped.
function StopOSCServer(): void {
  if (!OSCServer) return;
  try {
    OSCServer.close();
  } catch (Err) {
    Logger.error('Failed to close OSC server:', Err);
  }
  OSCServer = null;
  CurrentOSCPort = null;
}

// Rebind the OSC listener to the given port. No-op-safe when the port is
// unchanged so redundant setting broadcasts don't churn the socket.
function RestartOSCServer(Port: unknown): void {
  const Next = NormalizeOSCPort(Port);
  if (OSCServer && Next === CurrentOSCPort) return;
  StopOSCServer();
  StartOSCServer(Next);
}

// node-osc hands a message over as [address, ...args]. Numbers, strings and
// booleans pass through; anything else (blobs, nil) is turned into text so a
// stray type can't reach a device as an object.
function ExtractOSCArgs(Route: unknown): OSCArg[] {
  if (!Array.isArray(Route) || Route.length < 2) return [];
  return Route.slice(1).map((Arg) => {
    if (typeof Arg === 'number' || typeof Arg === 'string' || typeof Arg === 'boolean') return Arg;
    if (Arg && typeof Arg === 'object' && 'value' in (Arg as Record<string, unknown>)) {
      const Inner = (Arg as { value: unknown }).value;
      if (typeof Inner === 'number' || typeof Inner === 'string' || typeof Inner === 'boolean') {
        return Inner;
      }
    }
    return Arg == null ? '' : String(Arg);
  });
}

// Minimal shape of the UDP remote-info object node-osc passes to the handler.
interface OSCRemoteInfo {
  address?: string;
  family?: string;
  port?: number;
  size?: number;
}

// Debug-traffic payload emitted for the WebUI traffic inspector: the protocol's
// DebugTrafficEntry, less what emitDebugEntry stamps on it.
type OSCDebugPayload = Omit<DebugTrafficEntry, 'protocol' | 'timestamp'>;

// An OSCRouteValue (from the protocol) is one accepted value for a route's
// placeholder(s), as listed in the OSC/API reference, e.g. `pjlink/power.on`
// for a check action, `reboot` for a FreeKiosk command; an OSCRouteValueList
// is every value a route accepts. Plain data so it survives the JSON clone
// that pushes the route list to the renderer.

// A route in the table: the protocol's OSCRoute, as the OSC reference lists it
// (SetOSCList, whose JSON clone drops the handler), plus its handler.
interface OSCRouteEntry extends OSCRoute {
  Callback: OSCRouteCallback;
}

const Routes: OSCRouteEntry[] = [];

function emitDebugEntry(payload: OSCDebugPayload) {
  const Entry: DebugTrafficEntry = {
    protocol: 'osc',
    timestamp: Date.now(),
    ...payload,
  };
  Broadcast.emit('DebugTrafficEntry', Entry);
}

async function HandleOSCMessage(Route: unknown, Info: OSCRemoteInfo | undefined) {
  const RawPath = Array.isArray(Route) && Route.length > 0 ? String(Route[0] || '') : '';
  const ValidRoutes: OSCRouteEntry[] = [];

  Main: for (const PRoute of Routes) {
    const PRouteParts = PRoute.Path.split('/');
    const RouteParts = RawPath.split('/');
    if (PRouteParts.length !== RouteParts.length) continue Main;
    Sub: for (let i = 0; i < PRouteParts.length; i++) {
      // Equal-length arrays (checked above) → both indices are in-bounds.
      const PPart = PRouteParts[i]!;
      const RPart = RouteParts[i]!;
      if (PPart === RPart || PPart.startsWith(':')) continue Sub;
      continue Main;
    }
    ValidRoutes.push(PRoute);
  }

  if (!ValidRoutes || ValidRoutes.length === 0) {
    emitDebugEntry({
      valid: false,
      summary: RawPath || '[empty route]',
      detail: 'No matching OSC route',
    });
    return Logger.error(`Invalid OSC Route: ${RawPath}`);
  }

  for (const ValidRoute of ValidRoutes) {
    Logger.log(`Executing route: ${ValidRoute.Path}`);

    const Req: OSCRequest = {};

    const PRouteParts = ValidRoute.Path.split('/');
    const RouteParts = RawPath.split('/');

    for (let i = 0; i < PRouteParts.length; i++) {
      // Matched routes share RawPath's part count → both indices are in-bounds.
      const PPart = PRouteParts[i]!;
      if (PPart.startsWith(':')) {
        Req[PPart.substring(1)] = RouteParts[i]!;
      }
    }

    // Source address of the UDP packet (used by routes that record sender IPs)
    // and the message's arguments (used by routes that take values).
    const Meta: OSCMeta = {
      IP: Info && Info.address ? Info.address : null,
      Args: ExtractOSCArgs(Route),
    };

    const RequestComplete = await RunWithAuditSource(Meta.IP ? `OSC (${Meta.IP})` : 'OSC', () =>
      ValidRoute.Callback(Req, Meta)
    );
    const RequestPassed =
      RequestComplete && typeof RequestComplete === 'object'
        ? RequestComplete.ok !== false
        : RequestComplete !== false;
    const RequestDetail =
      RequestComplete && typeof RequestComplete === 'object' && RequestComplete.detail
        ? String(RequestComplete.detail)
        : ValidRoute.Title || ValidRoute.Path;

    if (!RequestPassed) {
      emitDebugEntry({
        valid: false,
        summary: RawPath,
        detail: RequestDetail,
        source: Meta.IP || null,
      });
      continue;
    }
    emitDebugEntry({
      valid: true,
      summary: RawPath,
      detail: RequestDetail,
      source: Meta.IP || null,
    });
    Broadcast.emit('Notify', `OSC Processed Successfully`, 'success', 1200);
    return Logger.success(`OSC Complete: ${RawPath}`);
  }
  return Logger.warn(`OSC Incomplete but has matching path: ${RawPath}`);
}

// A bundle: several messages in one packet, started in order as if each had come
// alone. None waits for the one before it, which may be for a device that does not
// answer. Its time tag is not honoured: the messages run on arrival.
async function HandleOSCBundle(Bundle: unknown, Info: OSCRemoteInfo | undefined): Promise<void> {
  const Elements = (Bundle as { elements?: unknown } | null)?.elements;
  if (!Array.isArray(Elements)) return;
  await Promise.all(
    Elements.map((Element) =>
      Array.isArray(Element) ? HandleOSCMessage(Element, Info) : HandleOSCBundle(Element, Info)
    )
  );
}

const OSC = {
  GetRoutes(): OSCRouteEntry[] {
    return Routes;
  },

  CreateRoute(
    Path: string,
    Callback: OSCRouteCallback,
    Title = 'Default OSC Route',
    Values?: OSCRouteValueList
  ): void {
    Routes.push({
      Title,
      Path,
      Callback,
      ...(Values ? { Values } : {}),
    });
  },

  // Rebind the OSC listener to the given port. Called by main/live-settings with
  // the configured port at boot and whenever the OSC port setting changes.
  RestartServer(Port: unknown): void {
    RestartOSCServer(Port);
  },

  // Stop the OSC listener (OSC control disabled). Called by main/live-settings.
  StopServer(): void {
    StopOSCServer();
  },
};

// HandleOSCMessage tries the routes matching an address in the order they were
// created and stops at the first that succeeds, and the OSC/API reference lists
// them in the same order, so the groups register in this order.
RegisterControlRoutes(OSC.CreateRoute);
RegisterMonitorRoutes(OSC.CreateRoute);
RegisterFreeKioskRoutes(OSC.CreateRoute);

// Bind the listener on load using the compiled-in default port so OSC control
// works immediately. main/live-settings applies the configured port (and any
// later change) via OSC.RestartServer, keeping this module free of settings/DB.
StartOSCServer(OSC_PORT);

export { OSC };
