// Per-connection plumbing for the client namespace (./client-namespace): the
// socket and server types bound to the client wire contract, the validated and
// exception-guarded registration every inbound event goes through, and the
// context each group of handlers is registered with.
import type { Server, Socket } from 'socket.io';
import type {
  ClientEncryptionBlock,
  ClientToServerEvents,
  ServerToClientEvents,
} from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { Manager as ClientManager } from '../ClientManager';
import { IsAdministratorRun, IsRunAnswer } from './administrator-runs';
import type { RejectionBackoff } from './rejection-backoff';
import type { ReportedServices } from '../ClientManager/services';
import type { ClientEncryptionMode } from '../SecureTransport/policy';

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
    /**
     * The client, proven: the connection is encrypted and the key it presented is
     * the one on record for this client, or the first it has shown (on record from
     * then on). Judged once, when an adopted client is let in, and false for
     * everything else: a plain connection, a key that differs from the record, one
     * that could not be checked, a connection that was never judged. Only a proven
     * connection counts for the Live Terminal and for running as administrator.
     */
    Proven: boolean;
    /** Let in with a key that differs from the one on record (never under Required). */
    KeyChanged?: boolean;
    /** Refused by the client-encryption setting: only the capability reply is served. */
    Blocked: boolean;
    /** What the client's entry was told about this connection, once it was judged. */
    Transport?: { Encrypted?: boolean; Block: ClientEncryptionBlock | null };
    /** What an integrated client last declared and reported on this connection. */
    Integration?: {
      Actions?: unknown[];
      State?: { State: string; Message: string | null };
    };
    /** The services reported on this connection, changes merged in; unset until the full list. */
    Services?: ReportedServices;
    /** When the client said it is about to reconnect over TLS (ms since epoch). */
    SecureHandoffAt: number;
    /** The client has said whether it can run things as administrator (3.32.0 and newer do). */
    SaidElevation?: boolean;
    /** This connection's last heartbeat came from a client older than this server supports. */
    Outdated?: boolean;
  }
}

/**
 * The room of a client's proven connections (Socket.Proven), for what only they
 * are sent. Named so that it can never be a client's own room: a client's ID
 * has no slash in it (SocketValidation.HandshakeUUID).
 */
function ProvenRoom(UUID: string): string {
  return `proven/${UUID}`;
}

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

// All an outdated client is heard with: what keeps it listed and lets it be
// updated. The rest of what it says is about a machine this server no longer
// monitors through it, in a form it need no longer understand.
const HEARD_FROM_OUTDATED: ReadonlySet<string> = new Set<keyof ClientToServerEvents | 'disconnect'>(
  [
    'Heartbeat',
    'SystemInfo',
    'AdoptionHeartbeat',
    'SecureHandoff',
    'GetServerCapabilities',
    // Its own requests, which wait for an answer.
    'GetScripts',
    'GetVariables',
    'GetLaunchConfig',
    // How far an update is.
    'ScriptExecutionProgress',
    'ScriptExecutionResponse',
    // An SDK app says what it is with these, after its first heartbeat.
    'RegisterActions',
    'SetIntegratedState',
    'disconnect',
  ]
);

// Goes by this connection's own heartbeat, not only by the client's entry: a
// client that was just updated reports everything as it connects, before its
// first heartbeat has said that it is no longer outdated.
function IsUnheardOutdated(socket: ClientSocket, event: string): boolean {
  return (
    socket.Outdated === true &&
    !HEARD_FROM_OUTDATED.has(event) &&
    ClientManager.IsOutdated(socket.UUID)
  );
}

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
  // The events this connection was not heard with, each logged once.
  const unheard = new Set<string>();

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
      if (IsUnheardOutdated(socket, event)) return;
      let normalized: unknown[] = args;
      if (validate) {
        try {
          normalized = validate(...args);
        } catch (error) {
          logValidationFailure(event, error);
          return;
        }
      }
      // What a connection that is not the client proven says about a run as
      // administrator is not heard, nor when that cannot be told: such a run was
      // never sent to it (./administrator-runs).
      if (!socket.Proven && IsRunAnswer(event)) {
        const Administrator = await IsAdministratorRun(normalized[0]).catch((e: unknown) => {
          Logger.error(`${event} could not be checked for`, socket.UUID || socket.id, e);
          return true;
        });
        if (Administrator) {
          if (!unheard.has(event)) {
            Logger.warn(
              `Dropped '${event}' from ${socket.UUID || socket.id}: it is about a run as ` +
                'administrator, and this connection is not the client proven'
            );
          }
          unheard.add(event);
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

type GuardedOn = ReturnType<typeof makeGuardedOn>;

/** State the whole namespace shares, set up once by SetupClientNamespace. */
interface ClientNamespaceState {
  readonly io: ClientNamespaceServer;
  /** This server's identity token, as an adopted client expects it. */
  readonly LocalServerIdentity: string;
  readonly IdentityRejections: RejectionBackoff;
  readonly EncryptionRejections: RejectionBackoff;
  // The client-encryption setting, kept here so a new connection can be judged
  // without waiting on anything (its first events arrive straight away).
  EncryptionMode: ClientEncryptionMode;
  /** The setting has been read (until then EncryptionMode is only the default). */
  EncryptionModeKnown: boolean;
  RequiredSwitchTimer: NodeJS.Timeout | null;
  /**
   * Encrypted connections that were let in under Off without being the client
   * proven, and have not come back to be judged since the setting left Off: see
   * JudgeAfterGrace in ./client-namespace-admission, whose timer JudgeTimer is.
   */
  LetInUnderOff: Set<ClientSocket>;
  JudgeTimer: NodeJS.Timeout | null;
}

/** One client connection: what each group of its handlers is registered with. */
interface ClientConnection {
  readonly Namespace: ClientNamespaceState;
  readonly socket: ClientSocket;
  readonly GuardedOn: GuardedOn;
  readonly WarnVitals: (Message: string) => void;
}

function CreateClientConnection(
  Namespace: ClientNamespaceState,
  socket: ClientSocket
): ClientConnection {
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

  return { Namespace, socket, GuardedOn, WarnVitals };
}

export { CreateClientConnection, ProvenRoom };
export type {
  AckPayloadOf,
  ClientConnection,
  ClientNamespaceServer,
  ClientNamespaceState,
  ClientSocket,
};
