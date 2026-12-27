// Script-deployment orchestration for the main process.
//
// When the script catalog changes, or a client comes online / is adopted, the
// out-of-date online clients must be (re)deployed the current script set. This
// module owns that machinery: fingerprint comparison, the in-flight/queued
// deployment state machine (so overlapping triggers coalesce instead of
// stampeding the execution queue), and the debounce timer for filesystem-driven
// catalog changes.

import { CreateLogger } from '../Modules/Logger';
import { SCRIPT_DEPLOY_DEBOUNCE_MS } from '../Modules/Config/constants';
import { IsArray } from '@showtrak/protocol/common';
import { Manager as ScriptManager } from '../Modules/ScriptManager';
import { Manager as ClientManager } from '../Modules/ClientManager';
import { Manager as ServerManager } from '../Modules/Server';
import { Manager as ScriptExecutionManager } from '../Modules/ScriptExecutionManager';
import {
  DEPLOY_TASK_NAME,
  ExpectDeployment,
  GetDeploymentFailure,
  SetDeploymentRequester,
} from '../Modules/ScriptExecutionManager/deployment-hold';
import type { ExpectedDeployment } from '../Modules/ScriptExecutionManager/deployment-hold';

const Logger = CreateLogger('Main');

// Minimal structural shapes for the dynamically-shaped values this module reads.
interface DeploymentClientInfo {
  Integrated?: unknown;
  OperatingSystem?: unknown;
}
interface DeploymentScriptInfo {
  ID?: string;
  ParseError?: string;
  isValid?: boolean;
}
interface DeploymentExecutionInfo {
  Client?: { UUID?: unknown } | null;
  Script?: { Name?: unknown } | null;
  Status?: unknown;
}

let ScriptChangeDeployTimer: ReturnType<typeof setTimeout> | null = null;
// Set from the first change until the deployment it leads to has been decided on.
let ScriptChangeExpected: ExpectedDeployment | null = null;

// Requests handed out together. While they still are, clearing the finished rows
// and adding the new ones both report the list, and that list says nothing yet
// about whether a client is done.
interface DeploymentBatch {
  dispatching: boolean;
}
// The clients that are being sent a deployment or are still busy with one, each on
// its own: a slow client does not keep the others from getting the next one.
const ActiveDeployments = new Map<string, { fingerprint: string; batch: DeploymentBatch }>();
// Clients that need another one once they are done with the one they are on.
const QueuedTargets = new Map<string, ExpectedDeployment>();
let ReconcileSkipped = false;

function normalizeDeploymentTargets(TargetUUIDs: unknown): string[] {
  if (!IsArray(TargetUUIDs)) return [];
  return [
    ...new Set(
      TargetUUIDs.filter((UUID): UUID is string => typeof UUID === 'string' && !!UUID.trim())
    ),
  ];
}

function IsIntegratedClient(Client: DeploymentClientInfo | null | undefined): boolean {
  return !!(
    Client &&
    (Client.Integrated ||
      String(Client.OperatingSystem || '')
        .trim()
        .toLowerCase() === 'integrated')
  );
}

async function GetAllAdoptedClientUUIDs(): Promise<string[]> {
  const [Err, Clients] = await ClientManager.GetAll();
  if (Err || !Array.isArray(Clients)) return [];
  return normalizeDeploymentTargets(Clients.map((Client) => Client.UUID));
}

// Deployments nobody asked for, made because of one client's connection. What
// the other clients' finished runs say is not theirs to clear.
function IsAutomatic(Reason: string): boolean {
  return ['client-online', 'queued-after-inflight', 'run-requested'].includes(Reason);
}

// The finished rows a deployment replaces: all of them for one that is a new
// batch, only these clients' own last deployment for any other.
async function ClearRowsBefore(Targets: string[], Everything: boolean): Promise<void> {
  if (Everything) {
    await ScriptExecutionManager.ClearSettled();
    return;
  }
  const Executions = (await ScriptExecutionManager.GetAllExecutions()) || [];
  const Previous = Executions.filter(
    (Execution) =>
      Execution.Internal &&
      Execution.Script?.Name === DEPLOY_TASK_NAME &&
      Execution.Status !== 'Pending' &&
      Targets.includes(String(Execution.Client?.UUID || ''))
  );
  if (Previous.length > 0) {
    await ScriptExecutionManager.RemoveSettled(Previous.map((Execution) => Execution.RequestID));
  }
}

async function MarkDeploymentFailedForTargets(
  Targets: string[],
  ErrorMessage: string,
  Reason: string
): Promise<void> {
  await ClearRowsBefore(Targets, !IsAutomatic(Reason));
  for (const UUID of Targets) {
    const RequestID = await ScriptExecutionManager.AddInternalTaskToQueue(UUID, DEPLOY_TASK_NAME);
    if (!RequestID) continue;
    await ScriptExecutionManager.Complete(RequestID, ErrorMessage);
  }
}

// Deployments that go out whatever the clients last reported holding. One an
// operator asks for also puts back files that were changed or deleted on the
// client. After a change, the report may be from before a deployment that has only
// just ended: scripts changed and changed back would then leave the client with
// the version in between.
const ALWAYS_DEPLOYED = new Set(['manual-request', 'scripts-changed', 'queued-after-inflight']);

async function ResolveOutOfDateDeploymentTargets(TargetUUIDs: string[], Force: boolean) {
  const ServerFingerprint = await ScriptManager.GetDeploymentFingerprint();
  const OnlineOutOfDateTargets = [];
  const OfflineOutOfDateTargets = [];
  const UpToDateTargets = [];
  const SkippedIntegratedTargets = [];

  for (const UUID of TargetUUIDs) {
    const [ClientErr, Client] = await ClientManager.Get(UUID);
    if (ClientErr || !Client) continue;

    // Integrated clients execute event actions and should never receive
    // script-catalog deployment tasks.
    if (IsIntegratedClient(Client)) {
      SkippedIntegratedTargets.push(UUID);
      continue;
    }

    const ClientFingerprint =
      typeof Client.ScriptsFingerprint === 'string' ? Client.ScriptsFingerprint.trim() : '';
    // After a failed deployment what the client reports is no proof either.
    const IsOutOfDate =
      Force ||
      GetDeploymentFailure(UUID) !== null ||
      !(await ScriptManager.IsCurrentDeployment(ClientFingerprint));

    if (!IsOutOfDate) {
      UpToDateTargets.push(UUID);
      continue;
    }

    if (!Client.Online) {
      OfflineOutOfDateTargets.push(UUID);
      continue;
    }

    OnlineOutOfDateTargets.push(UUID);
  }

  return {
    serverFingerprint: ServerFingerprint,
    onlineOutOfDateTargets: OnlineOutOfDateTargets,
    offlineOutOfDateTargets: OfflineOutOfDateTargets,
    upToDateTargets: UpToDateTargets,
    skippedIntegratedTargets: SkippedIntegratedTargets,
  };
}

async function TriggerScriptDeployment(TargetUUIDs: unknown, Reason = 'manual'): Promise<void> {
  const Targets = normalizeDeploymentTargets(TargetUUIDs);
  if (Targets.length === 0) return;
  // Runs on these clients wait until it is known whether they get anything.
  const Expected = ExpectDeployment(Targets);
  try {
    await DeployTo(Targets, Reason, Expected);
  } finally {
    Expected.Release();
  }
}

async function DeployTo(
  Targets: string[],
  Reason: string,
  Expected: ExpectedDeployment
): Promise<void> {
  const DeploymentTargetInfo = await ResolveOutOfDateDeploymentTargets(
    Targets,
    ALWAYS_DEPLOYED.has(Reason)
  );
  const DeployTargets = DeploymentTargetInfo.onlineOutOfDateTargets;
  if (DeployTargets.length === 0) {
    Logger.log('Skipping script deployment; no out-of-date online clients', {
      reason: Reason,
      requestedTargets: Targets.length,
      upToDateTargets: DeploymentTargetInfo.upToDateTargets.length,
      offlineOutOfDateTargets: DeploymentTargetInfo.offlineOutOfDateTargets.length,
      skippedIntegratedTargets: DeploymentTargetInfo.skippedIntegratedTargets.length,
    });
    return;
  }

  const Scripts = (await ScriptManager.GetScripts()) || [];
  const InvalidScripts = Scripts.filter(
    (Script: DeploymentScriptInfo) => !Script || Script.isValid === false
  );

  if (InvalidScripts.length > 0) {
    const InvalidIDs = InvalidScripts.map((Script: DeploymentScriptInfo) => {
      const ID = Script && Script.ID ? Script.ID : 'Unknown Script';
      const ParseError = Script && Script.ParseError ? String(Script.ParseError) : '';
      return ParseError ? `${ID} (${ParseError})` : ID;
    });
    const ReasonMessage = `Invalid command JSON (Script.json): ${InvalidIDs.join(', ')}`;
    Logger.warn('Skipping script deployment due to invalid Script.json', {
      reason: Reason,
      targets: DeployTargets.length,
      invalidScripts: InvalidIDs,
    });
    await MarkDeploymentFailedForTargets(DeployTargets, ReasonMessage, Reason);
    return;
  }

  Logger.log('Triggering script deployment', {
    reason: Reason,
    targets: DeployTargets.length,
    requestedTargets: Targets.length,
    upToDateTargets: DeploymentTargetInfo.upToDateTargets.length,
    offlineOutOfDateTargets: DeploymentTargetInfo.offlineOutOfDateTargets.length,
    skippedIntegratedTargets: DeploymentTargetInfo.skippedIntegratedTargets.length,
    serverFingerprint: DeploymentTargetInfo.serverFingerprint,
  });

  const Fingerprint = DeploymentTargetInfo.serverFingerprint;
  const FreeTargets = DeployTargets.filter((UUID) => !ActiveDeployments.has(UUID));
  // Busy with an older version: next in line. Busy with this one: nothing to add.
  const BusyTargets = DeployTargets.filter((UUID) => {
    const Active = ActiveDeployments.get(UUID);
    return !!Active && Active.fingerprint !== Fingerprint;
  });
  for (const UUID of BusyTargets) {
    const Earlier = QueuedTargets.get(UUID);
    QueuedTargets.set(UUID, ExpectDeployment([UUID]));
    Earlier?.Release();
  }
  if (FreeTargets.length < DeployTargets.length) {
    Logger.log('Some clients are still busy with a deployment', {
      reason: Reason,
      queued: BusyTargets.length,
      alreadyInFlight: DeployTargets.length - FreeTargets.length - BusyTargets.length,
      serverFingerprint: Fingerprint,
    });
  }
  if (FreeTargets.length > 0) await SendDeployment(FreeTargets, Fingerprint, Reason, Expected);
}

async function SendDeployment(
  Targets: string[],
  Fingerprint: string,
  Reason: string,
  Expected: ExpectedDeployment
): Promise<void> {
  const NewBatch = !IsAutomatic(Reason) && ActiveDeployments.size === 0;
  const Batch: DeploymentBatch = { dispatching: true };
  for (const UUID of Targets) {
    ActiveDeployments.set(UUID, { fingerprint: Fingerprint, batch: Batch });
  }
  try {
    if (!NewBatch) await ClearRowsBefore(Targets, false);
    const Going = ServerManager.ExecuteBulkRequest('UpdateScripts', Targets, DEPLOY_TASK_NAME, {
      resetQueue: NewBatch,
    });
    // The other clients' runs go on now, not when the last request is out. Not
    // before this either: a run that then fails would be cleared with the old rows.
    Expected.Narrow(Targets);
    await Going;
  } finally {
    Batch.dispatching = false;
    // Every client may have answered already, with no further update to come.
    if (ReconcileSkipped) {
      ReconcileDeploymentQueueAfterExecutions(
        ((await ScriptExecutionManager.GetAllExecutions()) || []) as DeploymentExecutionInfo[]
      );
    }
  }
}

// A run was asked for on a client whose last deployment failed (and which has none on
// its way, so that one is over even if its batch or its row is not wound up yet).
SetDeploymentRequester((UUID) => {
  ActiveDeployments.delete(UUID);
  TriggerScriptDeployment([UUID], 'run-requested').catch((Err) =>
    Logger.error('Deployment before a run failed', Err)
  );
});

function ScheduleScriptChangeDeployment(): void {
  if (ScriptChangeDeployTimer) clearTimeout(ScriptChangeDeployTimer);
  if (!ScriptChangeExpected) ScriptChangeExpected = ExpectDeployment(null);
  ScriptChangeDeployTimer = setTimeout(async () => {
    ScriptChangeDeployTimer = null;
    const Expected = ScriptChangeExpected;
    ScriptChangeExpected = null;
    try {
      const Targets = await GetAllAdoptedClientUUIDs();
      // Says itself, from the start, which clients it is for.
      const Going = TriggerScriptDeployment(Targets, 'scripts-changed');
      Expected?.Release();
      await Going;
    } finally {
      Expected?.Release();
    }
  }, SCRIPT_DEPLOY_DEBOUNCE_MS);
}

// Called from the ScriptExecutionUpdated fan-out: a client with no pending
// 'Deploying Scripts' task is done with it, and gets the one that was queued for
// it meanwhile, if any.
function ReconcileDeploymentQueueAfterExecutions(Executions: DeploymentExecutionInfo[]): void {
  const Pending = new Set(
    (Executions || [])
      .filter(
        (Execution) =>
          Execution?.Script?.Name === DEPLOY_TASK_NAME && Execution.Status === 'Pending'
      )
      .map((Execution) => Execution.Client?.UUID)
  );

  ReconcileSkipped = false;
  for (const [UUID, { batch }] of ActiveDeployments) {
    if (batch.dispatching) ReconcileSkipped = true;
    else if (!Pending.has(UUID)) ActiveDeployments.delete(UUID);
  }

  const Ready = [...QueuedTargets.keys()].filter((UUID) => !ActiveDeployments.has(UUID));
  if (Ready.length === 0) return;
  TriggerScriptDeployment(Ready, 'queued-after-inflight').catch((Err) =>
    Logger.error('Queued deployment trigger failed', Err)
  );
  for (const UUID of Ready) {
    QueuedTargets.get(UUID)?.Release();
    QueuedTargets.delete(UUID);
  }
}

export {
  TriggerScriptDeployment,
  ScheduleScriptChangeDeployment,
  ReconcileDeploymentQueueAfterExecutions,
};
