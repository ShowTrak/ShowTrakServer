// Whose request a client answers (./client-namespace). The requests of every client
// are listed over HTTP, so knowing one's ID proves nothing: an answer counts only
// from the client the request was sent to. Anything else on the network could end or
// fail another client's script, and have the next one sent while it still runs.
import { CreateLogger } from '../Logger';
import { Manager as ScriptExecutionManager } from '../ScriptExecutionManager';
import { GetSentDeployment } from '../ScriptExecutionManager/deployment-hold';
import type { ClientSocket } from './client-namespace-context';

const Logger = CreateLogger('WebServer');

// The first few of each connection are logged, then one in a hundred, so that a
// connection that keeps sending them cannot fill the log.
const DROPPED_LOG_LIMIT = 3;
const DROPPED_LOG_SAMPLE_EVERY = 100;
const Dropped = new WeakMap<ClientSocket, number>();

/** Whether this request was sent to the client of this connection. Logged when not. */
async function IsOwnRequest(
  socket: ClientSocket,
  Event: string,
  RequestID: string
): Promise<boolean> {
  const Execution = await ScriptExecutionManager.GetExecution(RequestID);
  if (Execution) {
    if (Execution.Client && Execution.Client.UUID === socket.UUID) return true;
  } else if (GetSentDeployment(socket.UUID, Infinity) === RequestID) {
    // Its row was cleared, and the client's scripts still wait for this answer.
    return true;
  }
  const Count = (Dropped.get(socket) || 0) + 1;
  Dropped.set(socket, Count);
  if (Count <= DROPPED_LOG_LIMIT || Count % DROPPED_LOG_SAMPLE_EVERY === 0) {
    Logger.warn(
      `Dropped '${Event}' from ${socket.UUID}: it answers no request that is known to have ` +
        `been sent to this client${Count > DROPPED_LOG_LIMIT ? ` (${Count} total)` : ''}`
    );
  }
  return false;
}

export { IsOwnRequest };
