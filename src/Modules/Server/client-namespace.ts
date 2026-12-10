// ShowTrak client Socket.IO namespace (default namespace)
// Handles the lifecycle of connected ShowTrak client agents: presence,
// heartbeats, system/USB/network telemetry, script execution responses, and
// disconnect cleanup.
//
// Every inbound event carries untrusted network input, so each handler is
// registered through GuardedOn: the SocketValidation validator runs first
// (invalid payloads are logged, rate-limited per socket, and dropped) and the
// handler body is exception-guarded so a malformed event can never become an
// unhandled rejection.
import type { Server, Socket } from 'socket.io';
import type { ClientToServerEvents, ServerToClientEvents } from '@showtrak/protocol';
import type { USBDevice } from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { RejectionBackoff } from './rejection-backoff';
import { Manager as AdoptionManager } from '../AdoptionManager';
import { Manager as ClientManager } from '../ClientManager';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as ScriptExecutionManager } from '../ScriptExecutionManager';
import { Manager as ServerIdentityManager } from '../ServerIdentity';
import { Manager as IdentifyManager } from '../IdentifyManager';
import { Manager as SocketValidation } from '../SocketValidation';
import { Manager as SettingsManager } from '../SettingsManager';
import { Manager as VariableManager } from '../VariableManager';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as SecureTransport } from '../SecureTransport';
import { Manager as TerminalManager } from '../TerminalManager';
import { Manager as ElevationManager } from '../ElevationManager';
import { IsObject } from '@showtrak/protocol/common';
import { IsEncryptedSocket } from '../SecureTransport/listener';
import {
  BuildSecureOffer,
  GetClientEncryptionMode,
  JudgeClientTransport,
} from '../SecureTransport/policy';
import type { ClientEncryptionMode } from '../SecureTransport/policy';
import {
  recordClientApplicationHistorySamples,
  recordClientUSBHistorySamples,
  recordClientDisplayHistorySamples,
  recordClientAudioHistorySamples,
  recordClientNetworkHistorySamples,
} from '../../main/monitoring-history';

// The connection handler stamps per-connection state directly onto the socket.
// Augment the socket.io Socket type so those properties are typed everywhere the
// default namespace touches them.
declare module 'socket.io' {
  interface Socket {
    UUID: string;
    Adopted: boolean;
    ExpectedServerIdentity: string;
    IP: string;
    /** The connection arrived over TLS. */
    Encrypted: boolean;
    /** Refused by the client-encryption setting: only the capability reply is served. */
    Blocked: boolean;
    /** When the client said it is about to reconnect over TLS (ms since epoch). */
    SecureHandoffAt: number;
  }
}

// How long a client that announced a switch to TLS is given to come back before
// the gap is treated as a disconnect.
const SECURE_HANDOFF_WINDOW_MS = 10_000;
const SECURE_HANDOFF_GRACE_SECONDS = 8;
// After the setting becomes Required, connected clients that can encrypt are
// told and given this long to switch before the ones still on plain HTTP are
// dropped (they reconnect, and are then refused).
const REQUIRED_SWITCH_GRACE_MS = 15_000;

// The default-namespace socket, bound to the shared client wire contract.
type ClientSocket = Socket<ClientToServerEvents, ServerToClientEvents>;
// What the server acknowledges a client's request with, as the contract declares
// it: the payload of the event's callback (GetScripts' catalog, and so on).
type AckPayloadOf<Event extends keyof ClientToServerEvents> =
  Parameters<ClientToServerEvents[Event]> extends [(payload: infer Payload) => void]
    ? Payload
    : never;
// The Socket.IO server bound to the same contract.
type ClientNamespaceServer = Server<ClientToServerEvents, ServerToClientEvents>;

const Logger = CreateLogger('WebServer');

// Log the first few validation failures per event per socket, then sample, so
// a misbehaving client cannot flood the log.
const VALIDATION_LOG_LIMIT = 3;
const VALIDATION_LOG_SAMPLE_EVERY = 100;

function makeValidationFailureLogger(socket: ClientSocket) {
  const counts = new Map<string, number>();
  return (event: string, error: unknown) => {
    const count = (counts.get(event) || 0) + 1;
    counts.set(event, count);
    if (count <= VALIDATION_LOG_LIMIT || count % VALIDATION_LOG_SAMPLE_EVERY === 0) {
      const message = error instanceof Error ? error.message : String(error);
      Logger.warn(
        `Dropped invalid '${event}' payload from ${socket.UUID || socket.id}: ${message}` +
          (count > VALIDATION_LOG_LIMIT ? ` (${count} total)` : '')
      );
    }
  };
}

// Register an exception-guarded, validated event handler.
// `validate` receives the raw event args and returns the normalized argument
// array for `handler` (throwing drops the event). Passing null skips
// validation for events that carry no payload.
function makeGuardedOn(
  socket: ClientSocket,
  logValidationFailure: (event: string, error: unknown) => void
) {
  /**
   * Tail of the serialized telemetry chain for this socket.
   *
   * Socket.IO dispatches a connection's events in arrival order, but it does not
   * await the listener, so two async handlers dispatched back to back can both
   * begin, suspend at their first `await ClientManager.Get(...)`, and then apply
   * their mutations in either order. That is harmless while every event replaces
   * the whole list, and not harmless at all once incremental deltas are in play:
   * a full-list resync overtaking the delta that followed it would silently undo
   * the newer change until the next resync.
   *
   * Handlers registered with `{ serial: true }` are chained here so their bodies
   * run strictly in the order the events arrived. Everything else (script
   * responses, identify, launch config) is unaffected.
   */
  let telemetryTail: Promise<unknown> = Promise.resolve();

  // The handler's parameters and the validator's result are one type (`| []`
  // makes the validator's array literal infer as a tuple), so a handler cannot
  // annotate its payload as a shape the validator never produced.
  return function GuardedOn<Args extends unknown[] | []>(
    // A client event the contract declares ('disconnect' is Socket.IO's own).
    event: keyof ClientToServerEvents | 'disconnect',
    validate: ((...args: unknown[]) => Args) | null,
    handler: (...args: Args) => unknown,
    options: { serial?: boolean } = {}
  ) {
    // Events are registered dynamically by name (some are reserved, e.g.
    // 'disconnect'), so the strictly-typed `on` is widened to a string-keyed
    // registrar for this single dispatch point. `.bind(socket)` is REQUIRED:
    // extracting the method reference alone detaches `this`, and Socket.IO's
    // `on` dereferences `this._events` internally (crashes on an unbound call).
    const register = socket.on.bind(socket) as (
      event: string,
      listener: (...args: unknown[]) => void
    ) => void;
    register(event, async (...args: unknown[]) => {
      let normalized: unknown[] = args;
      if (validate) {
        try {
          normalized = validate(...args);
        } catch (error) {
          logValidationFailure(event, error);
          return;
        }
      }
      const run = async () => {
        try {
          await (handler as (...args: unknown[]) => unknown)(...normalized);
        } catch (e) {
          Logger.error(`${event} handler error for`, socket.UUID || socket.id, e);
        }
      };
      if (!options.serial) return run();
      // `run` swallows its own failures, so the chain can never be poisoned;
      // the second argument is belt-and-braces against an unexpected rejection.
      telemetryTail = telemetryTail.then(run, run);
      await telemetryTail;
    });
  };
}

/**
 * Drop a client's connection so that it comes straight back and is judged
 * afresh.
 *
 * Deliberately the transport, not `socket.disconnect()`: a Socket.IO client
 * treats a disconnect the server asked for as final and does not reconnect,
 * which would leave every client version waiting for a restart. A connection
 * that simply closes is one it retries on its own.
 */
function Bounce(socket: ClientSocket): void {
  try {
    socket.conn.close();
  } catch {
    /* intentional: already closing */
  }
}

// Wire the default namespace (ShowTrak client agents) onto the Socket.IO server.
function SetupClientNamespace(io: ClientNamespaceServer) {
  const localServerIdentity = ServerIdentityManager.GetIdentityToken();
  const IdentityRejections = new RejectionBackoff();
  const EncryptionRejections = new RejectionBackoff();

  // The client-encryption setting, kept here so a new connection can be judged
  // without waiting on anything (its first events arrive straight away).
  let EncryptionMode: ClientEncryptionMode = 'preferred';
  let RequiredSwitchTimer: NodeJS.Timeout | null = null;
  const LoadEncryptionMode = async () => {
    EncryptionMode = await GetClientEncryptionMode();
    return EncryptionMode;
  };
  LoadEncryptionMode().catch(() => {});

  // The operator changed the setting: tell every connected client what is on
  // offer now, and re-judge the ones the change affects.
  BroadcastManager.on('ClientEncryptionChanged', () => {
    (async () => {
      const Previous = EncryptionMode;
      const Mode = await LoadEncryptionMode();
      if (Mode === Previous) return;
      Logger.log(`Client encryption is now ${Mode}`);
      if (RequiredSwitchTimer) {
        clearTimeout(RequiredSwitchTimer);
        RequiredSwitchTimer = null;
      }
      for (const socket of io.sockets.sockets.values()) {
        socket.emit('SecurePolicy', BuildSecureOffer(Mode, socket.Encrypted));
        // A refused client reconnects and is judged under the new setting.
        if (socket.Blocked) Bounce(socket);
      }
      if (Mode !== 'required') return;
      RequiredSwitchTimer = setTimeout(() => {
        RequiredSwitchTimer = null;
        if (EncryptionMode !== 'required') return;
        for (const socket of io.sockets.sockets.values()) {
          if (socket.Adopted && !socket.Encrypted && !socket.Blocked) Bounce(socket);
        }
      }, REQUIRED_SWITCH_GRACE_MS);
      if (typeof RequiredSwitchTimer.unref === 'function') RequiredSwitchTimer.unref();
    })().catch((Err) => Logger.error('Failed to apply the client encryption setting:', Err));
  });

  // The operator reset a client's key: drop its connections so it reconnects
  // and its next key is taken on trust.
  BroadcastManager.on('ClientEncryptionKeyReset', (UUID: unknown) => {
    if (typeof UUID !== 'string' || !UUID) return;
    for (const socket of io.sockets.sockets.values()) {
      if (socket.UUID === UUID) Bounce(socket);
    }
  });

  // Per-connection lifecycle
  io.on('connection', async (socket) => {
    try {
      Logger.log('Incoming socket connection', {
        id: socket.id,
        address: socket.handshake && socket.handshake.address,
        query: socket.handshake && socket.handshake.query,
        headers: socket.handshake &&
          socket.handshake.headers && {
            'x-forwarded-for': socket.handshake.headers['x-forwarded-for'],
          },
      });
    } catch {
      /* intentional: connection logging is best-effort */
    }
    // Expect clients to provide a UUID and whether they believe they are
    // adopted. The UUID is constrained to a room/selector-safe identifier:
    // it flows into Socket.IO rooms, DOM ids and data-uuid attributes.
    try {
      socket.UUID = SocketValidation.HandshakeUUID(
        socket.handshake && socket.handshake.query && socket.handshake.query.UUID
      );
    } catch (error) {
      Logger.warn(
        `Rejected socket ${socket.id}: ${error instanceof Error ? error.message : String(error)}`
      );
      return socket.disconnect(true);
    }
    socket.Adopted = socket.handshake.query.Adopted === 'true' ? true : false;
    socket.ExpectedServerIdentity =
      typeof socket.handshake.query.ExpectedServerIdentity === 'string'
        ? socket.handshake.query.ExpectedServerIdentity.trim()
        : '';
    Logger.log(
      `Client Connected As ${socket.UUID} ${socket.Adopted ? '(Adopted)' : '(Pending Adoption)'}`
    );
    // Join a room keyed by UUID so we can message specific clients
    socket.join(socket.UUID);

    // IP
    socket.IP = socket.handshake.address;
    if (socket.IP.startsWith('::ffff:')) {
      socket.IP = socket.IP.substring(7); // Remove IPv6 prefix if present
    }
    socket.Encrypted = IsEncryptedSocket(socket.request && socket.request.socket);
    socket.Blocked = false;
    socket.SecureHandoffAt = 0;

    const logValidationFailure = makeValidationFailureLogger(socket);
    const GuardedOn = makeGuardedOn(socket, logValidationFailure);

    // A malformed vital is dropped rather than failing the heartbeat, but the
    // client is still wrong and we want to know. Heartbeats arrive every
    // second, so each distinct problem is reported once per connection.
    const WarnedVitals = new Set<string>();
    const WarnVitals = (Message: string) => {
      if (WarnedVitals.has(Message)) return;
      WarnedVitals.add(Message);
      Logger.warn(`Dropped vitals from ${socket.UUID}: ${Message}`);
    };

    // If the client claims adoption, verify against our DB to prevent drift
    if (socket.Adopted) {
      if (
        socket.ExpectedServerIdentity &&
        localServerIdentity &&
        socket.ExpectedServerIdentity !== localServerIdentity
      ) {
        // Repeats are held back (see rejection-backoff.ts): older clients
        // reconnect straight back after this, in a tight loop.
        const Delay = IdentityRejections.NextDelayMs(socket.UUID);
        const Count = IdentityRejections.Count(socket.UUID);
        // Logged on the first rejection and then sparsely, not on every retry.
        if (Count <= 3 || Count % 20 === 0) {
          Logger.warn('Adopted client server identity mismatch; rejecting adoption claim', {
            UUID: socket.UUID,
            expected: socket.ExpectedServerIdentity,
            actual: localServerIdentity,
            ...(Count > 1 ? { repeats: Count, delayMs: Delay } : {}),
          });
        }
        const SendUnadopt = () => {
          if (!socket.connected) return;
          socket.emit('Unadopt', {
            Reason: 'server_identity_mismatch',
            ServerIdentity: localServerIdentity,
          });
        };
        if (Delay > 0) {
          const Timer = setTimeout(SendUnadopt, Delay);
          socket.on('disconnect', () => clearTimeout(Timer));
        } else {
          SendUnadopt();
        }
        return;
      }

      const IsInDatabase = await ClientManager.Exists(socket.UUID);
      if (!IsInDatabase) {
        Logger.warn('Client is adopted but not found in the database:', socket.UUID);
        Logger.warn('Unadopting Client');
        socket.emit('Unadopt', {
          Reason: 'client_missing_in_server_database',
          ServerIdentity: localServerIdentity,
        });
      } else {
        // A client this server has adopted: apply the client-encryption
        // setting. (An unknown one carries on as before, so it can be told to
        // unadopt and be adopted again; adoption itself is always plain.)
        const Mode = EncryptionMode;
        const Auth: unknown = socket.handshake.auth;
        const PresentedKey: unknown = IsObject(Auth) ? Auth.ClientKey : undefined;
        const KeyVerdict = socket.Encrypted
          ? SecureTransport.CheckClientKey(socket.UUID, PresentedKey)
          : 'none';
        const Verdict = JudgeClientTransport(Mode, socket.Encrypted, KeyVerdict);
        if (!Verdict.Admit) {
          socket.Blocked = true;
          // Out of the client's room: everything the server sends a client
          // (scripts to run, show variables) is addressed to that room, and a
          // connection that has not been let in must receive none of it. It
          // also stops this socket counting as the client being connected.
          socket.leave(socket.UUID);
          // Logged on the first refusal and then sparsely: an older client
          // keeps its connection open and is not otherwise heard from, but one
          // that reconnects would repeat this every few seconds.
          EncryptionRejections.NextDelayMs(socket.UUID);
          const Count = EncryptionRejections.Count(socket.UUID);
          if (Count <= 3 || Count % 20 === 0) {
            Logger.warn(
              Verdict.Block === 'key'
                ? `Refused client ${socket.UUID}: the key it presented is not the one on record`
                : `Refused client ${socket.UUID}: encryption is required and it connected without it`
            );
          }
          // The one thing a refused client is told is how to encrypt, so a
          // client that can will pin the certificate and come back over TLS.
          // Registered before anything is awaited: the probe is the first
          // thing a client sends.
          GuardedOn(
            'GetServerCapabilities',
            (Callback) => [
              SocketValidation.Ack<AckPayloadOf<'GetServerCapabilities'>>(
                Callback,
                'GetServerCapabilities'
              ),
            ],
            async (Callback) => {
              const Offer = BuildSecureOffer(EncryptionMode, socket.Encrypted);
              Callback({
                Deltas: false,
                ExecutionOutput: false,
                ...(Offer ? { Secure: Offer } : {}),
              });
            }
          );
          GuardedOn('disconnect', null, async () => {
            // The client is no longer here being refused, unless another of
            // its connections still is. (One that was let in since has already
            // cleared the block.)
            for (const Other of io.sockets.sockets.values()) {
              if (Other !== socket && Other.Blocked && Other.UUID === socket.UUID) return;
            }
            await ClientManager.SetTransport(socket.UUID, { Block: null });
          });
          await ClientManager.SetTransport(socket.UUID, { Block: Verdict.Block });
          return;
        }
        if (Verdict.TrustKey) {
          SecureTransport.TrustClientKey(socket.UUID, PresentedKey);
          if (Verdict.KeyReplaced) {
            Logger.warn(
              `Client ${socket.UUID} presented a new key; replacing the one on record ` +
                '(it was reset or adopted again)'
            );
            void ClientManager.NoteEncryptionKeyReplaced(socket.UUID);
          }
        }
        // Not awaited: the handlers below must be in place before the
        // client's first events arrive.
        ClientManager.SetTransport(socket.UUID, {
          Encrypted: socket.Encrypted,
          Block: null,
        }).catch((err) => Logger.error('Failed to record client transport:', err));
      }
    }

    // The client is about to drop this plain connection and come back over
    // TLS. Remembered so the disconnect handler can bridge the gap.
    GuardedOn('SecureHandoff', null, (Callback: unknown) => {
      socket.SecureHandoffAt = Date.now();
      if (typeof Callback === 'function') (Callback as () => void)();
    });

    // Unadopted devices send presence to appear in the adoption list
    GuardedOn(
      'AdoptionHeartbeat',
      (Data) => [SocketValidation.AdoptionHeartbeat(Data)],
      async (Data) => {
        // Guard against stale/incorrect client state so adopted devices never
        // reappear in the pending-adoption lane.
        if (socket.Adopted) {
          AdoptionManager.RemoveClientPendingAdoption(socket.UUID);
          return;
        }

        const IsAlreadyAdopted = await ClientManager.Exists(socket.UUID);
        if (IsAlreadyAdopted) {
          AdoptionManager.RemoveClientPendingAdoption(socket.UUID);
          if (!socket.Adopted) {
            socket.Adopted = true;
            // With the certificate, so the client can pin it now and make its
            // first adopted connection an encrypted one. Older clients ignore
            // the payload; with encryption off there is none, as before.
            const Offer = BuildSecureOffer(EncryptionMode, false);
            if (Offer) socket.emit('Adopt', { Secure: Offer });
            else socket.emit('Adopt');
          }
          return;
        }

        await AdoptionManager.AddClientPendingAdoption(socket.UUID, socket.IP, Data);
      }
    );

    GuardedOn(
      'GetScripts',
      (Callback) => [SocketValidation.Ack<AckPayloadOf<'GetScripts'>>(Callback, 'GetScripts')],
      async (Callback) => {
        Logger.log(`Client ${socket.UUID} requested scripts.`);
        // The current catalog (ScriptCatalogEntry), which every client reads as
        // the wire generation it is (ScriptCatalogWireEntry).
        const Scripts = await ScriptManager.GetScripts();
        Callback(Scripts);
      }
    );

    // Per-client run-on-launch config. The client caches the result to disk and
    // executes it on its NEXT process launch (decoupled from this connection).
    // Integrated / unadopted clients get a null config.
    GuardedOn(
      'GetLaunchConfig',
      (Callback) => [
        SocketValidation.Ack<AckPayloadOf<'GetLaunchConfig'>>(Callback, 'GetLaunchConfig'),
      ],
      async (Callback) => {
        // Global toggle for the on-screen abort countdown, applied to every
        // client's launch config so the operator controls it from one place.
        const ShowCountdown = !!(await SettingsManager.GetValue('CLIENT_SHOW_LAUNCH_COUNTDOWN'));
        const [Err, Client] = await ClientManager.Get(socket.UUID);
        if (Err || !Client || Client.Integrated === true) {
          return Callback({ ScriptID: null, DelaySeconds: null, ShowCountdown });
        }
        Callback({
          ScriptID: Client.RunOnLaunchScriptID ?? null,
          DelaySeconds: Client.RunOnLaunchDelaySeconds ?? null,
          ShowCountdown,
        });
      }
    );

    // Resolved show variables for this client. Fetched once per connection,
    // before the run-on-launch sequence hands off, so an auto-start script sees
    // exactly what a server-dispatched one would. Subsequent changes arrive as
    // 'SetVariables' pushes rather than by re-asking.
    //
    // Integrated clients run no local agent and execute no scripts, so they get
    // an empty set rather than the show's variables.
    GuardedOn(
      'GetVariables',
      (Callback) => [SocketValidation.Ack<AckPayloadOf<'GetVariables'>>(Callback, 'GetVariables')],
      async (Callback) => {
        const [Err, Client] = await ClientManager.Get(socket.UUID);
        if (Err || !Client || Client.Integrated === true) {
          return Callback({ Environment: {}, Exported: [] });
        }
        Callback(await VariableManager.GetPayload(socket.UUID));
      }
    );

    // Integrated clients declare their catalog of actions (events) on
    // connection (and whenever it changes) via the ShowTrak Integration SDK.
    GuardedOn(
      'RegisterActions',
      (Actions) => [SocketValidation.RegisterActions(Actions)],
      async (Actions: unknown[]) => {
        const [Err, Normalized] = await ClientManager.SetIntegratedActions(socket.UUID, Actions);
        if (Err) {
          Logger.warn(`RegisterActions failed for ${socket.UUID}: ${Err}`);
          return;
        }
        Logger.log(
          `Integrated client ${socket.UUID} registered ${
            Normalized ? Normalized.length : 0
          } action(s)`
        );
      }
    );

    // Feedback path for integrated events that declared HasFeedback=true. The
    // RequestID maps back to the queued execution entry created at dispatch.
    GuardedOn(
      'IntegratedEventResponse',
      (RequestID, Error) => [
        SocketValidation.RequestID(RequestID),
        SocketValidation.ExecutionError(Error),
      ],
      (RequestID: string, Error: string | null) => {
        Logger.log(`Received Integrated Event Response for RequestID: ${RequestID}`);
        ScriptExecutionManager.Complete(RequestID, Error).catch((err) =>
          Logger.error('Failed to complete integrated event execution:', err)
        );
      }
    );

    // Optional progress line pushed by an integrated event while it runs. It
    // only moves the row's status text (the bar keeps whatever progress it
    // had) and is dropped once the event settles.
    GuardedOn(
      'IntegratedEventFeedback',
      (RequestID, Message) => [
        SocketValidation.RequestID(RequestID),
        SocketValidation.IntegratedEventFeedback(Message),
      ],
      async (RequestID: string, Message: string) => {
        // Unlike the response path, feedback is unsolicited and repeatable, so
        // check the row belongs to the client sending it before trusting it.
        const Execution = await ScriptExecutionManager.GetExecution(RequestID);
        if (!Execution || !Execution.Client || Execution.Client.UUID !== socket.UUID) {
          Logger.warn(`IntegratedEventFeedback for a foreign RequestID from ${socket.UUID}`);
          return;
        }
        ScriptExecutionManager.UpdateProgress(RequestID, null, Message).catch((err) =>
          Logger.error('Failed to update integrated event feedback:', err)
        );
      }
    );

    // Integrated clients can self-report a health state via the SDK
    // (ShowTrak.SetState). ONLINE clears any degraded reason; DEGRADED records an
    // optional reason. OFFLINE is not accepted from the client.
    GuardedOn(
      'SetIntegratedState',
      (State, Message) => SocketValidation.IntegratedState(State, Message),
      async (State: string, Message: string | null) => {
        const [Err] = await ClientManager.SetIntegratedState(socket.UUID, State, Message);
        if (Err) Logger.warn(`SetIntegratedState failed for ${socket.UUID}: ${Err}`);
      }
    );

    // A client that believes it is adopted but has no row here (the show file
    // changed, or its row went while it stayed connected) never sees the
    // connect-time Unadopt, so it keeps heartbeating. List it for adoption with
    // what it has reported instead; adopting it creates the row, and its next
    // heartbeat then lands normally and takes it off the list.
    let Reported: { Hostname: string | null; OperatingSystem: string | null } = {
      Hostname: null,
      OperatingSystem: null,
    };
    let ListedFromHeartbeat = false;
    let LastHeartbeatVersion: string | null = null;
    // The version the pending entry was last refreshed with. An unknown client
    // heartbeats every second; once it is listed, only a new version (or a
    // SystemInfo report, handled there) is anything to refresh.
    let ListedVersion: string | null = null;

    const ListUnknownClient = () =>
      AdoptionManager.AddClientPendingAdoption(socket.UUID, socket.IP, {
        BootTime: null,
        Hostname: Reported.Hostname,
        OperatingSystem: Reported.OperatingSystem,
        Version: LastHeartbeatVersion,
        ServerIdentity: null,
      });

    GuardedOn(
      'Heartbeat',
      (Data) => [SocketValidation.Heartbeat(Data, WarnVitals)],
      async (Data) => {
        LastHeartbeatVersion = Data.Version;
        const [Err] = await ClientManager.Heartbeat(socket.UUID, Data, socket.IP);
        if (!Err) {
          // Two machines connected as this one client both keep doing this.
          ClientManager.NoteHeartbeatSource(socket.UUID, socket.id, socket.IP);
          if (ListedFromHeartbeat) {
            ListedFromHeartbeat = false;
            if (AdoptionManager.IsPendingAdoption(socket.UUID)) {
              AdoptionManager.RemoveClientPendingAdoption(socket.UUID);
            }
          }
          return;
        }
        if (await ClientManager.Exists(socket.UUID)) {
          Logger.error('Heartbeat failed for', socket.UUID, Err);
          return;
        }
        if (!ListedFromHeartbeat) {
          // Once per connection: the client keeps heartbeating every second.
          ListedFromHeartbeat = true;
          Logger.warn(
            `Heartbeat from unknown client ${socket.UUID}; listing it as pending adoption`
          );
        } else if (
          ListedVersion === LastHeartbeatVersion &&
          AdoptionManager.IsPendingAdoption(socket.UUID)
        ) {
          return;
        }
        ListedVersion = LastHeartbeatVersion;
        await ListUnknownClient();
      }
    );

    GuardedOn(
      'SystemInfo',
      (Data) => [SocketValidation.SystemInfo(Data)],
      async (Data) => {
        Reported = { Hostname: Data.Hostname, OperatingSystem: Data.OperatingSystem };
        const [Err] = await ClientManager.SystemInfo(socket.UUID, Data, socket.IP);
        if (Err && ListedFromHeartbeat) await ListUnknownClient();
      }
    );

    GuardedOn(
      'USBDeviceList',
      (DeviceList) => [SocketValidation.USBDeviceList(DeviceList)],
      async (DeviceList: ReturnType<typeof SocketValidation.USBDeviceList>) => {
        Logger.debug(
          `USB Device list received from ${socket.UUID} (${DeviceList.length} ${
            DeviceList.length === 1 ? 'Device' : 'Devices'
          })`
        );
        await ClientManager.SetUSBDeviceList(socket.UUID, DeviceList);
        const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
        if (!ClientErr && Client) recordClientUSBHistorySamples(Client);
      },
      { serial: true }
    );

    GuardedOn(
      'USBDeviceConnected',
      (Device) => [SocketValidation.USBDevice(Device)],
      async (Device: USBDevice) => {
        Logger.log(
          `USB Device Connected to ${socket.UUID} (${Device.ManufacturerName} ${Device.ProductName})`
        );
        await ClientManager.USBDeviceAdded(socket.UUID, Device);
        const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
        if (!ClientErr && Client) recordClientUSBHistorySamples(Client);
      },
      { serial: true }
    );

    GuardedOn(
      'USBDeviceDisconnected',
      (Device) => [SocketValidation.USBDevice(Device)],
      async (Device: USBDevice) => {
        Logger.log(
          `USB Device Disconnected from ${socket.UUID} (${Device.ManufacturerName} ${Device.ProductName})`
        );
        await ClientManager.USBDeviceRemoved(socket.UUID, Device);
        const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
        if (!ClientErr && Client) recordClientUSBHistorySamples(Client);
      },
      { serial: true }
    );

    GuardedOn(
      'DisplayList',
      (DisplayList) => [SocketValidation.DisplayList(DisplayList)],
      async (DisplayList: ReturnType<typeof SocketValidation.DisplayList>) => {
        Logger.debug(
          `Display list received from ${socket.UUID} (${DisplayList.length} ${
            DisplayList.length === 1 ? 'Display' : 'Displays'
          })`
        );
        await ClientManager.SetDisplayList(socket.UUID, DisplayList);
        const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
        if (!ClientErr && Client) recordClientDisplayHistorySamples(Client);
      },
      { serial: true }
    );

    GuardedOn(
      'NetworkInterfaces',
      (Interfaces) => [SocketValidation.NetworkInterfaces(Interfaces)],
      async (Interfaces: ReturnType<typeof SocketValidation.NetworkInterfaces>) => {
        Logger.debug(
          `Network interfaces received from ${socket.UUID} (${Interfaces.length} interfaces)`
        );
        await ClientManager.SetNetworkInterfaces(socket.UUID, Interfaces);
        const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
        if (!ClientErr && Client) recordClientNetworkHistorySamples(Client);
      },
      { serial: true }
    );

    GuardedOn(
      'RunningApplications',
      (Snapshot) => [SocketValidation.RunningApplications(Snapshot)],
      async (Snapshot) => {
        Logger.debug(
          `Running applications received from ${socket.UUID} (${Snapshot.Items.length} items)`
        );
        await ClientManager.SetRunningApplications(socket.UUID, Snapshot);
        const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
        if (!ClientErr && Client) {
          recordClientApplicationHistorySamples(Client, Snapshot.SampledAt);
          recordClientUSBHistorySamples(Client, Snapshot.SampledAt);
          recordClientDisplayHistorySamples(Client, Snapshot.SampledAt);
          recordClientAudioHistorySamples(Client, Snapshot.SampledAt);
          recordClientNetworkHistorySamples(Client, Snapshot.SampledAt);
        }
      },
      { serial: true }
    );

    GuardedOn(
      'AudioDevices',
      (Snapshot) => [SocketValidation.AudioDevices(Snapshot)],
      async (Snapshot: ReturnType<typeof SocketValidation.AudioDevices>) => {
        Logger.debug(
          `Audio devices received from ${socket.UUID} (${Snapshot.Endpoints.length} endpoints)`
        );
        await ClientManager.SetAudioDevices(socket.UUID, Snapshot);
        const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
        if (!ClientErr && Client) recordClientAudioHistorySamples(Client);
      },
      { serial: true }
    );

    // Battery, mains and sleep/resume, and temperatures (clients from 3.27.0).
    // Serialized so a "going to sleep" report and the one sent on waking are
    // judged in the order the client sent them.
    GuardedOn(
      'PowerStatus',
      (Snapshot) => [SocketValidation.PowerStatus(Snapshot)],
      async (Snapshot: ReturnType<typeof SocketValidation.PowerStatus>) => {
        Logger.debug(`Power status received from ${socket.UUID}`);
        await ClientManager.SetPowerStatus(socket.UUID, Snapshot);
      },
      { serial: true }
    );

    GuardedOn(
      'Temperatures',
      (Snapshot) => [SocketValidation.Temperatures(Snapshot)],
      async (Snapshot: ReturnType<typeof SocketValidation.Temperatures>) => {
        Logger.debug(
          `Temperatures received from ${socket.UUID} (${Snapshot.Sensors.length} sensors)`
        );
        await ClientManager.SetTemperatures(socket.UUID, Snapshot);
      },
      { serial: true }
    );

    // Mounted volumes (clients from 3.28.0).
    GuardedOn(
      'StorageVolumes',
      (Snapshot) => [SocketValidation.StorageVolumes(Snapshot)],
      async (Snapshot: ReturnType<typeof SocketValidation.StorageVolumes>) => {
        Logger.debug(
          `Storage volumes received from ${socket.UUID} (${Snapshot.Volumes.length} volumes)`
        );
        await ClientManager.SetStorageVolumes(socket.UUID, Snapshot);
      },
      { serial: true }
    );

    /**
     * Capability handshake.
     *
     * A client asks once per connection what this server understands, and only
     * starts sending `*Delta` events if the reply says so. A server that predates
     * this event simply never invokes the acknowledgement, and the client stays on
     * full-list reporting, which is why the client must treat "no reply" as
     * "no deltas" rather than applying a default.
     */
    GuardedOn(
      'GetServerCapabilities',
      (Callback) => [
        SocketValidation.Ack<AckPayloadOf<'GetServerCapabilities'>>(
          Callback,
          'GetServerCapabilities'
        ),
      ],
      async (Callback) => {
        // ExecutionOutput: newer clients stream a running script's console
        // (ScriptExecutionOutput) only to servers that advertise this.
        // Secure: how to encrypt this connection (see SecureTransport). Left
        // out entirely when nothing is offered, so the reply is what it was.
        const Offer = BuildSecureOffer(EncryptionMode, socket.Encrypted);
        // Terminal: this server understands the Live Terminal events. Said
        // whether or not the feature is switched on, so a client's answer is
        // already here when the operator switches it on.
        // Elevation: this server can ask for a script to be run as
        // administrator, and wants to know whether the client can.
        Callback({
          Deltas: true,
          ExecutionOutput: true,
          Terminal: true,
          Elevation: true,
          ...(Offer ? { Secure: Offer } : {}),
        });
      }
    );

    // --- Incremental telemetry ---------------------------------------------
    // Each delta amends the state its full-list counterpart above replaces. They
    // are serialized with those handlers so a resync can never be overtaken by a
    // delta that was sent after it.

    GuardedOn(
      'NetworkInterfaceDelta',
      (Delta) => [SocketValidation.NetworkInterfaceDelta(Delta)],
      async (Delta: ReturnType<typeof SocketValidation.NetworkInterfaceDelta>) => {
        Logger.debug(
          `Network interface delta from ${socket.UUID} (+${Delta.Added.length} -${Delta.Removed.length} ~${Delta.Changed.length})`
        );
        await ClientManager.ApplyNetworkInterfaceDelta(socket.UUID, Delta);
        const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
        if (!ClientErr && Client) recordClientNetworkHistorySamples(Client);
      },
      { serial: true }
    );

    GuardedOn(
      'DisplayDelta',
      (Delta) => [SocketValidation.DisplayDelta(Delta)],
      async (Delta: ReturnType<typeof SocketValidation.DisplayDelta>) => {
        Logger.debug(
          `Display delta from ${socket.UUID} (+${Delta.Added.length} -${Delta.Removed.length} ~${Delta.Changed.length})`
        );
        await ClientManager.ApplyDisplayDelta(socket.UUID, Delta);
        const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
        if (!ClientErr && Client) recordClientDisplayHistorySamples(Client);
      },
      { serial: true }
    );

    GuardedOn(
      'ApplicationDelta',
      (Delta) => [SocketValidation.ApplicationDelta(Delta)],
      async (Delta: ReturnType<typeof SocketValidation.ApplicationDelta>) => {
        Logger.debug(
          `Application delta from ${socket.UUID} (+${Delta.Started.length} -${Delta.Stopped.length} ~${Delta.Changed.length})`
        );
        await ClientManager.ApplyApplicationDelta(socket.UUID, Delta);
        const [ClientErr, Client] = await ClientManager.Get(socket.UUID);
        if (!ClientErr && Client) {
          recordClientApplicationHistorySamples(Client, Delta.SampledAt);
        }
      },
      { serial: true }
    );

    // Cleanup on disconnect: clear adoption entry and mark offline (after the
    // client's grace period, if it has one).
    GuardedOn('disconnect', null, async (reason: unknown) => {
      // First, and whatever else is connected: a Live Terminal session lives on
      // this one connection and ends with it.
      try {
        TerminalManager.HandleDisconnect(socket);
      } catch (Err) {
        Logger.error('Failed to end terminal sessions on disconnect:', Err);
      }
      // The same for what it said about administrator rights: the next
      // connection says it again.
      try {
        ElevationManager.HandleDisconnect(socket);
      } catch (Err) {
        Logger.error('Failed to clear administrator availability on disconnect:', Err);
      }
      if (!socket.UUID) {
        Logger.log('Socket disconnected without UUID:', socket.id, reason);
        return;
      }
      ClientManager.ForgetHeartbeatSource(socket.UUID, socket.id);
      // A reconnecting client can open its new socket before the server notices
      // the old one is gone; a half-open connection only surfaces at the next
      // ping timeout. Socket.IO takes a socket out of its rooms before emitting
      // 'disconnect', so anything still in the UUID room is a live successor:
      // the client is online, and the cleanup below would act on that new
      // connection (an offline flap, a cancelled identify, a dropped adoption).
      const LiveSockets = io.sockets?.adapter?.rooms?.get(socket.UUID)?.size ?? 0;
      if (LiveSockets > 0) {
        Logger.log('Stale client socket closed; a newer connection is live', {
          UUID: socket.UUID,
          reason,
        });
        // What is shown of the connection is whatever was admitted last. When
        // that was this one (two machines connected as one client, one of
        // them leaving), it is the one still here that should be shown.
        for (const Other of io.sockets?.sockets?.values() ?? []) {
          if (Other === socket || Other.UUID !== socket.UUID || Other.Blocked) continue;
          if (typeof Other.Encrypted !== 'boolean') continue;
          await ClientManager.SetTransport(socket.UUID, { Encrypted: Other.Encrypted });
          break;
        }
        return;
      }
      Logger.log('Client disconnected', { UUID: socket.UUID, reason });
      await IdentifyManager.HandleDisconnect(socket.UUID);
      AdoptionManager.RemoveClientPendingAdoption(socket.UUID);
      // A client switching to TLS closes this connection a moment before it
      // opens the next. Give it a few seconds before calling that an outage.
      const HandingOff =
        socket.SecureHandoffAt > 0 &&
        Date.now() - socket.SecureHandoffAt < SECURE_HANDOFF_WINDOW_MS;
      ClientManager.Disconnected(
        socket.UUID,
        HandingOff ? { MinGraceSeconds: SECURE_HANDOFF_GRACE_SECONDS } : {}
      ).catch((err) => Logger.error('Failed to time out client on disconnect:', err));
    });

    // --- Live Terminal (see TerminalManager) ------------------------------------
    // What this client can offer; then, for a session the operator opened on
    // this connection, its output and its end.
    GuardedOn(
      'TerminalAvailability',
      (Availability) => [SocketValidation.TerminalAvailability(Availability)],
      (Availability: ReturnType<typeof SocketValidation.TerminalAvailability>) => {
        if (!socket.Adopted) return;
        TerminalManager.SetAvailability(socket, Availability);
      }
    );
    // --- Administrator rights (see ElevationManager) ------------------------------
    // Whether this client can run a script as administrator on this connection.
    GuardedOn(
      'ElevationAvailability',
      (Availability) => [SocketValidation.ElevationAvailability(Availability)],
      (Availability: ReturnType<typeof SocketValidation.ElevationAvailability>) => {
        if (!socket.Adopted) return;
        ElevationManager.SetAvailability(socket, Availability);
      }
    );

    GuardedOn(
      'TerminalOutput',
      (SessionID, Data) => [
        SocketValidation.TerminalSessionID(SessionID),
        SocketValidation.TerminalOutput(Data),
      ],
      (SessionID: string, Data: string) => {
        TerminalManager.HandleOutput(socket, SessionID, Data);
      }
    );
    GuardedOn(
      'TerminalExit',
      (SessionID, Info) => [
        SocketValidation.TerminalSessionID(SessionID),
        SocketValidation.TerminalExit(Info),
      ],
      (SessionID: string, Info: ReturnType<typeof SocketValidation.TerminalExit>) => {
        TerminalManager.HandleExit(socket, SessionID, Info);
      }
    );

    // Client-initiated stop of identify mode (esc pressed or overlay clicked).
    GuardedOn('IdentifyStopped', null, async () => {
      await IdentifyManager.HandleClientStopped(socket.UUID);
    });

    // The third argument (ScriptExecutionResult: true or null, ExecuteScript only)
    // is not read: the error alone says how the task ended, null meaning success.
    GuardedOn(
      'ScriptExecutionResponse',
      (RequestID, Error) => [
        SocketValidation.RequestID(RequestID),
        SocketValidation.ExecutionError(Error),
      ],
      (RequestID: string, Error: string | null) => {
        Logger.log(`Received Script Execution Response for RequestID: ${RequestID}`);
        ScriptExecutionManager.Complete(RequestID, Error).catch((err) =>
          Logger.error('Failed to complete script execution:', err)
        );
      }
    );

    // A running script's console output (newer clients, only after we have
    // advertised ExecutionOutput). Recorded against the execution for the
    // panel's console view; output for a request that is not this client's,
    // or that has already settled, is dropped by the manager.
    GuardedOn(
      'ScriptExecutionOutput',
      (RequestID, Chunks, Truncated) => [
        SocketValidation.RequestID(RequestID),
        ...SocketValidation.ExecutionOutput(Chunks, Truncated),
      ],
      (
        RequestID: string,
        Chunks: Array<{ Stream: 'stdout' | 'stderr'; Text: string }>,
        Truncated: boolean
      ) => {
        if (!socket.UUID) return;
        ScriptExecutionManager.AppendOutput(RequestID, socket.UUID, Chunks, Truncated);
      }
    );

    GuardedOn(
      'ScriptExecutionProgress',
      (RequestID, Progress, StatusText) => [
        SocketValidation.RequestID(RequestID),
        ...SocketValidation.ExecutionProgress(Progress, StatusText),
      ],
      (RequestID: string, Progress: number, StatusText: string | null) => {
        ScriptExecutionManager.UpdateProgress(RequestID, Progress, StatusText).catch((err) =>
          Logger.error('Failed to update script execution progress:', err)
        );
      }
    );
  });
}

export { SetupClientNamespace };
