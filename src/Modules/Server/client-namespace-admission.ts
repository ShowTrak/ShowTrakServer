// Who the client namespace (./client-namespace) lets in: the server-identity
// check on an adoption claim, the client-encryption setting applied to an
// adopted client, the one reply a refused connection is still served, and
// re-judging connected clients when the setting changes.
import type { ClientEncryptionBlock } from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ClientManager } from '../ClientManager';
import { Manager as SocketValidation } from '../SocketValidation';
import { Manager as SecureTransport, type ClientKeyVerdict } from '../SecureTransport';
import { NewClientKeys } from '../SecureTransport/new-client-keys';
import { IsObject } from '@showtrak/protocol/common';
import type { ClientKeyChangeView } from '../../common/key-change';
import {
  BuildSecureOffer,
  GetClientEncryptionMode,
  JudgeClientTransport,
  type ClientEncryptionMode,
} from '../SecureTransport/policy';
import { ProvenRoom } from './client-namespace-context';
import type {
  AckPayloadOf,
  ClientConnection,
  ClientNamespaceState,
  ClientSocket,
} from './client-namespace-context';

const Logger = CreateLogger('WebServer');

// After the setting becomes Required, connected clients that can encrypt are
// told and given this long to switch before the ones still on plain HTTP are
// dropped (they reconnect, and are then refused). The same time passes before
// an encrypted connection that is not the client proven is dropped to be judged.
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

/**
 * Whether this server has adopted the client cannot be told just now: the database,
 * or the file with this server's own identity, does not answer. Told that it has not,
 * the client would forget its server and have to be adopted again, so it is told
 * nothing, and asks again when it is back.
 */
function BounceUnknown(socket: ClientSocket): void {
  Logger.error(`Cannot tell yet whether client ${socket.UUID} is ours; it is to connect again`);
  Bounce(socket);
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
  // Each change starts the time again, also for the connections an earlier change
  // left waiting to be judged.
  if (Namespace.RequiredSwitchTimer) clearTimeout(Namespace.RequiredSwitchTimer);
  if (Namespace.JudgeTimer) clearTimeout(Namespace.JudgeTimer);
  Namespace.RequiredSwitchTimer = null;
  Namespace.JudgeTimer = null;
  const Waiting = Namespace.LetInUnderOff;
  Namespace.LetInUnderOff = new Set();
  for (const socket of io.sockets.sockets.values()) {
    socket.emit('SecurePolicy', BuildSecureOffer(Mode, socket.Encrypted));
    // A refused client reconnects and is judged under the new setting. So does
    // one that was let in with a different key from the one on record, now that
    // such a key is refused (Required) or no longer held against the client (Off).
    if (socket.Blocked || (Mode !== 'preferred' && socket.KeyChanged)) Bounce(socket);
    else if (Waiting.has(socket) || (Previous === 'off' && IsUnproven(socket))) {
      WaitOrJudge(Namespace, socket, Mode);
    }
  }
  if (Mode === 'preferred') JudgeAfterGrace(Namespace);
  if (Mode !== 'required') return;
  Namespace.RequiredSwitchTimer = setTimeout(() => {
    Namespace.RequiredSwitchTimer = null;
    if (Namespace.EncryptionMode !== 'required') return;
    for (const socket of io.sockets.sockets.values()) {
      // Still on plain HTTP, or encrypted without being the client proven (let in
      // under Off, or under Preferred with no key or with one that could not be
      // put on record): refused, or judged, when it comes back.
      if (socket.Adopted && !socket.Encrypted && !socket.Blocked) Bounce(socket);
      else if (IsUnproven(socket)) BounceToJudge(socket, NOT_SHOWN);
    }
    // The ones let in under Off were among them.
    Namespace.LetInUnderOff = new Set();
    BounceUnjudged(Namespace);
  }, REQUIRED_SWITCH_GRACE_MS);
  if (typeof Namespace.RequiredSwitchTimer.unref === 'function') {
    Namespace.RequiredSwitchTimer.unref();
  }
}

// An encrypted connection of a client this server knows that was let in without
// being the client proven, and without a key that differs from the record: under
// Off, where a key is neither put on record nor compared, with no key at all, or
// with a first key that could not be put on record.
function IsUnproven(socket: ClientSocket): boolean {
  return (
    socket.Encrypted &&
    !!socket.Transport &&
    !socket.Blocked &&
    !socket.Proven &&
    !socket.KeyChanged
  );
}

// Dropped to come back and be judged, with the reason in the log: all that is
// seen of it otherwise is a client that disconnected and came back. The address
// tells it from the client's other connections. The key it presented is not written.
// The first reason is all that can be said of every such connection: there may be no
// key on record yet, or the record could not be read when it was let in.
const NOT_SHOWN = 'it was let in without its key being checked against the record';
const ANOTHER_KEY = 'the key it presented is not the one on record';
function BounceToJudge(socket: ClientSocket, Why: string): void {
  const From = socket.IP ? ` from ${socket.IP}` : '';
  Logger.log(`A connection of client ${socket.UUID}${From} is dropped to be judged afresh: ${Why}`);
  Bounce(socket);
}

/**
 * Off was left, now or at an earlier change: an encrypted connection that was let
 * in under it without being the client proven comes back to be judged, its key
 * having been neither recorded nor compared. Not at the switch, unless a different
 * key is on record for the client: with none on record the client gives its first
 * one when it has changed to TLS, which it does once no script is running, and
 * anything else connected under its ID would be back within a second of being
 * dropped and give the first key instead. So the clients get the time Required
 * gives them, counted from the last change of the setting (JudgeAfterGrace under
 * Preferred, Required's own timer under Required). Under Off there is nothing to
 * judge it by, and it waits for the next change. Until it has come back it is not
 * the client proven, as before.
 */
function WaitOrJudge(
  Namespace: ClientNamespaceState,
  socket: ClientSocket,
  Mode: ClientEncryptionMode
): void {
  if (Mode !== 'off' && PresentedKeyVerdict(socket) === 'mismatch') {
    BounceToJudge(socket, ANOTHER_KEY);
  } else {
    Namespace.LetInUnderOff.add(socket);
  }
}

/** Preferred: drop the connections that wait to be judged once the time is up. */
function JudgeAfterGrace(Namespace: ClientNamespaceState): void {
  if (Namespace.LetInUnderOff.size === 0) return;
  // Every change of the setting clears this timer, so it ends under Preferred.
  const Timer = setTimeout(() => {
    Namespace.JudgeTimer = null;
    const Waiting = Namespace.LetInUnderOff;
    Namespace.LetInUnderOff = new Set();
    for (const socket of Namespace.io.sockets.sockets.values()) {
      if (Waiting.has(socket)) BounceToJudge(socket, NOT_SHOWN);
    }
  }, REQUIRED_SWITCH_GRACE_MS);
  Namespace.JudgeTimer = Timer;
  if (typeof Timer.unref === 'function') Timer.unref();
}

/**
 * Answer an adopted client that expects a different server: it is told to
 * unadopt, and its connection is served nothing else.
 */
function RejectServerIdentityMismatch({ Namespace, socket }: ClientConnection): void {
  const localServerIdentity = Namespace.LocalServerIdentity;
  // Served nothing else includes what is sent to the client of that ID: that
  // goes to everything in its room.
  socket.leave(socket.UUID);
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
 * Tell a client that says it is ours, and is not in the show that is open, to
 * unadopt. It drops its key along with the adoption, so the one on record goes
 * too: under Required it would otherwise be refused for its new key once a show
 * that has it is opened, until the operator reset it. Only for a client that has
 * just proved itself with that key, so nothing else using its ID can clear it.
 */
function ReleaseUnknownClient({ Namespace, socket }: ClientConnection): void {
  Logger.warn('Client is adopted but not found in the database:', socket.UUID);
  Logger.warn('Unadopting Client');
  if (PresentedKeyVerdict(socket) === 'match') SecureTransport.ForgetClientKey(socket.UUID);
  socket.emit('Unadopt', {
    Reason: 'client_missing_in_server_database',
    ServerIdentity: Namespace.LocalServerIdentity,
  });
}

function PresentedKey(socket: ClientSocket): unknown {
  const Auth: unknown = socket.handshake.auth;
  return IsObject(Auth) ? Auth.ClientKey : undefined;
}

// How the key a connection presented compares with the one on record. Only an
// encrypted connection's counts.
function PresentedKeyVerdict(socket: ClientSocket): ClientKeyVerdict {
  return socket.Encrypted
    ? SecureTransport.CheckClientKey(socket.UUID, PresentedKey(socket))
    : 'none';
}

/**
 * Whether a connection is here as this client with a different key from the one
 * on record, as the client's entry shows it: null when none is. `Leaving` is a
 * connection that is closing, and no longer counts.
 */
function KeyChangeOf(
  Namespace: ClientNamespaceState,
  UUID: string,
  Leaving?: ClientSocket
): ClientKeyChangeView | null {
  const Addresses = new Set<string>();
  let Proven = false;
  for (const Other of Namespace.io.sockets?.sockets?.values() ?? []) {
    if (Other === Leaving || Other.UUID !== UUID || Other.Blocked || !Other.Transport) continue;
    if (Other.KeyChanged) Addresses.add(Other.IP);
    else if (Other.Proven) Proven = true;
  }
  if (Addresses.size === 0) return null;
  return { Addresses: Array.from(Addresses).filter(Boolean).sort(), Alone: !Proven };
}

// Say it on the client's entry (and from there in the audit log). Not awaited
// where a connection is being let in: its handlers must be in place before its
// first events arrive.
function ShowKeyChange(UUID: string, Change: ClientKeyChangeView | null): Promise<unknown> {
  return ClientManager.SetEncryptionKeyChange(UUID, Change).catch((err) =>
    Logger.error('Failed to record a changed client key:', err)
  );
}

/**
 * A connection of this client is closing. What its entry says about a different
 * key follows the connections that are left: nothing once the one that
 * presented it has gone, and that it is all there is of the client once a
 * proven one has.
 */
function ForgetKeyChange(Namespace: ClientNamespaceState, socket: ClientSocket): void {
  const Change = KeyChangeOf(Namespace, socket.UUID, socket);
  if (socket.KeyChanged || Change) void ShowKeyChange(socket.UUID, Change);
}

/**
 * Apply the client-encryption setting to an adopted client this server knows.
 * Returns why the connection is refused (its only handlers are then already in
 * place, and the caller records the refusal and stops), or null when it is let
 * in. One that is let in is also judged, here and only here, for whether it is
 * the client proven (Socket.Proven).
 */
function ApplyClientEncryption(Connection: ClientConnection): ClientEncryptionBlock | null {
  const { Namespace, socket } = Connection;
  // A client this server has adopted: apply the client-encryption
  // setting. (An unknown one carries on as before, so it can be told to
  // unadopt and be adopted again; adoption itself is always plain.)
  const Mode = Namespace.EncryptionMode;
  const KeyVerdict = PresentedKeyVerdict(socket);
  const Verdict = JudgeClientTransport(Mode, socket.Encrypted, KeyVerdict);
  if (!Verdict.Admit) {
    RefuseClient(Connection, Verdict.Block);
    return Verdict.Block;
  }
  // A first key counts once it is on record: not while the record cannot be
  // read, when any key would look like the first.
  const Recorded =
    Verdict.TrustKey && SecureTransport.TrustClientKey(socket.UUID, PresentedKey(socket));
  socket.Proven = KeyVerdict === 'match' || Recorded;
  socket.KeyChanged = Verdict.KeyChanged;
  if (socket.Proven) socket.join(ProvenRoom(socket.UUID));
  if (Verdict.TrustKey && !Recorded) {
    Logger.warn(
      `The key client ${socket.UUID} presented could not be put on record, so this ` +
        'connection gets no Live Terminal and no administrator runs. Its next one is judged afresh'
    );
  }
  // Under Preferred a client gives its first key in its own time, which is no news.
  if (Recorded && !NewClientKeys.WasExpected(socket.UUID) && Mode === 'required') {
    ClientManager.NoteNewEncryptionKey(socket.UUID, socket.IP).catch((err) =>
      Logger.error('Failed to show a new client key:', err)
    );
  }
  socket.Transport = { Encrypted: socket.Encrypted, Block: null };
  // Not awaited: the client's handlers must be in place before its first
  // events arrive.
  ClientManager.SetTransport(socket.UUID, socket.Transport).catch((err) =>
    Logger.error('Failed to record client transport:', err)
  );
  // Only when there is something to say: a key that differs from the record on
  // this connection, or on another that this one now stands beside.
  const Change = KeyChangeOf(Namespace, socket.UUID);
  if (Change) void ShowKeyChange(socket.UUID, Change);
  return null;
}

// The client list was read from the database again, so its entries are new:
// put back what each live connection was judged to be, and what an integrated
// client said once and will not say again. In the order they connected, so the
// last one admitted is the one shown, as before.
function RestoreConnections(Namespace: ClientNamespaceState): void {
  const Restoring = Array.from(Namespace.io.sockets.sockets.values(), (socket) =>
    RestoreConnection(Namespace, socket).catch((err) =>
      Logger.error('Failed to restore what a client connection said:', err)
    )
  );
  // What the others hold on a connection (the Live Terminal, administrator rights)
  // waits until the client is online again, for the reason given below.
  void Promise.all(Restoring).then(() => BroadcastManager.emit('ClientConnectionsRestored'));
  // Another show may know a machine the last one did not.
  BounceUnjudged(Namespace);
}

// A client the show now open does not know is not found, which is as it should be.
async function RestoreConnection(
  Namespace: ClientNamespaceState,
  socket: ClientSocket
): Promise<void> {
  // Online first: anything else announces the entry, which would read as the
  // client having gone, and its next heartbeat as it having come back.
  if (socket.Transport && !socket.Blocked) await ClientManager.RestoreOnline(socket.UUID);
  if (socket.Transport) await ClientManager.SetTransport(socket.UUID, socket.Transport);
  if (socket.KeyChanged) await ShowKeyChange(socket.UUID, KeyChangeOf(Namespace, socket.UUID));
  const { Actions, State } = socket.Integration ?? {};
  if (Actions) await ClientManager.SetIntegratedActions(socket.UUID, Actions);
  if (State) await ClientManager.SetIntegratedState(socket.UUID, State.State, State.Message);
  // Sent in full only every few minutes.
  if (socket.Services) await ClientManager.SetServices(socket.UUID, socket.Services);
}

/**
 * Required: drop every connection made as a client this server did not know at
 * the time and does now (it was adopted, or another show was opened). It was let
 * in without being judged, and comes back to be. An honest client that has just
 * been adopted reconnects by itself long before this.
 */
function BounceUnjudged(Namespace: ClientNamespaceState): void {
  if (Namespace.EncryptionMode !== 'required') return;
  for (const socket of Namespace.io.sockets.sockets.values()) {
    if (socket.Transport || socket.Blocked || !socket.UUID) continue;
    ClientManager.Exists(socket.UUID)
      .then((Known) => {
        if (Known && !socket.Transport && !socket.Blocked) Bounce(socket);
      })
      .catch((err) => Logger.error('Failed to look up an unjudged connection:', err));
  }
}

/**
 * Required: a connection that says it is not adopted, as a client this server
 * has adopted. Either that client was reset and is to be told it is adopted (with
 * the certificate, so that it comes back encrypted and is judged then), or it is
 * something else using the client's ID. Which one cannot be told from here, so
 * that message is all it gets: it is not in the client's room, and none of its
 * reports or requests are listened to.
 */
function ServeAdoptionOnly(Connection: ClientConnection): void {
  const { Namespace, socket, GuardedOn } = Connection;
  socket.Blocked = true;
  socket.leave(socket.UUID);
  RegisterOfferOnly(Connection);
  let Told = false;
  GuardedOn(
    'AdoptionHeartbeat',
    (Data) => [SocketValidation.AdoptionHeartbeat(Data)],
    async (_Data) => {
      if (Told) return;
      Told = true;
      const Offer = BuildSecureOffer(Namespace.EncryptionMode, false);
      if (Offer) socket.emit('Adopt', { Secure: Offer });
      else socket.emit('Adopt');
    }
  );
}

function RegisterOfferOnly({ Namespace, socket, GuardedOn }: ClientConnection): void {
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
}

// A connection the encryption setting refuses: out of the client's room, and
// served nothing but how to encrypt.
function RefuseClient(Connection: ClientConnection, Block: ClientEncryptionBlock): void {
  const { Namespace, socket, GuardedOn } = Connection;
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
  RegisterOfferOnly(Connection);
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
  BounceUnjudged,
  BounceUnknown,
  ForgetKeyChange,
  LoadEncryptionMode,
  RejectServerIdentityMismatch,
  ReleaseUnknownClient,
  RestoreConnections,
  ServeAdoptionOnly,
};
