// Runs as administrator, and what a connection that is not the client proven
// (Socket.Proven in ./client-namespace-context) can do about one: nothing. Such
// a run is only ever sent to a client's proven connections (./index). But the
// requests of every client are listed over HTTP, so a connection that was never
// sent a run can still know its ID. What it says about one is not heard, and
// its word that the client has started anew does not end one either.
import { Manager as ScriptExecutionManager } from '../ScriptExecutionManager';

// What a client says about a request it was sent, each with the request's ID
// first.
const RUN_ANSWERS: ReadonlySet<string> = new Set([
  'ScriptExecutionResponse',
  'ScriptExecutionOutput',
  'ScriptExecutionProgress',
  'IntegratedEventResponse',
  'IntegratedEventFeedback',
]);

/** Whether a client event is one of the answers to a request. */
function IsRunAnswer(Event: string): boolean {
  return RUN_ANSWERS.has(Event);
}

/**
 * Whether a request is a run as administrator: its script is set to run that
 * way, whether it was sent already or still waits its turn.
 */
async function IsAdministratorRun(RequestID: unknown): Promise<boolean> {
  if (typeof RequestID !== 'string') return false;
  const Execution = await ScriptExecutionManager.GetExecution(RequestID);
  return !!Execution && !!Execution.Script && Execution.Script.Elevated === true;
}

/** Whether a run as administrator that was sent to this client still waits for its answer. */
async function AwaitsAdministratorRun(UUID: string): Promise<boolean> {
  const Executions = await ScriptExecutionManager.GetAllExecutions();
  return Executions.some(
    (Run) =>
      Run.Status === 'Pending' &&
      Run.Dispatched &&
      !!Run.Client &&
      Run.Client.UUID === UUID &&
      !!Run.Script &&
      Run.Script.Elevated === true
  );
}

export { AwaitsAdministratorRun, IsAdministratorRun, IsRunAnswer };
