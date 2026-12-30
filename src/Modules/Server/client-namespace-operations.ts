// What a client tells the client namespace (./client-namespace) about the
// operations an operator runs on it: the Live Terminal, Remote Desktop and
// administrator rights it can offer on this connection, identify mode ending, script executions
// finishing, printing and progressing, and a run-on-launch script that could not
// be started.
import { CreateLogger } from '../Logger';
import { Manager as ScriptExecutionManager } from '../ScriptExecutionManager';
import { Manager as IdentifyManager } from '../IdentifyManager';
import { Manager as SocketValidation } from '../SocketValidation';
import { Manager as TerminalManager } from '../TerminalManager';
import { Manager as FilesManager } from '../FilesManager';
import { Manager as FileTransferManager } from '../FileTransferManager';
import { Manager as RemoteDesktopManager } from '../RemoteDesktopManager';
import { Manager as ElevationManager } from '../ElevationManager';
import { IsOwnRequest } from './client-answers';
import type { ClientConnection } from './client-namespace-context';

const Logger = CreateLogger('WebServer');

function RegisterTerminalAndElevationHandlers({ socket, GuardedOn }: ClientConnection): void {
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
      socket.SaidElevation = true;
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
}

// --- Remote Desktop (see RemoteDesktopManager) --------------------------------
// What this client offers, and the end of a session. The picture has a
// connection of its own.
function RegisterRemoteDesktopHandlers({ socket, GuardedOn }: ClientConnection): void {
  GuardedOn(
    'RemoteDesktopAvailability',
    (Availability) => [SocketValidation.RemoteDesktopAvailability(Availability)],
    (Availability: ReturnType<typeof SocketValidation.RemoteDesktopAvailability>) => {
      if (!socket.Adopted) return;
      RemoteDesktopManager.SetAvailability(socket, Availability);
    }
  );
  GuardedOn(
    'RemoteDesktopExit',
    (SessionID, Info) => [
      SocketValidation.RemoteDesktopSessionID(SessionID),
      SocketValidation.RemoteDesktopExit(Info),
    ],
    (SessionID: string, Info: ReturnType<typeof SocketValidation.RemoteDesktopExit>) => {
      RemoteDesktopManager.HandleExit(socket, SessionID, Info);
    }
  );
}

// --- File transfers (see FileTransferManager) ------------------------------------
// What this client takes part in. The files have a connection of their own.
function RegisterFileTransferHandlers({ socket, GuardedOn }: ClientConnection): void {
  GuardedOn(
    'FileTransferAvailability',
    (Availability) => [SocketValidation.FileTransferAvailability(Availability)],
    (Availability: ReturnType<typeof SocketValidation.FileTransferAvailability>) => {
      if (socket.Adopted) FileTransferManager.SetAvailability(socket, Availability);
    }
  );
  // How far something is that the Files tab asked for (see FilesManager).
  GuardedOn(
    'FileJobProgress',
    (Progress) => [SocketValidation.FileJobProgress(Progress)],
    (Progress: ReturnType<typeof SocketValidation.FileJobProgress>) => {
      if (socket.Adopted) FilesManager.HandleProgress(socket, Progress);
    }
  );
}

// A deployment that was sent on the client's last connection went down with it: the
// client may never have heard of it, or have been waiting for the catalog. That is
// how its first one usually ends, as the client changes over to encryption just
// then, and a changeover is not an outage that would bring another. Sent again, one
// that did arrive finds the files already there.
function ResumeDeployment({ socket }: ClientConnection): void {
  const ConnectedAt = socket.handshake.issued;
  if (!socket.Adopted || typeof ConnectedAt !== 'number') return;
  const Unanswered = ScriptExecutionManager.GetUnanswered(
    socket.UUID,
    'Deploying Scripts',
    ConnectedAt
  );
  for (const RequestID of Unanswered) socket.emit('UpdateScripts', RequestID);
  ScriptExecutionManager.ForgetLostDeployment(socket.UUID, ConnectedAt).catch((Err) =>
    Logger.error('Failed to resume the script queue:', Err)
  );
}

function RegisterExecutionHandlers({ socket, GuardedOn }: ClientConnection): void {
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
      // A deployment's answer names every file that did not arrive. Which scripts
      // those belong to is read from all of it, not from the part that is kept.
      SocketValidation.DeploymentAnswer(Error),
    ],
    async (RequestID: string, Error: string | null, Whole: string | null) => {
      if (!(await IsOwnRequest(socket, 'ScriptExecutionResponse', RequestID))) return;
      Logger.log(`Received Script Execution Response for RequestID: ${RequestID}`);
      ScriptExecutionManager.Complete(RequestID, Error, Whole).catch((err) =>
        Logger.error('Failed to complete script execution:', err)
      );
    }
  );

  // The client's run-on-launch script could not be started. The client shows
  // nothing on its own screen, so the operator is told here, in the execution
  // panel, like a script that failed when run from the server.
  GuardedOn(
    'LaunchScriptFailed',
    (Failure) => [SocketValidation.LaunchScriptFailed(Failure)],
    async (Failure: ReturnType<typeof SocketValidation.LaunchScriptFailed>) => {
      if (!socket.Adopted) return;
      await ScriptExecutionManager.RecordLaunchFailure(
        socket.UUID,
        Failure.ScriptID,
        Failure.Error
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
    async (RequestID: string, Progress: number, StatusText: string | null) => {
      if (!(await IsOwnRequest(socket, 'ScriptExecutionProgress', RequestID))) return;
      ScriptExecutionManager.UpdateProgress(RequestID, Progress, StatusText).catch((err) =>
        Logger.error('Failed to update script execution progress:', err)
      );
    }
  );
}

export {
  RegisterExecutionHandlers,
  ResumeDeployment,
  RegisterFileTransferHandlers,
  RegisterRemoteDesktopHandlers,
  RegisterTerminalAndElevationHandlers,
};
