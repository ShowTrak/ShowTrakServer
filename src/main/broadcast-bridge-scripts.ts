// Broadcast bridge: the script fan-out. The script catalog push, the
// redeployment when the catalog's fingerprint changes, and the throttled push
// of the execution list. Wired by RegisterBroadcastBridge in ./broadcast-bridge.

import { CreateLogger } from '../Modules/Logger';
import { Manager as AlertsManager } from '../Modules/AlertsManager';
import { Manager as ScriptManager } from '../Modules/ScriptManager';
import { ToPublicScriptExecution } from '../Modules/ScriptExecutionManager';
import type { ScriptExecution } from '../Modules/ScriptExecutionManager';
import { ExpectDeployment } from '../Modules/ScriptExecutionManager/deployment-hold';
import { Manager as ScriptWhitelistManager } from '../Modules/ScriptWhitelistManager';
import { PushToRenderers } from './renderer-bus';
import { hasMainWindow } from './app-window';
import {
  ScheduleScriptChangeDeployment,
  ReconcileDeploymentQueueAfterExecutions,
} from './deployment';

const Logger = CreateLogger('Main');

// Mirrors deployment.ts's (unexported) DeploymentExecutionInfo; structurally
// assignable so ReconcileDeploymentQueueAfterExecutions accepts it.
interface ScriptExecutionInfo {
  Client?: { UUID?: unknown } | null;
  Script?: { Name?: unknown } | null;
  Status?: unknown;
}

// Scripts are filesystem-driven; this pushes the current catalog to the UI.
async function UpdateScriptList(): Promise<void> {
  if (!hasMainWindow()) return;
  const ScriptList = await ScriptManager.GetScripts();
  // Decorate with each script's per-show whitelist scope so the UI (desktop and,
  // via the web push sink, the browser) can hide a script for non-whitelisted
  // clients. Unrestricted scripts get Whitelist: null.
  const DecoratedList = await ScriptWhitelistManager.DecorateCatalog(ScriptList);
  PushToRenderers('SetScriptList', DecoratedList);
}

// Execution updates arrive once per progress line from every running client,
// and each carries the WHOLE execution list, so a 100-client run used to
// re-project and re-render the list (and re-run the deployment and alert
// reconcilers over it) for every line: quadratic. They are throttled here: the
// first update after a quiet spell goes out at once, any that follow within
// the interval collapse into one trailing push of the latest list.
const SCRIPT_EXECUTION_PUSH_INTERVAL_MS = 150;
let PendingExecutions: ScriptExecutionInfo[] | null = null;
let ExecutionPushTimer: ReturnType<typeof setTimeout> | null = null;
let LastExecutionPushAt = 0;

function FlushScriptExecutions(): void {
  ExecutionPushTimer = null;
  const Executions = PendingExecutions;
  PendingExecutions = null;
  if (!Executions) return;
  LastExecutionPushAt = Date.now();
  UpdateScriptExecutions(Executions).catch((Err: unknown) =>
    Logger.error('Script execution push failed', Err)
  );
}

// For tests: forget any pending update and the current throttle window.
function ResetScriptExecutionPushes(): void {
  if (ExecutionPushTimer) clearTimeout(ExecutionPushTimer);
  ExecutionPushTimer = null;
  PendingExecutions = null;
  LastExecutionPushAt = 0;
}

function OnScriptExecutionUpdated(Executions: ScriptExecutionInfo[]): void {
  PendingExecutions = Executions;
  if (ExecutionPushTimer) return;
  const Wait = LastExecutionPushAt + SCRIPT_EXECUTION_PUSH_INTERVAL_MS - Date.now();
  if (Wait <= 0) {
    FlushScriptExecutions();
    return;
  }
  ExecutionPushTimer = setTimeout(FlushScriptExecutions, Wait);
  if (typeof ExecutionPushTimer.unref === 'function') ExecutionPushTimer.unref();
}

// Execution queue status updates (progress, completion, errors).
async function UpdateScriptExecutions(Executions: ScriptExecutionInfo[]): Promise<void> {
  // With or without a window: runs wait for the deployments this lets through.
  ReconcileDeploymentQueueAfterExecutions(Executions);
  if (!hasMainWindow()) return;
  // Push a structured-clone-safe projection: the raw entries carry a Client class
  // instance and a Node timer handle that Electron's IPC cannot serialize (the
  // "Failed to serialize arguments" crash). In-process consumers below still get
  // the raw entries, which retain the fields they need (e.g. Client.GroupID/IP).
  PushToRenderers(
    'UpdateScriptExecutions',
    (Executions as unknown as ScriptExecution[]).map(ToPublicScriptExecution)
  );

  AlertsManager.HandleScriptExecutionUpdated(Executions).catch((Err: unknown) =>
    Logger.error('AlertsManager.HandleScriptExecutionUpdated failed', Err)
  );
}

// Re-push the script catalog whenever it is reloaded from disk (e.g. after the
// Script Manager saves an edited Script.json), then auto-deploy updates. Only
// trigger deployment when the fingerprint has actually changed to avoid reacting
// to filesystem noise (Spotlight, Time Machine, etc.) that fires the directory
// watcher without any script content changing.
// Not while there is no scripts directory: the clients keep what they hold (see
// DeployTo in ./deployment). Once it is back they all get what is in it, also when
// that is what was deployed last: a client that came online meanwhile got nothing.
let LastScriptDeploymentFingerprint: string | null = null;
async function OnScriptsUpdated(): Promise<void> {
  // From the first moment: a run asked for right after a save is not to be sent
  // before this has found out that there is something to deploy.
  const Expected = ExpectDeployment(null);
  try {
    await UpdateScriptList();
    const CurrentFingerprint = await ScriptManager.GetDeploymentFingerprint();
    if (ScriptManager.IsDirectoryMissing()) return;
    const Returned = ScriptManager.TakeDirectoryReturn();
    if (Returned || CurrentFingerprint !== LastScriptDeploymentFingerprint) {
      LastScriptDeploymentFingerprint = CurrentFingerprint;
      ScheduleScriptChangeDeployment();
    }
  } finally {
    Expected.Release();
  }
}

export { UpdateScriptList, OnScriptsUpdated, OnScriptExecutionUpdated, ResetScriptExecutionPushes };
