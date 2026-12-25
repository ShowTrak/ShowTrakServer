// Who the client namespace (./client-namespace) lets in: the server-identity
// check on an adoption claim, the client-encryption setting applied to an
// adopted client, the one reply a refused connection is still served, and
// re-judging connected clients when the setting changes.
import type { ClientEncryptionBlock } from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { Manager as ClientManager } from '../ClientManager';
import { Manager as SocketValidation } from '../SocketValidation';
import { Manager as SecureTransport } from '../SecureTransport';
import { IsObject } from '@showtrak/protocol/common';
import {
  BuildSecureOffer,
  GetClientEncryptionMode,
  JudgeClientTransport,
} from '../SecureTransport/policy';
import type {
  AckPayloadOf,
  ClientConnection,
  ClientNamespaceState,
  ClientSocket,
} from './client-namespace-context';

const Logger = CreateLogger('WebServer');

// After the setting becomes Required, connected clients that can encrypt are
// told and given this long to switch before the ones still on plain HTTP are
// dropped (they reconnect, and are then refused).
const REQUIRED_SWITCH_GRACE_MS = 15_000;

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

async function LoadEncryptionMode(Namespace: ClientNamespaceState) {
  Namespace.EncryptionMode = await GetClientEncryptionMode();
  return Namespace.EncryptionMode;
}

// The operator changed the setting: tell every connected client what is on
// offer now, and re-judge the ones the change affects.
async function ApplyEncryptionChange(Namespace: ClientNamespaceState): Promise<void> {
  const { io } = Namespace;
  const Previous = Namespace.EncryptionMode;
  const Mode = await LoadEncryptionMode(Namespace);
  if (Mode === Previous) return;
  Logger.log(`Client encryption is now ${Mode}`);
  if (Namespace.RequiredSwitchTimer) {
    clearTimeout(Namespace.RequiredSwitchTimer);
    Namespace.RequiredSwitchTimer = null;
  }
  for (const socket of io.sockets.sockets.values()) {
    socket.emit('SecurePolicy', BuildSecureOffer(Mode, socket.Encrypted));
    // A refused client reconnects and is judged under the new setting.
    if (socket.Blocked) Bounce(socket);
  }
  if (Mode !== 'required') return;
  Namespace.RequiredSwitchTimer = setTimeout(() => {
    Namespace.RequiredSwitchTimer = null;
    if (Namespace.EncryptionMode !== 'required') return;
    for (const socket of io.sockets.sockets.values()) {
      if (socket.Adopted && !socket.Encrypted && !socket.Blocked) Bounce(socket);
    }
  }, REQUIRED_SWITCH_GRACE_MS);
  if (typeof Namespace.RequiredSwitchTimer.unref === 'function') {
    Namespace.RequiredSwitchTimer.unref();
  }
}

/**
 * Answer an adopted client that expects a different server: it is told to
 * unadopt, and its connection is served nothing else.
 */
function RejectServerIdentityMismatch({ Namespace, socket }: ClientConnection): void {
  const localServerIdentity = Namespace.LocalServerIdentity;
  // Repeats are held back (see rejection-backoff.ts): older clients
  // reconnect straight back after this, in a tight loop.
  const Delay = Namespace.IdentityRejections.NextDelayMs(socket.UUID);
  const Count = Namespace.IdentityRejections.Count(socket.UUID);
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
}

/**
 * Apply the client-encryption setting to an adopted client this server knows.
 * Returns why the connection is refused (its only handlers are then already in
 * place, and the caller records the refusal and stops), or null when it is let
 * in.
 */
function ApplyClientEncryption(Connection: ClientConnection): ClientEncryptionBlock | null {
  const { Namespace, socket } = Connection;
  // A client this server has adopted: apply the client-encryption
  // setting. (An unknown one carries on as before, so it can be told to
  // unadopt and be adopted again; adoption itself is always plain.)
  const Mode = Namespace.EncryptionMode;
  const Auth: unknown = socket.handshake.auth;
  const PresentedKey: unknown = IsObject(Auth) ? Auth.ClientKey : undefined;
  const KeyVerdict = socket.Encrypted
    ? SecureTransport.CheckClientKey(socket.UUID, PresentedKey)
    : 'none';
  const Verdict = JudgeClientTransport(Mode, socket.Encrypted, KeyVerdict);
  if (!Verdict.Admit) {
    RefuseClient(Connection, Verdict.Block);
    return Verdict.Block;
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
  socket.Transport = { Encrypted: socket.Encrypted, Block: null };
  // Not awaited: the client's handlers must be in place before its first
  // events arrive.
  ClientManager.SetTransport(socket.UUID, socket.Transport).catch((err) =>
    Logger.error('Failed to record client transport:', err)
  );
  return null;
}

// The client list was read from the database again, so its entries are new:
// put back what each live connection was judged to be. In the order they
// connected, so the last one admitted is the one shown, as before.
function RestoreTransports({ io }: ClientNamespaceState): void {
  for (const socket of io.sockets.sockets.values()) {
    if (!socket.Transport) continue;
    ClientManager.SetTransport(socket.UUID, socket.Transport).catch((err) =>
      Logger.error('Failed to restore client transport:', err)
    );
  }
}

// A connection the encryption setting refuses: out of the client's room, and
// served nothing but how to encrypt.
function RefuseClient(
  { Namespace, socket, GuardedOn }: ClientConnection,
  Block: ClientEncryptionBlock
): void {
  socket.Blocked = true;
  socket.Transport = { Block };
  // Out of the client's room: everything the server sends a client
  // (scripts to run, show variables) is addressed to that room, and a
  // connection that has not been let in must receive none of it. It
  // also stops this socket counting as the client being connected.
  socket.leave(socket.UUID);
  // Logged on the first refusal and then sparsely: an older client
  // keeps its connection open and is not otherwise heard from, but one
  // that reconnects would repeat this every few seconds.
  Namespace.EncryptionRejections.NextDelayMs(socket.UUID);
  const Count = Namespace.EncryptionRejections.Count(socket.UUID);
  if (Count <= 3 || Count % 20 === 0) {
    Logger.warn(
      Block === 'key'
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
      const Offer = BuildSecureOffer(Namespace.EncryptionMode, socket.Encrypted);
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
    for (const Other of Namespace.io.sockets.sockets.values()) {
      if (Other !== socket && Other.Blocked && Other.UUID === socket.UUID) return;
    }
    await ClientManager.SetTransport(socket.UUID, { Block: null });
  });
}

export {
  ApplyClientEncryption,
  ApplyEncryptionChange,
  Bounce,
  LoadEncryptionMode,
  RejectServerIdentityMismatch,
  RestoreTransports,
};
