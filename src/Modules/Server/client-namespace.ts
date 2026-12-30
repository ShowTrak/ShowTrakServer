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
//
// This file admits a connection and cleans up after it; the handlers it
// registers live beside it, grouped by domain, and are registered in a fixed
// order (./client-namespace-requests, -telemetry and -operations). Who is let
// in is decided in ./client-namespace-admission, and the guarded registration
// itself is ./client-namespace-context.
import { CreateLogger } from '../Logger';
import { RejectionBackoff } from './rejection-backoff';
import { Manager as AdoptionManager } from '../AdoptionManager';
import { Manager as ClientManager } from '../ClientManager';
import { Manager as ServerIdentityManager } from '../ServerIdentity';
import { Manager as IdentifyManager } from '../IdentifyManager';
import { Manager as SocketValidation } from '../SocketValidation';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as TerminalManager } from '../TerminalManager';
import { Manager as FileTransferManager } from '../FileTransferManager';
import { Manager as RemoteDesktopManager } from '../RemoteDesktopManager';
import { Manager as ElevationManager } from '../ElevationManager';
import { IsEncryptedSocket } from '../SecureTransport/listener';
import { CreateClientConnection } from './client-namespace-context';
import type {
  ClientConnection,
  ClientNamespaceServer,
  ClientNamespaceState,
  ClientSocket,
} from './client-namespace-context';
import {
  ApplyClientEncryption,
  ApplyEncryptionChange,
  Bounce,
  BounceUnjudged,
  BounceUnknown,
  ForgetKeyChange,
  LoadEncryptionMode,
  RejectServerIdentityMismatch,
  ReleaseUnknownClient,
  RestoreConnections,
  ServeAdoptionOnly,
} from './client-namespace-admission';
import {
  RegisterCapabilitiesHandler,
  RegisterClientRequestHandlers,
  RegisterIntegratedClientHandlers,
} from './client-namespace-requests';
import {
  RegisterDeltaHandlers,
  RegisterHealthHandlers,
  RegisterHeartbeatHandlers,
  RegisterInventoryHandlers,
} from './client-namespace-telemetry';
import {
  RegisterExecutionHandlers,
  ResumeDeployment,
  RegisterFileTransferHandlers,
  RegisterRemoteDesktopHandlers,
  RegisterTerminalAndElevationHandlers,
} from './client-namespace-operations';

// How long a client that announced a switch to TLS is given to come back before
// the gap is treated as a disconnect.
const SECURE_HANDOFF_WINDOW_MS = 10_000;
const SECURE_HANDOFF_GRACE_SECONDS = 8;
// How long a client that was told it is adopted is given to reconnect as one.
const ADOPTED_RECONNECT_MS = 5_000;

const Logger = CreateLogger('WebServer');

function LogIncomingConnection(socket: ClientSocket): void {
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
}

// Stamp what the client says about itself, and how it reached us, onto the
// socket (see the Socket augmentation in ./client-namespace-context).
function StampConnection(socket: ClientSocket): void {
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
  // Until it is judged as an adopted client (ApplyClientEncryption), and for good
  // if it never is.
  socket.Proven = false;
  socket.Blocked = false;
  socket.SecureHandoffAt = 0;
}

// Cleanup on disconnect: clear adoption entry and mark offline (after the
// client's grace period, if it has one).
function RegisterDisconnectHandler({ Namespace, socket, GuardedOn }: ClientConnection): void {
  const { io } = Namespace;
  GuardedOn('disconnect', null, async (reason: unknown) => {
    // First, and whatever else is connected: a Live Terminal session lives on
    // this one connection and ends with it.
    try {
      TerminalManager.HandleDisconnect(socket);
    } catch (Err) {
      Logger.error('Failed to end terminal sessions on disconnect:', Err);
    }
    // So does a Remote Desktop session, although its picture has a connection of
    // its own: this is the one that proved who the client is.
    try {
      RemoteDesktopManager.HandleDisconnect(socket);
    } catch (Err) {
      Logger.error('Failed to end Remote Desktop sessions on disconnect:', Err);
    }
    FileTransferManager.HandleDisconnect(socket);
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
    ForgetKeyChange(Namespace, socket);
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
      socket.SecureHandoffAt > 0 && Date.now() - socket.SecureHandoffAt < SECURE_HANDOFF_WINDOW_MS;
    ClientManager.Disconnected(
      socket.UUID,
      HandingOff ? { MinGraceSeconds: SECURE_HANDOFF_GRACE_SECONDS } : {}
    ).catch((err) => Logger.error('Failed to time out client on disconnect:', err));
  });
}

function HasAdmittedConnection(io: ClientNamespaceServer, socket: ClientSocket): boolean {
  for (const Other of io.sockets.sockets.values()) {
    if (Other !== socket && Other.UUID === socket.UUID && Other.Transport && !Other.Blocked) {
      return true;
    }
  }
  return false;
}

// Wire the default namespace (ShowTrak client agents) onto the Socket.IO server.
function SetupClientNamespace(io: ClientNamespaceServer) {
  const Namespace: ClientNamespaceState = {
    io,
    // Asked each time: '' for as long as the file it is in cannot be read.
    get LocalServerIdentity() {
      return ServerIdentityManager.GetIdentityToken();
    },
    IdentityRejections: new RejectionBackoff(),
    EncryptionRejections: new RejectionBackoff(),
    EncryptionMode: 'preferred',
    EncryptionModeKnown: false,
    RequiredSwitchTimer: null,
    LetInUnderOff: new Set(),
    JudgeTimer: null,
  };
  const EncryptionModeKnown = LoadEncryptionMode(Namespace).then(
    () => {},
    () => {}
  );
  // The port opens while the database is still being read. A client let in
  // before that would be judged by a setting nobody has read yet, and be an entry
  // the load then replaces, its first requests gone unanswered while it was
  // looked up. So the first ones wait, a moment, for both; they see a connection
  // that took slightly longer. Afterwards nobody waits.
  io.use((_socket, next) => {
    if (ClientManager.Initialized && Namespace.EncryptionModeKnown) return next();
    Promise.all([EncryptionModeKnown, ClientManager.WhenLoaded()]).then(
      () => {
        Namespace.EncryptionModeKnown = true;
        next();
      },
      () => next()
    );
  });

  // The operator changed the setting: tell every connected client what is on
  // offer now, and re-judge the ones the change affects.
  BroadcastManager.on('ClientEncryptionChanged', () => {
    ApplyEncryptionChange(Namespace).catch((Err) =>
      Logger.error('Failed to apply the client encryption setting:', Err)
    );
  });

  // The client list was loaded (start-up, or another show opened) with clients
  // already connected.
  BroadcastManager.on('ClientListLoaded', () => RestoreConnections(Namespace));

  // A client was told it is adopted, which it answers by reconnecting. Whatever
  // is still there as that client afterwards was never judged as one.
  BroadcastManager.on('ClientToldAdopted', () => {
    const Timer = setTimeout(() => BounceUnjudged(Namespace), ADOPTED_RECONNECT_MS);
    if (typeof Timer.unref === 'function') Timer.unref();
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
    LogIncomingConnection(socket);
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
    StampConnection(socket);
    const Connection = CreateClientConnection(Namespace, socket);

    // If the client claims adoption, verify against our DB to prevent drift
    if (socket.Adopted) {
      const LocalIdentity = Namespace.LocalServerIdentity;
      if (
        socket.ExpectedServerIdentity &&
        LocalIdentity &&
        socket.ExpectedServerIdentity !== LocalIdentity
      ) {
        RejectServerIdentityMismatch(Connection);
        return;
      }

      const IsInDatabase = await ClientManager.Exists(socket.UUID);
      // One we do not know may be another server's: not for us to un-adopt, and
      // not to be told while our own identity cannot be read.
      const MayBeAnothers = !!socket.ExpectedServerIdentity && !LocalIdentity;
      if (IsInDatabase === null || (!IsInDatabase && MayBeAnothers)) return BounceUnknown(socket);
      if (!IsInDatabase) {
        ReleaseUnknownClient(Connection);
      } else {
        // Refused: only the capability reply is registered (by the admission
        // phase, before this await), and nothing below is.
        const Refused = ApplyClientEncryption(Connection);
        if (Refused) {
          // Not said of a client that is here on another connection, let in: this
          // one is a copy of it, or something else using its ID.
          if (!HasAdmittedConnection(io, socket)) {
            await ClientManager.SetTransport(socket.UUID, { Block: Refused });
          }
          return;
        }
      }
    } else if (Namespace.EncryptionMode === 'required') {
      const IsInDatabase = await ClientManager.Exists(socket.UUID);
      if (IsInDatabase === null) return BounceUnknown(socket);
      if (IsInDatabase) return ServeAdoptionOnly(Connection);
    }

    RegisterClientRequestHandlers(Connection);
    RegisterIntegratedClientHandlers(Connection);
    RegisterHeartbeatHandlers(Connection);
    RegisterInventoryHandlers(Connection);
    RegisterHealthHandlers(Connection);
    RegisterCapabilitiesHandler(Connection);
    RegisterDeltaHandlers(Connection);
    RegisterDisconnectHandler(Connection);
    RegisterTerminalAndElevationHandlers(Connection);
    RegisterRemoteDesktopHandlers(Connection);
    RegisterFileTransferHandlers(Connection);
    RegisterExecutionHandlers(Connection);
    ResumeDeployment(Connection);
  });
}

export { SetupClientNamespace };
