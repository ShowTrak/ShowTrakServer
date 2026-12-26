// What a ShowTrak client announces to and asks of the client namespace
// (./client-namespace): its switch to TLS, adoption presence, the script
// catalogue, launch config and show variables it fetches, an integrated
// client's actions and state, and the capability handshake.
import { CreateLogger } from '../Logger';
import { Manager as AdoptionManager } from '../AdoptionManager';
import { Manager as ClientManager } from '../ClientManager';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as ScriptExecutionManager } from '../ScriptExecutionManager';
import { Manager as SocketValidation } from '../SocketValidation';
import { Manager as SettingsManager } from '../SettingsManager';
import { Manager as VariableManager } from '../VariableManager';
import { BuildSecureOffer } from '../SecureTransport/policy';
import type { AckPayloadOf, ClientConnection } from './client-namespace-context';

const Logger = CreateLogger('WebServer');

// The TLS handoff notice, adoption presence, and what a client fetches when it
// connects (its scripts, launch config and show variables).
function RegisterClientRequestHandlers({ Namespace, socket, GuardedOn }: ClientConnection): void {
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
          const Offer = BuildSecureOffer(Namespace.EncryptionMode, false);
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
}

// What an integrated client (the ShowTrak Integration SDK) declares and reports.
function RegisterIntegratedClientHandlers({ socket, GuardedOn }: ClientConnection): void {
  // Integrated clients declare their catalog of actions (events) on
  // connection (and whenever it changes) via the ShowTrak Integration SDK.
  GuardedOn(
    'RegisterActions',
    (Actions) => [SocketValidation.RegisterActions(Actions)],
    async (Actions: unknown[]) => {
      socket.Integration = { ...socket.Integration, Actions };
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
      socket.Integration = { ...socket.Integration, State: { State, Message } };
      const [Err] = await ClientManager.SetIntegratedState(socket.UUID, State, Message);
      if (Err) Logger.warn(`SetIntegratedState failed for ${socket.UUID}: ${Err}`);
    }
  );
}

function RegisterCapabilitiesHandler({ Namespace, socket, GuardedOn }: ClientConnection): void {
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
      const Offer = BuildSecureOffer(Namespace.EncryptionMode, socket.Encrypted);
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
}

export {
  RegisterCapabilitiesHandler,
  RegisterClientRequestHandlers,
  RegisterIntegratedClientHandlers,
};
