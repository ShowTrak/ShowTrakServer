// Socket/HTTP server for ShowTrak Clients
// - Hosts static script assets + the Web UI (PWA) at root
// - Wires the ShowTrak client namespace and the Web UI '/ui' namespace
//   (implemented in ./client-namespace and ./webui-namespace)
// - Exposes server-originated action dispatch (scripts, bulk requests, messaging)
import { INTEGRATED_EVENT_PREFIX } from '../ScriptExecutionManager/retry';
import path from 'path';
import type { Request, Response, NextFunction } from 'express';
import { CreateLogger } from '../Logger';
import { Config } from '../Config';
import {
  BULK_DISPATCH_DELAY_MS,
  INTEGRATED_EVENT_DEFAULT_TIMEOUT_MS,
  INTEGRATED_EVENT_TIMEOUT_GRACE_MS,
} from '../Config/constants';
import type { ClientToServerEvents, ServerToClientEvents, Result } from '@showtrak/protocol';
import { Manager as AppDataManager } from '../AppData';
import {
  Manager as ScriptExecutionManager,
  SetDispatchHandler as SetScriptDispatchHandler,
} from '../ScriptExecutionManager';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ClientManager } from '../ClientManager';
import { Manager as VariableManager } from '../VariableManager';
import { Manager as ScriptWhitelistManager } from '../ScriptWhitelistManager';
import { Manager as TagManager } from '../TagManager';
import { Manager as UpdateManager } from '../UpdateManager';
import { Manager as DummyClientManager } from '../DummyClientManager';
import { Manager as FreeKioskManager } from '../FreeKioskManager';
import { Manager as MonitoringTargetManager } from '../MonitoringTargetManager';
import { OSC } from '../OSC';
import { FormatClientVersionLabel } from './serializers';
import { Wait } from '../Utils';
import { SetupClientNamespace } from './client-namespace';
import { SetupWebUiNamespace } from './webui-namespace';
import { SetupSdkNamespace } from './sdk-namespace';
import { SendAudioLevel, type AudioControlIO } from './audio-control';
import type { AudioLevelRequest } from '@showtrak/protocol';
import { Manager as IdentifyManager } from '../IdentifyManager';
import { RunWithAuditSource } from '../AuditLog/source';
import { DIST_ROOT } from '../Config/dist-root';
import { CreateWebUiAssetHandler } from './static-assets';

const Logger = CreateLogger('WebServer');

import HTTP from 'http';
import type { IncomingMessage, ServerResponse } from 'http';
import { Server as WebServer } from 'socket.io';
import { Manager as SecureTransport } from '../SecureTransport';
import { AttachSecureListener } from '../SecureTransport/listener';

// HTTP server backing express + Socket.IO
const Server = HTTP.createServer();
// The same port also answers TLS, for clients that encrypt their connection
// (see SecureTransport). Plain HTTP is handled exactly as before.
AttachSecureListener(Server, {
  GetCredentials: () => SecureTransport.GetIdentity(),
  // A client that pinned another server's certificate hangs up on this one.
  OnAbandoned: (Address) => ClientManager.NoteAbandonedSecureConnection(Address),
});
// The bind attempt in flight, if any: an 'error' while one is pending is that
// bind failing (EADDRINUSE when another program holds the port).
let PendingListen: { resolve: () => void; reject: (Err: NodeJS.ErrnoException) => void } | null =
  null;
Server.on('error', (e: NodeJS.ErrnoException) => {
  Logger.error('HTTP/Socket server error:', e && e.code ? e.code : e);
  if (PendingListen) {
    const Pending = PendingListen;
    PendingListen = null;
    Pending.reject(e);
  }
});

function sendApiError(res: Response, httpStatus: number, code: string | number, message: unknown) {
  return res.status(httpStatus).json({
    Error: true,
    Code: code || httpStatus,
    Message: String(message || 'Request failed'),
  });
}

function sendApiSuccess(res: Response, response: unknown) {
  return res.json({
    Error: false,
    Response: response,
  });
}

// The subset of fields the /API/Clients status projection + filter read from a
// listed entity (remote client, monitoring target, or dummy). All are optional
// and read defensively, so any of the three source shapes satisfies it.
interface ListedEntity {
  Type?: unknown;
  State?: unknown;
  Online?: unknown;
  Degraded?: unknown;
  GroupID?: unknown;
  OperatingSystem?: unknown;
  Status?: unknown;
}

function computeStatus(Entity: ListedEntity) {
  const Type = String((Entity && Entity.Type) || '').toLowerCase();
  if (Type === 'dummy' && String((Entity && Entity.State) || '').toUpperCase() === 'IDLE') {
    return 'IDLE';
  }
  if (Entity && Entity.Online && Entity.Degraded) return 'DEGRADED';
  if (Entity && Entity.Online) return 'ONLINE';
  return 'OFFLINE';
}

function canonicalizeTypeFilter(Value: unknown) {
  const Normalized = String(Value || '')
    .trim()
    .toUpperCase();
  if (!Normalized) return null;
  if (Normalized === 'REMOTE') return 'Remote';
  if (Normalized === 'MONITORING' || Normalized === 'MONITOR') return 'Monitoring';
  if (Normalized === 'DUMMY') return 'Dummy';
  if (Normalized === 'FREEKIOSK' || Normalized === 'KIOSK') return 'FreeKiosk';
  return null;
}

const ClientsListHandler = async (req: Request, res: Response) => {
  const RawGroupID = String((req.query && req.query.GroupID) || '').trim();
  const HasGroupIDFilter = RawGroupID.length > 0;
  const GroupIDFilter = HasGroupIDFilter ? Number(RawGroupID) : null;
  if (HasGroupIDFilter && !Number.isFinite(GroupIDFilter)) {
    res.locals.debugTrafficDetail = `Invalid GroupID query "${RawGroupID}"`;
    return sendApiError(res, 400, 'INVALID_QUERY_GROUPID', 'Invalid GroupID query');
  }

  const OperatingSystemFilter = String((req.query && req.query.OperatingSystem) || '')
    .trim()
    .toLowerCase();

  const RawStatusFilter = String((req.query && req.query.Status) || '')
    .trim()
    .toUpperCase();
  const HasStatusFilter = RawStatusFilter.length > 0;
  const AllowedStatuses = new Set(['IDLE', 'OFFLINE', 'DEGRADED', 'ONLINE']);
  if (HasStatusFilter && !AllowedStatuses.has(RawStatusFilter)) {
    res.locals.debugTrafficDetail = `Invalid Status query "${RawStatusFilter}"`;
    return sendApiError(res, 400, 'INVALID_QUERY_STATUS', 'Invalid Status query');
  }

  const RawTypeFilter = String((req.query && req.query.Type) || '').trim();
  const TypeFilter = canonicalizeTypeFilter(RawTypeFilter);
  if (RawTypeFilter.length > 0 && !TypeFilter) {
    res.locals.debugTrafficDetail = `Invalid Type query "${RawTypeFilter}"`;
    return sendApiError(res, 400, 'INVALID_QUERY_TYPE', 'Invalid Type query');
  }

  const [ClientsErr, Clients] = await ClientManager.GetAll();
  if (ClientsErr) {
    res.locals.debugTrafficDetail = 'Failed to fetch remote clients';
    return sendApiError(res, 500, 'REMOTE_CLIENTS_FETCH_FAILED', 'Failed to fetch remote clients');
  }

  const [TargetsErr, Targets] = await MonitoringTargetManager.GetAllRedacted();
  if (TargetsErr) {
    res.locals.debugTrafficDetail = 'Failed to fetch monitors';
    return sendApiError(res, 500, 'MONITORING_TARGETS_FETCH_FAILED', 'Failed to fetch monitors');
  }

  const [DummiesErr, Dummies] = await DummyClientManager.GetAll();
  if (DummiesErr) {
    res.locals.debugTrafficDetail = 'Failed to fetch dummy clients';
    return sendApiError(res, 500, 'DUMMY_CLIENTS_FETCH_FAILED', 'Failed to fetch dummy clients');
  }

  const [KiosksErr, Kiosks] = await FreeKioskManager.GetAll();
  if (KiosksErr) {
    res.locals.debugTrafficDetail = 'Failed to fetch FreeKiosk terminals';
    return sendApiError(
      res,
      500,
      'FREEKIOSK_TERMINALS_FETCH_FAILED',
      'Failed to fetch FreeKiosk terminals'
    );
  }

  const RemoteEntities = (Clients || []).map((Client) => ({
    ...Client,
    Type: 'Remote',
    VersionLabel: FormatClientVersionLabel(Client),
    Status: computeStatus(Client),
  }));

  const MonitoringEntities = (Targets || []).map((Target) => ({
    ...Target,
    Type: 'Monitoring',
    OperatingSystem: '',
    Status: computeStatus(Target),
  }));

  const DummyEntities = (Dummies || []).map((Dummy) => ({
    ...Dummy,
    Type: 'Dummy',
    OperatingSystem: '',
    Status: computeStatus(Dummy),
  }));

  // Listed read-only here. Commands go through /API/FreeKiosk/<slug>/<command>
  // or its /API/Group|Tag/<slug>/FreeKiosk/<command> forms (the OSC routes
  // mirrored below), which are bounded by the FreeKiosk command
  // allowlist; the SDK still has no FreeKiosk control.
  const FreeKioskEntities = (Kiosks || []).map((Kiosk) => ({
    ...Kiosk,
    Type: 'FreeKiosk',
    OperatingSystem: '',
    Status: computeStatus(Kiosk),
  }));

  const Results = [
    ...RemoteEntities,
    ...MonitoringEntities,
    ...DummyEntities,
    ...FreeKioskEntities,
  ].filter((Entity: ListedEntity) => {
    if (TypeFilter && Entity.Type !== TypeFilter) return false;
    if (HasGroupIDFilter && Number(Entity.GroupID) !== GroupIDFilter) return false;
    if (
      OperatingSystemFilter &&
      String(Entity.OperatingSystem || '').toLowerCase() !== OperatingSystemFilter
    ) {
      return false;
    }
    if (HasStatusFilter && Entity.Status !== RawStatusFilter) return false;
    return true;
  });

  res.locals.debugTrafficDetail = `Returned ${Results.length} entities`;
  return sendApiSuccess(res, { Data: Results, Count: Results.length });
};

// The Express app behind every plain HTTP request: the HTTP API, the Web UI,
// script downloads and the client update feed. Built on the first such request
// rather than at startup. Express and its dependencies were the largest share
// of the main process's load time, and Socket.IO traffic (every ShowTrak Client
// and SDK connection) is answered by engine.io before it reaches this handler.
function CreateHttpApp() {
  const express = require('express') as typeof import('express');
  const app = express();

  UpdateManager.RegisterRoutes(app);

  app.use('/API', (req: Request, res: Response, next: NextFunction) => {
    const startAt = Date.now();
    res.on('finish', () => {
      const statusCode = Number(res.statusCode || 0);
      const sourceIP =
        req.ip ||
        (req.socket && req.socket.remoteAddress) ||
        (req.connection && req.connection.remoteAddress) ||
        null;

      const detailParts: string[] = [];
      if (res.locals && res.locals.debugTrafficDetail) {
        detailParts.push(String(res.locals.debugTrafficDetail));
      }
      detailParts.push(`${statusCode || '---'}`);
      if (Date.now() - startAt >= 0) detailParts.push(`${Date.now() - startAt}ms`);
      if (sourceIP) detailParts.push(sourceIP);

      Logger.log(`API ${req.method} ${req.originalUrl} -> ${statusCode}`);
      (require('../Broadcast') as typeof import('../Broadcast')).Manager.emit('DebugTrafficEntry', {
        protocol: 'http',
        timestamp: Date.now(),
        valid: statusCode > 0 && statusCode < 400,
        summary: `${req.method} ${req.originalUrl || req.url || '/API'}`,
        detail: detailParts.join(' • '),
        source: sourceIP,
      });
    });
    next();
  });

  // API Routes (in logical order)
  // 1. Query/List endpoint (first in the logical list)
  app.get('/API/Clients', ClientsListHandler);

  // 2-7. OSC routes mirrored to HTTP as POST (mirrors the logical order defined in OSC/index.js)
  //      System Control → Client → Dummy → Group → Tag → All
  // Mirror all OSC routes to HTTP API routes under /API. Clients/groups are
  // addressed by their slug (a raw UUID/GroupID is still accepted as a fallback).
  // Example: /API/Client/:Slug/WakeOnLAN -> /API/Client/:Slug/WakeOnLAN
  for (const Route of OSC.GetRoutes()) {
    const NormalizedPath =
      String(Route.Path || '').replace(/^\/(?:ShowTrak|API)(?=\/|$)/i, '') || '/';
    const ApiPath = `/API${NormalizedPath === '/' ? '' : NormalizedPath}`;
    const OSCToHTTPHandler = async (req: Request, res: Response) => {
      const Params = req.params || {};
      const SourceIP =
        req.ip ||
        (req.socket && req.socket.remoteAddress) ||
        (req.connection && req.connection.remoteAddress) ||
        null;

      let Result: Awaited<ReturnType<typeof Route.Callback>> | null = null;
      try {
        Result = await RunWithAuditSource(SourceIP ? `HTTP API (${SourceIP})` : 'HTTP API', () =>
          Route.Callback(Params as Record<string, string>, { IP: SourceIP })
        );
      } catch (Error: unknown) {
        const Message = String(
          (Error && (Error as { message?: unknown }).message) ||
            Error ||
            `Unhandled error while processing ${Route.Path}`
        );
        res.locals.debugTrafficDetail = Message;
        return sendApiError(res, 500, 'OSC_HTTP_HANDLER_EXCEPTION', Message);
      }

      const Passed = Result && typeof Result === 'object' ? Result.ok !== false : Result !== false;
      const Detail =
        Result && typeof Result === 'object' && Result.detail
          ? String(Result.detail)
          : Route.Title || Route.Path;

      res.locals.debugTrafficDetail = Detail;
      if (!Passed) {
        return sendApiError(res, 400, 'OSC_ROUTE_FAILED', Detail);
      }
      return sendApiSuccess(res, {
        Status: 'OK',
        Detail,
      });
    };
    app.post(ApiPath, OSCToHTTPHandler);
    // Actions are POST-only. A GET can be fired by any page a browser on the show
    // network happens to load (an <img> or a link prefetch is enough), and these
    // routes shut the server down, run scripts and reboot devices. A GET gets a
    // 405 naming the fix rather than a 404, so an old integration fails legibly.
    app.get(ApiPath, (_req: Request, res: Response) => {
      res.locals.debugTrafficDetail = 'Action route called with GET';
      res.set('Allow', 'POST');
      return sendApiError(res, 405, 'METHOD_NOT_ALLOWED', 'Use POST for this action');
    });
  }

  app.use('/API', (_req: Request, res: Response) => {
    res.locals.debugTrafficDetail = 'API route not found';
    return sendApiError(res, 404, 'API_ROUTE_NOT_FOUND', 'API route not found');
  });

  // Script files for ShowTrak Clients, served exactly as before: clients verify
  // what they download against its checksum, so nothing here re-encodes them.
  const ScriptDirectory = AppDataManager.GetScriptsDirectory();
  app.use(express.static(ScriptDirectory));
  // Serve Web UI (PWA) at root. Its text assets go through the compressing
  // handler (./static-assets); images, fonts and audio through express.static.
  // Vendor URLs are versioned (and cached for long) only in a shipped build: a
  // dev run changes vendor files without changing the version.
  const WebUIRoot = path.join(DIST_ROOT, 'WebUI');
  app.use(
    CreateWebUiAssetHandler(WebUIRoot, {
      VersionTag: process.defaultApp ? '' : Config.Application.Version,
    })
  );
  app.use('/', express.static(WebUIRoot));
  app.get('/', (_req: Request, res: Response) => {
    res.sendFile(path.join(WebUIRoot, 'index.html'));
  });
  return app;
}

let HttpApp: ((req: IncomingMessage, res: ServerResponse) => void) | null = null;
Server.on('request', (req: IncomingMessage, res: ServerResponse) => {
  if (!HttpApp) {
    try {
      HttpApp = CreateHttpApp() as (req: IncomingMessage, res: ServerResponse) => void;
    } catch (Err) {
      Logger.error('Failed to set up the HTTP server:', Err);
      res.statusCode = 500;
      res.end();
      return;
    }
  }
  HttpApp(req, res);
});

// Initialize Socket.IO server with conservative timeouts. The generics bind
// the default namespace to the shared wire contract: inbound events must match
// ClientToServerEvents and outbound emits ServerToClientEvents
// (shared/src/events.d.ts).
const io = new WebServer<ClientToServerEvents, ServerToClientEvents>(Server, {
  cors: {
    origin: '*', // Adjust as needed for security
    methods: ['GET', 'POST'],
  },
  connectTimeout: 4000,
  pingTimeout: 2500,
  pingInterval: 5000,
});

// The ScriptExecutionManager owns the per-client sequential queue and decides
// which script to start next; this is the seam it uses to actually emit the
// dispatch to the client socket (on enqueue, completion, or timeout).
SetScriptDispatchHandler((UUID: string, RequestID: string, ScriptID: string, Options) => {
  Logger.log('ExecuteScript dispatch', { ScriptID, UUID, RequestID, ...Options });
  // Show variables ride along with the dispatch, resolved HERE rather than at
  // enqueue time: a script that waited its turn behind another must run with the
  // values that were current when it actually started, not when it was queued.
  //
  // The resolve is a cache hit in the steady state, but it is still async, so the
  // emit moves off this tick. That is deliberate and safe: the client is idle by
  // definition (PumpClient only dispatches to an idle client) and the timeout
  // watchdog has already been armed by the caller, so nothing is racing. A
  // failure must never stop a script from running, so the fallback dispatches
  // with no variables rather than not at all.
  void VariableManager.GetEnvironment(UUID)
    .catch((Err) => {
      Logger.warn(`Failed to resolve variables for ${UUID}; dispatching without them`, Err);
      return {};
    })
    .then((Variables) => {
      // The options are a fourth argument an older client never looks at. One
      // that would have to (a script set to run as administrator) is never
      // sent the run at all: see ResolveDispatchBlockReason.
      io.to(UUID).emit('ExecuteScript', RequestID, ScriptID, Variables, {
        Elevated: Options.Elevated === true,
      });
    });
});

// Re-push resolved variables when a definition or an override changes.
//
// A null UUID means a DEFINITION changed (a default, a rename, an export toggle,
// a deletion), which moves every client that has not overridden that variable,
// so it fans out to all of them. A specific UUID means only that client's
// overrides moved. Both paths matter for the Windows registry export: a client
// that is not told a variable was deleted will leave the value in HKCU forever.
BroadcastManager.on('ClientVariablesChanged', (UUID?: string | null) => {
  void (async () => {
    try {
      if (UUID) {
        io.to(String(UUID)).emit('SetVariables', await VariableManager.GetPayload(String(UUID)));
        return;
      }
      const [Err, Clients] = await ClientManager.GetAll();
      if (Err || !Clients) return;
      for (const Client of Clients) {
        if (!Client || !Client.UUID || Client.Integrated === true) continue;
        io.to(Client.UUID).emit('SetVariables', await VariableManager.GetPayload(Client.UUID));
      }
    } catch (Err) {
      Logger.warn('Failed to push variable update to clients', Err);
    }
  })();
});

// Outcome of dispatching a queued action to a single target.
interface DispatchFailure {
  UUID: string;
  message: string;
}

// Aggregate result returned by the queue-backed dispatch methods.
interface DispatchSummary {
  queued: number;
  dispatched: number;
  failed: DispatchFailure[];
}

// Options accepted by ExecuteBulkRequest.
interface BulkRequestOptions {
  resetQueue?: boolean;
  payload?: unknown;
}

// The server-originated dispatch surface consumed by main.ts and the Web UI
// namespace. Methods are assigned below in definition order; the assertion is
// safe because every member is populated at module scope before export.
interface ServerManagerType {
  ExecuteScripts(
    ScriptID: string,
    Targets: string[],
    ResetList?: unknown
  ): Promise<DispatchSummary>;
  TriggerIntegratedEvent(EventID: string, Targets: string[]): Promise<DispatchSummary>;
  ExecuteBulkRequest(
    Action: string,
    Targets: string[],
    ReadableName?: string,
    Options?: BulkRequestOptions
  ): Promise<void>;
  SendMessageByGroup(Group: string, Message: string, Data?: unknown): Promise<boolean>;
  // Change one audio endpoint's level/mute on a client; Ok once the client confirms.
  SetClientAudioLevel(UUID: string, Request: AudioLevelRequest): Promise<Result<boolean>>;
}

// socket.io binds emit() to the ServerToClientEvents union; the two dispatchers
// below forward a dynamically-chosen event name, so the broadcast operator is
// narrowed to a permissive emitter for those calls only.
type DynamicEmitter = { emit(event: string, ...args: unknown[]): boolean };

const Manager = {} as ServerManagerType;

// Ask specific clients to execute a script by ID; optionally reset the queue first
Manager.ExecuteScripts = async (ScriptID: string, Targets: string[], ResetList?: unknown) => {
  const Summary: DispatchSummary = {
    queued: 0,
    dispatched: 0,
    failed: [],
  };
  // "Reset" a new batch by clearing only the finished rows from the last run;
  // anything still queued or running is preserved so new work appends beneath it.
  if (ResetList) await ScriptExecutionManager.ClearSettled();

  // Authoritative whitelist gate. The UI already hides a script for
  // non-whitelisted clients, but re-enforce here so a stale/tampered renderer
  // can never dispatch a script to a client outside its whitelist. Clients not
  // permitted are silently dropped (not queued, not reported as failures); the
  // remaining permitted subset still runs. An unrestricted script (no scope, or
  // Workspace) skips the per-client resolves entirely.
  const Scope = await ScriptWhitelistManager.GetScope(ScriptID);
  if (Scope && !Scope.Workspace) {
    // A whitelist may admit clients by tag, and tags nest, so the resolve needs
    // the whole tag list, fetched once for the batch.
    const AllTags = await TagManager.GetAllViews();
    const Allowed: string[] = [];
    for (const UUID of Targets) {
      const [ClientErr, Client] = await ClientManager.Get(UUID);
      if (!ClientErr && Client && ScriptWhitelistManager.IsClientAllowed(Scope, Client, AllTags)) {
        Allowed.push(UUID);
      }
    }
    Targets = Allowed;
  }

  for (const UUID of Targets) {
    // AddToQueue appends the request and, via the manager's per-client pump,
    // dispatches it immediately if the client is idle or queues it behind the
    // client's in-flight script otherwise. Offline/incompatible targets are
    // failed synchronously inside AddToQueue.
    const RequestID = await ScriptExecutionManager.AddToQueue(UUID, ScriptID);
    if (!RequestID) {
      Summary.failed.push({ UUID, message: 'Failed to queue script execution request' });
      continue;
    }
    Summary.queued += 1;

    const Request =
      typeof ScriptExecutionManager.GetExecution === 'function'
        ? await ScriptExecutionManager.GetExecution(RequestID)
        : null;
    if (Request && Request.Status === 'Failed') {
      Summary.failed.push({
        UUID,
        message: (Request && Request.Error) || 'Script was blocked before dispatch',
      });
      continue;
    }
    // Accepted into the client's queue (dispatched now or waiting its turn).
    Summary.dispatched += 1;
  }
  return Summary;
};

// Trigger an integrated client action (event) on one or more integrated clients.
// Mirrors ExecuteScripts but for the integrated-client event protocol: each
// target is queued (so the execution shows in the queue UI) and then sent a
// 'TriggerIntegratedEvent' message. When the matching action declared
// HasFeedback=true we leave the queue entry open and wait for the client's
// 'IntegratedEventResponse'; otherwise we complete it immediately.
Manager.TriggerIntegratedEvent = async (EventID: string, Targets: string[]) => {
  const Summary: DispatchSummary = {
    queued: 0,
    dispatched: 0,
    failed: [],
  };
  for (const UUID of Targets) {
    const [ClientErr, Client] = await ClientManager.Get(UUID);
    if (ClientErr || !Client) {
      Summary.failed.push({ UUID, message: ClientErr || 'Client not found' });
      continue;
    }

    // Queue first so every selected integrated client produces a visible
    // status row in the execution UI (success or failure) for this shared
    // event dispatch.
    const RequestID = await ScriptExecutionManager.AddInternalTaskToQueue(
      UUID,
      `${INTEGRATED_EVENT_PREFIX}${EventID}`
    );
    if (!RequestID) {
      Summary.failed.push({ UUID, message: 'Failed to queue event' });
      continue;
    }
    Summary.queued += 1;

    const Action =
      Array.isArray(Client.IntegratedActions) &&
      Client.IntegratedActions.find((A) => A && A.ID === EventID);
    if (!Action) {
      const Message = `Event "${EventID}" not available on client`;
      await ScriptExecutionManager.Complete(RequestID, Message);
      Summary.failed.push({ UUID, message: Message });
      continue;
    }

    if (!Client.Online) {
      const Message = 'Client is not online';
      await ScriptExecutionManager.Complete(RequestID, Message);
      Summary.failed.push({ UUID, message: Message });
      continue;
    }

    Logger.log('TriggerIntegratedEvent dispatch', { EventID, UUID, RequestID });
    io.to(UUID).emit('TriggerIntegratedEvent', RequestID, EventID);
    Summary.dispatched += 1;

    // Fire-and-forget actions complete as soon as they are dispatched.
    if (!Action.HasFeedback) {
      await ScriptExecutionManager.Complete(RequestID, null);
      continue;
    }

    // The client self-resolves its handler at TimeoutMs and reports that
    // outcome, so the watchdog waits a grace period beyond it and only fires
    // for a device that has gone silent entirely.
    const HandlerTimeout =
      typeof Action.TimeoutMs === 'number' && Number.isFinite(Action.TimeoutMs)
        ? Action.TimeoutMs
        : INTEGRATED_EVENT_DEFAULT_TIMEOUT_MS;
    ScriptExecutionManager.SetTimeout(
      RequestID,
      HandlerTimeout + INTEGRATED_EVENT_TIMEOUT_GRACE_MS,
      'Integrated event'
    );

    // Unlike a script, which waits its turn in the client's queue, an event is
    // executing on the device the moment it is dispatched. Move the row to the
    // running stage so it shows a spinner rather than a queued hourglass, and
    // so any feedback the handler sends lands on a row that reads as live.
    await ScriptExecutionManager.UpdateProgress(RequestID, 50, 'Running');
  }
  return Summary;
};

// Emit an arbitrary action to many clients with a user-friendly name for the queue UI
Manager.ExecuteBulkRequest = async (
  Action: string,
  Targets: string[],
  ReadableName?: string,
  Options: BulkRequestOptions = {}
) => {
  if (!ReadableName) ReadableName = Action;
  const ResetQueue =
    !Options || typeof Options.resetQueue === 'undefined' ? true : !!Options.resetQueue;
  const Payload =
    Options && Object.prototype.hasOwnProperty.call(Options, 'payload')
      ? Options.payload
      : undefined;
  // Preserve any scripts still queued/running; only clear finished rows.
  if (ResetQueue) await ScriptExecutionManager.ClearSettled();
  for (const UUID of Targets) {
    await Wait(BULK_DISPATCH_DELAY_MS);
    const RequestID = await ScriptExecutionManager.AddInternalTaskToQueue(UUID, ReadableName);
    if (!RequestID) {
      continue;
    }

    const [ClientErr, Client] = await ClientManager.Get(UUID);
    if (ClientErr || !Client) {
      await ScriptExecutionManager.Complete(
        RequestID,
        ClientErr || 'Client not found in internal database'
      );
      continue;
    }

    if (!Client.Online) {
      await ScriptExecutionManager.Complete(RequestID, 'Client is not online');
      continue;
    }

    Logger.log('ExecuteBulkRequest dispatch', { Action, ReadableName, UUID, RequestID });
    (io.to(UUID) as unknown as DynamicEmitter).emit(Action, RequestID, Payload);
  }
};

// Send a message to all sockets in a room (UUID or group ID)
Manager.SendMessageByGroup = async (Group: string, Message: string, Data?: unknown) => {
  try {
    Logger.debug('SendMessageByGroup', { Group, Message });
  } catch {
    /* intentional: debug logging is best-effort */
  }
  return (io.to(Group) as unknown as DynamicEmitter).emit(Message, Data);
};

Manager.SetClientAudioLevel = (UUID: string, Request: AudioLevelRequest) =>
  SendAudioLevel(
    {
      // Socket.IO types a room broadcast with an ack as returning every socket's
      // answer; the structural type here states exactly that, without the
      // generic machinery that cannot express it.
      io: io as unknown as AudioControlIO,
      GetClient: (ID: string) => ClientManager.Get(ID),
    },
    UUID,
    Request
  );

// Wire the Socket.IO namespaces (client agents + Web UI + SDK control API).
SetupClientNamespace(io);
SetupWebUiNamespace(io, Manager);
SetupSdkNamespace(io);

// Give the IdentifyManager the Socket.IO server so it can dispatch identify
// commands to specific client rooms.
IdentifyManager.RegisterIO(io);

// Bind the client/Web UI port. Settles once it is bound, or with the bind error.
// Clients cannot reach a server that does not hold this port, so start-up waits
// on it (see main/client-port-guard.ts) and Bonjour is only started after it:
// advertising a port this process does not hold sends every client to whatever
// does hold it, where they sit "connected" but never appear for adoption.
function Listen(): Promise<void> {
  if (Server.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const Attempt = { resolve, reject };
    PendingListen = Attempt;
    // listen() attaches its callback as a 'listening' listener, and a failed
    // attempt's stays attached: it fires again when a later retry succeeds.
    // Only the attempt still pending may act on it.
    Server.listen(Config.Application.Port, () => {
      if (PendingListen !== Attempt) return;
      PendingListen = null;
      Logger.log(`Socket.IO server running on port ${Config.Application.Port}`);
      Attempt.resolve();
    });
  });
}

// Bound on load, as before; start-up picks the outcome up via WhenListening().
const InitialListen = Listen();
// The failure is handled by whoever awaits WhenListening(); this only stops it
// being reported as unhandled before then.
InitialListen.catch(() => {});

function WhenListening(): Promise<void> {
  return InitialListen;
}

export { Manager, WhenListening, Listen };
