// ScriptExecutionManager
// - Tracks execution requests (internal tasks or client scripts)
// - Provides queue semantics with timeouts and progress updates
import { OUTDATED_CLIENT_MESSAGE } from '../../common/client-support';
import { CreateLogger } from '../Logger';
import type { Client } from '../ClientManager/client';
import {
  SCRIPT_ELEVATED_START_ALLOWANCE_MS,
  SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS,
} from '../Config/constants';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as UUIDManager } from '../UUID';
import { ExecutionLog } from './output-log';
import { ToPublicScriptExecution } from './public-view';
import {
  DEPLOY_TASK_NAME,
  DescribeFailedDeployment,
  GetSentDeployment,
  IsDeploymentDue,
  NoteDeploymentAnswered,
  NoteDeploymentSent,
  RetryFailedDeployment,
  SetDeploymentHoldListener,
} from './deployment-hold';
import type {
  ExecutionOutputView,
  ScriptExecutionTimer,
  ScriptOutputChunk,
} from '@showtrak/protocol';

const Logger = CreateLogger('ScriptExecutionManager');

// The subset of a script definition this manager reads. Covers both a full
// ScriptManager entry and the synthetic `{ ID, Name }` stub used for internal
// tasks; platform fields are therefore optional.
interface DispatchableScript {
  ID: string;
  Name: string;
  Timeout?: number;
  Platforms?: Record<string, unknown>;
  CompatiblePlatforms?: string[];
  /** Run as administrator on the client (see ../ElevationManager). */
  Elevated?: boolean;
  /** Its Script.json, which says whether it restarts or shuts down the computer. */
  Config?: unknown;
  /** False when its Script.json could not be read, with the reason in ParseError. */
  isValid?: boolean;
  ParseError?: string;
}

import { Manager as ScriptManager } from '../ScriptManager';
import { DescribeBrokenScript, DescribeLeftOut } from '../ScriptManager/client-catalog';
import { Manager as ClientManager } from '../ClientManager';
import { DescribeElevationBlock, GetElevationBlockReason } from '../../common/elevation';
import { NormalizeClientPlatform } from '../../common/client-platform';
import { PowerActionOf } from '../../common/power-action';

interface ScriptExecution {
  Internal: boolean;
  RequestID: string;
  Status: 'Pending' | 'Failed' | 'Completed';
  Progress: number;
  StatusText: string;
  Timer: ScriptExecutionTimer;
  Client: Client;
  Script: DispatchableScript;
  Error?: string | null;
  // Per-client sequential queue bookkeeping. A script execution stays queued
  // (Dispatched=false, Status=Pending, StatusText='Queued') until the client is
  // idle, at which point it is dispatched. Internal tasks dispatch immediately
  // and are excluded from the per-client gate.
  Dispatched: boolean;
  // The client reported it: its run-on-launch script could not be started. Never
  // sent by this server, and settled from the start (see RecordLaunchFailure).
  OnLaunch?: boolean;
  // Timeout to arm when this entry is dispatched (not while it waits in queue).
  Timeout?: number;
  // Handle for the pending timeout watchdog; cleared once the request settles
  // so a completed execution never leaves a live timer dangling.
  TimeoutHandle?: ReturnType<typeof setTimeout> | null;
  // Not sent yet because a deployment to its client has not ended (see HoldForDeployment).
  Held?: boolean;
  // Console history for the panel's console view. Never part of the public
  // projection: it is fetched on demand (GetOutput), not pushed with every
  // update, and it goes away with its row.
  Log?: ExecutionLog;
}

// The console log of an execution, created on first use.
function LogOf(Request: ScriptExecution): ExecutionLog {
  if (!Request.Log) Request.Log = new ExecutionLog();
  return Request.Log;
}

// FIFO-ish list used for UI progress; not a strict job queue
let ScriptExecutions: ScriptExecution[] = [];

function NormalizeClientPlatformKey(Client: Client): string | null {
  return NormalizeClientPlatform(Client && Client.OperatingSystem);
}

function ResolveDispatchBlockReason(Script: DispatchableScript, Client: Client): string | null {
  if (Client.Outdated) return OUTDATED_CLIENT_MESSAGE;
  // The client may still hold the last version that worked. That is not the one asked for.
  const Broken = DescribeBrokenScript(Script);
  if (Broken) return `Not started: ${Broken}`;

  const PlatformKey = NormalizeClientPlatformKey(Client);
  if (!PlatformKey) {
    return 'Failed to determine client operating system.';
  }

  const Platforms: Record<string, unknown> = Script && Script.Platforms ? Script.Platforms : {};
  const PlatformValue = Platforms[PlatformKey];
  const PlatformPath = typeof PlatformValue === 'string' ? PlatformValue.trim() : '';
  if (!PlatformPath) {
    return `No ${PlatformKey} script is configured for this script.`;
  }

  const Compatible: string[] = Array.isArray(Script.CompatiblePlatforms)
    ? Script.CompatiblePlatforms
    : [];
  if (!Compatible.includes(PlatformKey)) {
    return `${PlatformKey} script file "${PlatformPath}" was not found.`;
  }

  // A script set to run as administrator is only sent to a client that said it
  // can (and to none that predates the setting, which would run it without):
  // run without the rights it was written for, it would fail half way through
  // whatever it was meant to do.
  if (Script.Elevated === true) {
    const Reason = GetElevationBlockReason(Client);
    if (Reason) return `Cannot run as administrator: ${DescribeElevationBlock(Reason)}`;
  }

  return null;
}

/** What goes to the client with a run, beyond which script (ExecuteScriptOptions). */
export interface DispatchOptions {
  Elevated: boolean;
}

// Injected by the Server layer: performs the actual socket emit that starts a
// script on a client. Kept as a seam so this manager can own every queue and
// dispatch decision (enqueue, completion, timeout) in one place rather than
// scattering the "dispatch the next queued script" logic across call sites.
type DispatchHandlerFunction = (
  UUID: string,
  RequestID: string,
  ScriptID: string,
  Options: DispatchOptions
) => void;

let DispatchHandler: DispatchHandlerFunction | null = null;

function SetDispatchHandler(Handler: DispatchHandlerFunction): void {
  DispatchHandler = Handler;
}

// The time a script is given. Invalid (unparseable) scripts have no Timeout field.
function TimeoutOf(Script: DispatchableScript): number {
  const { Timeout } = Script;
  return typeof Timeout === 'number' && Number.isInteger(Timeout) && Timeout > 0
    ? Timeout
    : SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS;
}

// A script that will not be sent to its client after all.
function FailUnsent(Entry: ScriptExecution, Reason: string): void {
  Manager.ClearTimeout(Entry);
  Entry.Dispatched = true;
  Entry.Status = 'Failed';
  Entry.Error = Reason;
  Entry.StatusText = 'Failed';
  Entry.Timer.End = Date.now();
  Entry.Timer.Duration = 0;
  LogOf(Entry).Result(Reason, Entry.Timer.End);
  BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);
}

// The scripts still waiting to be sent: a client's, or everyone's.
function GetUnsent(UUID?: string): ScriptExecution[] {
  return ScriptExecutions.filter(
    (e) =>
      !e.Internal &&
      !e.Dispatched &&
      e.Status === 'Pending' &&
      (UUID === undefined || e.Client?.UUID === UUID)
  );
}

// What a run says it is doing while it waits for a deployment. Still "Queued": it has
// not started, and that is how the apps that list runs tell.
const WAITING_FOR_DEPLOYMENT = 'Queued: waiting for script deployment';

// The client is about to get a newer copy of the scripts, and would run the old
// one. Its queue waits until that deployment has ended, however long it takes.
function HoldForDeployment(UUID: string): void {
  const Waiting = GetUnsent(UUID).filter((Entry) => !Entry.Held);
  for (const Entry of Waiting) {
    Entry.Held = true;
    Entry.StatusText = WAITING_FOR_DEPLOYMENT;
    LogOf(Entry).Stage('Waiting for the latest scripts to be deployed', Date.now());
  }
  if (Waiting.length > 0) BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);
}

// A deployment to a client that is gone does not end, and a run must not start
// whenever its machine happens to come back: what waited for one ends here.
function GiveUpHeld(Reason: string, UUID?: string): void {
  for (const Entry of GetUnsent(UUID)) if (Entry.Held) FailUnsent(Entry, Reason);
}
BroadcastManager.on('ClientUpdated', (Target?: Client) => {
  if (!Target || Target.Online !== false) return;
  GiveUpHeld('Client is offline', Target.UUID);
  CompletePowerAction(Target.UUID);
});

// The client went offline while a script that restarts or shuts down its computer was
// running there. The script did what it is for, and nobody is left to say so.
function CompletePowerAction(UUID: string): void {
  const Running = ScriptExecutions.find(
    (e) => !e.Internal && e.Client?.UUID === UUID && e.Dispatched && e.Status === 'Pending'
  );
  const Action = Running ? PowerActionOf(Running.Script) : null;
  if (!Running || !Action) return;
  const Doing = Action === 'Restart' ? 'restarting' : 'shutting down';
  LogOf(Running).Stage(`Client went offline: ${Doing}`, Date.now());
  SettleRequest(Running.RequestID, null);
}
BroadcastManager.on('ClientDeleted', (UUID: string) =>
  GiveUpHeld('Not started: the client was deleted', UUID)
);
// Another show was opened: these runs were for the clients of the one before.
BroadcastManager.on('ClientListLoaded', () =>
  GiveUpHeld('Not started: another show file was opened')
);

// A deployment has ended, or is not coming after all: send what waited for it.
// Whatever is still queued goes out as the script is now, not as it was when the
// run was asked for (its time limit, and whether it runs as administrator).
async function ResumeQueues(): Promise<void> {
  const Unsent = GetUnsent();
  for (const Entry of Unsent) {
    const Script = await ScriptManager.Get(Entry.Script.ID);
    if (!Script || Entry.Dispatched) continue;
    Entry.Script = Script;
    Entry.Timeout = TimeoutOf(Script);
  }
  for (const UUID of new Set(Unsent.map((Entry) => Entry.Client.UUID))) {
    if (!IsDeploymentDue(UUID)) PumpClient(UUID);
  }
}

SetDeploymentHoldListener(() => {
  ResumeQueues().catch((Err) => Logger.error('Failed to resume the script queues:', Err));
});

// Per-client sequential dispatch. Each client runs one script at a time: if the
// client already has a dispatched-but-unsettled script, do nothing; otherwise
// dispatch the oldest queued (not-yet-dispatched) script for that client. Called
// on enqueue and whenever an in-flight script settles (completion or timeout),
// so a client steadily works through its queue top-to-bottom.
function PumpClient(UUID: string | null | undefined): void {
  if (!UUID) return;
  const Busy = ScriptExecutions.some(
    (e) =>
      !e.Internal && e.Client && e.Client.UUID === UUID && e.Dispatched && e.Status === 'Pending'
  );
  if (Busy) return;
  const Next = ScriptExecutions.find(
    (e) =>
      !e.Internal && e.Client && e.Client.UUID === UUID && !e.Dispatched && e.Status === 'Pending'
  );
  if (!Next) return;

  // Re-validate eligibility at dispatch time, not just at enqueue. A script can
  // wait in this queue behind an in-flight one for a long time, and the client
  // may go offline (or otherwise become ineligible) in the meantime; the
  // enqueue-time fast-fail only covers the instant of enqueue. Without this,
  // dispatching to a now-dead client parks a live entry that holds the client's
  // whole queue hostage until its full timeout elapses. Client is the live
  // cached instance (ClientManager mutates it in place), so `.Online` is current.
  const BlockReason = !Next.Client.Online
    ? 'Client is offline'
    : ResolveDispatchBlockReason(Next.Script, Next.Client);
  if (BlockReason) {
    FailUnsent(Next, BlockReason);
    // This entry is settled and no longer blocks the client; try the next
    // queued script (which is re-validated the same way). Failed/settled entries
    // are excluded from both checks above, so this recursion terminates.
    PumpClient(UUID);
    return;
  }

  if (IsDeploymentDue(UUID)) {
    HoldForDeployment(UUID);
    return;
  }
  // The last deployment did not bring this script, and no other is on its way: the
  // client would run the old version.
  const Failure = DescribeFailedDeployment(Next.Client, Next.Script.ID);
  if (Failure !== null) {
    FailUnsent(Next, `Not started: ${Failure}`);
    PumpClient(UUID);
    return;
  }
  // What waited for a deployment now waits for its turn, like any other.
  for (const Entry of GetUnsent(UUID)) {
    if (Entry.Held) Entry.StatusText = 'Queued';
    Entry.Held = false;
  }

  Next.Dispatched = true;
  // Start the clock (and arm the timeout watchdog) at real dispatch time so the
  // time a script spent waiting in the queue is not counted against it.
  Next.Timer.Start = Date.now();
  Next.StatusText = 'Pending';
  const Elevated = !!Next.Script && Next.Script.Elevated === true;
  LogOf(Next).Stage(
    Elevated ? 'Sent to client, to run as administrator' : 'Sent to client',
    Next.Timer.Start
  );
  // Run through the client's helper, the script's own time only starts once
  // the helper has it running (see SCRIPT_ELEVATED_START_ALLOWANCE_MS). A
  // client that is itself an administrator starts it at once, like any other.
  const ThroughHelper =
    Elevated && (!Next.Client.Elevation || Next.Client.Elevation.Mode !== 'native');
  Manager.SetTimeout(
    Next.RequestID,
    (Next.Timeout || SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS) +
      (ThroughHelper ? SCRIPT_ELEVATED_START_ALLOWANCE_MS : 0)
  );
  const PowerAction = PowerActionOf(Next.Script);
  if (PowerAction) ClientManager.ExpectPowerAction(UUID, PowerAction, Next.Script.Name);
  if (DispatchHandler) {
    // Said with every run, either way: the server's word at this moment is
    // what counts, not the catalog the client happens to hold.
    DispatchHandler(UUID, Next.RequestID, String(Next.Script ? Next.Script.ID : ''), { Elevated });
  } else {
    Logger.warn('No dispatch handler registered; queued script will not start');
  }
  BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);
}

const Manager = {
  async GetAllExecutions(): Promise<ScriptExecution[]> {
    return ScriptExecutions;
  },

  async GetExecution(RequestID: string): Promise<ScriptExecution | null> {
    return ScriptExecutions.find((execution) => execution.RequestID === RequestID) || null;
  },

  // Retention: forget settled (Completed/Failed) entries that finished before
  // `Cutoff`. Pending ones are never touched, however old. Returns how many were
  // dropped, and only notifies the UI when something actually changed.
  PruneSettledBefore(Cutoff: number): number {
    const Remaining: ScriptExecution[] = [];
    let Dropped = 0;
    for (const Request of ScriptExecutions) {
      const FinishedAt = Request.Timer && Request.Timer.End != null ? Request.Timer.End : null;
      if (Request.Status !== 'Pending' && FinishedAt != null && FinishedAt < Cutoff) {
        Manager.ClearTimeout(Request);
        Dropped += 1;
      } else {
        Remaining.push(Request);
      }
    }
    if (!Dropped) return 0;
    ScriptExecutions = Remaining;
    BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);
    return Dropped;
  },

  // Drop only settled (Completed/Failed) entries, preserving anything still
  // Pending (queued or in flight). Used as the "reset" when a new batch starts
  // so a fresh run clears the finished rows from the last batch but never
  // disturbs scripts that are still queued or running.
  async ClearSettled(): Promise<void> {
    const Remaining: ScriptExecution[] = [];
    for (const Request of ScriptExecutions) {
      if (Request.Status === 'Pending') {
        Remaining.push(Request);
      } else {
        Manager.ClearTimeout(Request);
      }
    }
    ScriptExecutions = Remaining;
    BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);
  },

  // Drop specific settled (Completed/Failed) rows, e.g. the failures a retry is
  // about to replace. Pending rows are never touched. Returns how many went.
  async RemoveSettled(RequestIDs: string[]): Promise<number> {
    const Drop = new Set(RequestIDs);
    const Remaining: ScriptExecution[] = [];
    let Removed = 0;
    for (const Request of ScriptExecutions) {
      if (Drop.has(Request.RequestID) && Request.Status !== 'Pending') {
        Manager.ClearTimeout(Request);
        Removed++;
      } else {
        Remaining.push(Request);
      }
    }
    if (Removed > 0) {
      ScriptExecutions = Remaining;
      BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);
    }
    return Removed;
  },

  // Clear a request's pending timeout watchdog, if one is armed.
  ClearTimeout(Request: ScriptExecution): void {
    if (Request.TimeoutHandle) {
      clearTimeout(Request.TimeoutHandle);
      Request.TimeoutHandle = null;
    }
  },

  // The client's program started anew at some point after `Before`: whatever it was
  // running then went down with it, and nobody is left to report on it. Settled
  // now, so that what waits behind it does not wait for its timeout.
  async FailInterrupted(UUID: string, Before: number): Promise<void> {
    for (const Request of [...ScriptExecutions]) {
      if (Request.Internal || !Request.Dispatched || Request.Status !== 'Pending') continue;
      if (Request.Client?.UUID !== UUID || Request.Timer.Start >= Before) continue;
      // Which is the whole point of a script that restarts the computer.
      const Expected = PowerActionOf(Request.Script) !== null;
      await Manager.Complete(
        Request.RequestID,
        Expected ? null : 'ShowTrak Client restarted while this script was running'
      );
    }
  },

  // The client connected anew at `ConnectedAt`. A deployment sent before that whose
  // task has already been given up on will not be answered any more.
  async ForgetLostDeployment(UUID: string, ConnectedAt: number): Promise<void> {
    const RequestID = GetSentDeployment(UUID, ConnectedAt);
    if (!RequestID) return;
    const Request = ScriptExecutions.find((execution) => execution.RequestID === RequestID);
    if (Request && Request.Status === 'Pending') return;
    NoteDeploymentAnswered(RequestID, 'the connection to the client was lost');
    await ResumeQueues();
  },

  // This client's tasks of that name that were sent before `Before` and are still
  // waiting for an answer.
  GetUnanswered(UUID: string, TaskName: string, Before: number): string[] {
    return ScriptExecutions.filter(
      (Request) =>
        Request.Internal &&
        Request.Status === 'Pending' &&
        Request.Script.Name === TaskName &&
        Request.Client?.UUID === UUID &&
        Request.Timer.Start < Before
    ).map((Request) => Request.RequestID);
  },

  // Convert a pending request to Failed after Timeout ms, if still pending.
  // Label names what timed out in the error shown to the operator.
  SetTimeout(RequestID: string, Timeout: number, Label = 'Script execution'): void {
    const Target = ScriptExecutions.find((execution) => execution.RequestID === RequestID);
    if (!Target) return;
    // Replace any timer already armed for this request (e.g. a re-queue).
    Manager.ClearTimeout(Target);
    Target.TimeoutHandle = setTimeout(() => {
      const Request = ScriptExecutions.find((execution) => execution.RequestID === RequestID);
      if (!Request) return;
      Request.TimeoutHandle = null;
      if (Request.Status === 'Pending') {
        Request.Status = 'Failed';
        Request.StatusText = 'Failed';
        Request.Error = Label + ' timed out after ' + Timeout + 'ms';
        Request.Timer.End = Date.now();
        Request.Timer.Duration = Request.Timer.End - Request.Timer.Start;
        LogOf(Request).Result(Request.Error, Request.Timer.End);
        // Cut off, not failed: the computer may be going down all the same.
        NotePowerActionEnded(Request, true);
      }
      BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);
      // The client is free again; dispatch its next queued script.
      if (!Request.Internal) PumpClient(Request.Client ? Request.Client.UUID : null);
    }, Timeout);
    // The timeout watchdog must not, by itself, keep the process alive.
    if (typeof Target.TimeoutHandle.unref === 'function') Target.TimeoutHandle.unref();
    return;
  },

  // Enqueue a synthetic/internal action for a client (e.g., Wake on LAN)
  async AddInternalTaskToQueue(UUID: string, TaskName: string): Promise<string | undefined> {
    const [Err, Client] = await ClientManager.Get(UUID);
    if (Err || !Client) return;

    const RequestID = UUIDManager.Generate();

    ScriptExecutions.push({
      Internal: true,
      RequestID: RequestID,
      Status: 'Pending',
      // Internal tasks are emitted immediately by the caller and are not part of
      // the per-client script queue, so they are marked dispatched up front.
      Dispatched: true,
      Progress: 0,
      StatusText: 'Pending',
      Timer: {
        Start: Date.now(),
        End: null,
        Duration: null,
      },
      Client: Client,
      Script: {
        ID: TaskName,
        Name: TaskName,
      },
      Log: (() => {
        const Log = new ExecutionLog();
        Log.Stage('Started', Date.now());
        return Log;
      })(),
    });

    if (TaskName === DEPLOY_TASK_NAME) NoteDeploymentSent(UUID, RequestID);
    Manager.SetTimeout(RequestID, SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS);

    BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);

    return RequestID;
  },

  // Enqueue a script for a client. Always appends to the bottom of the queue,
  // never replaces an existing entry, so starting a new run while one is in
  // flight leaves the running/queued work untouched and the new script simply
  // waits its turn (per-client sequential execution, driven by PumpClient).
  async AddToQueue(UUID: string, ScriptID: string): Promise<string | undefined> {
    const Script = await ScriptManager.Get(ScriptID);
    if (!Script) return;

    const [Err, Client] = await ClientManager.Get(UUID);
    if (Err || !Client) return;

    const RequestID = UUIDManager.Generate();

    const Entry: ScriptExecution = {
      Internal: false,
      RequestID: RequestID,
      Status: 'Pending',
      Dispatched: false,
      Progress: 0,
      StatusText: 'Queued',
      Timer: {
        Start: Date.now(),
        End: null,
        Duration: null,
      },
      Client: Client,
      Script: Script,
      Timeout: TimeoutOf(Script),
    };
    LogOf(Entry).Stage('Queued', Entry.Timer.Start);
    ScriptExecutions.push(Entry);

    // An offline or incompatible client can never receive the dispatch, so fail
    // the request now rather than leaving it queued and blocking the client.
    const DispatchBlockReason = Client.Online
      ? ResolveDispatchBlockReason(Script, Client)
      : 'Client is offline';
    if (DispatchBlockReason) {
      FailUnsent(Entry, DispatchBlockReason);
      return RequestID;
    }

    RetryFailedDeployment(Client, ScriptID);
    BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);
    // Dispatch now if the client is idle; otherwise this entry waits behind the
    // client's in-flight script and is dispatched when that one settles.
    PumpClient(UUID);

    return RequestID;
  },

  // A client's run-on-launch script could not be started. Nobody asked for that
  // run here, so it gets a row of its own, already failed: the operator sees it
  // in the panel with the reason, can retry it, and a "script failed" alert
  // covers it. A client that starts again and still cannot replaces its row.
  async RecordLaunchFailure(
    UUID: string,
    ScriptID: string,
    Reason: string
  ): Promise<string | undefined> {
    const Script = await ScriptManager.Get(ScriptID);
    if (!Script) return;
    const [Err, Client] = await ClientManager.Get(UUID);
    if (Err || !Client || Client.Integrated) return;

    const Now = Date.now();
    const Message = `Run on Launch: ${Reason}`;
    const Entry: ScriptExecution = {
      Internal: false,
      RequestID: UUIDManager.Generate(),
      Status: 'Failed',
      Dispatched: true,
      Progress: 0,
      StatusText: 'Failed',
      Timer: { Start: Now, End: Now, Duration: 0 },
      Client,
      Script,
      Error: Message,
      OnLaunch: true,
    };
    LogOf(Entry).Result(Message, Now);
    ScriptExecutions = ScriptExecutions.filter(
      (Old) => !(Old.OnLaunch && Old.Client?.UUID === UUID && Old.Script.ID === ScriptID)
    );
    ScriptExecutions.push(Entry);
    Logger.warn(`Run on launch failed on ${UUID}: ${Reason}`);
    BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);
    return Entry.RequestID;
  },

  async ShouldDispatch(RequestID: string): Promise<boolean> {
    const Request = ScriptExecutions.find((execution) => execution.RequestID === RequestID);
    return !!(Request && Request.Status === 'Pending');
  },

  // Update request progress without completing the task. Passing null for
  // Progress leaves the current value alone, which is how a caller that only
  // has a status line to report (an integrated event's feedback) updates the
  // text without knocking the bar back to zero.
  async UpdateProgress(
    RequestID: string,
    Progress: unknown = 0,
    StatusText: string | null = null
  ): Promise<void> {
    const Request = ScriptExecutions.find((execution) => execution.RequestID === RequestID);
    if (!Request) return;
    if (Request.Status !== 'Pending') return;

    if (Progress !== null) {
      let NormalizedProgress = Number(Progress);
      if (!Number.isFinite(NormalizedProgress)) NormalizedProgress = 0;
      if (NormalizedProgress < 0) NormalizedProgress = 0;
      if (NormalizedProgress > 100) NormalizedProgress = 100;

      Request.Progress = Math.round(NormalizedProgress);
    }
    if (typeof StatusText === 'string' && StatusText.trim().length > 0) {
      Request.StatusText = StatusText.trim();
      // Below the Running stage (50) the text names a lifecycle step; from it
      // on, anything but the word 'Running' is the latest console line.
      const Text = Request.StatusText;
      if (Request.Progress < 50 || Text === 'Running') LogOf(Request).Stage(Text, Date.now());
      else LogOf(Request).Tail(Text, Date.now());
    }

    BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);
  },

  // Console output streamed by a client for one of ITS running executions.
  // Output for another client's request, or for one that has already settled,
  // is ignored. Returns whether it was recorded.
  AppendOutput(
    RequestID: string,
    FromUUID: string,
    Chunks: ScriptOutputChunk[],
    Truncated = false
  ): boolean {
    const Request = ScriptExecutions.find((execution) => execution.RequestID === RequestID);
    if (!Request || Request.Status !== 'Pending') return false;
    if (!Request.Client || Request.Client.UUID !== FromUUID) return false;
    const Log = LogOf(Request);
    const Now = Date.now();
    for (const Chunk of Chunks) Log.Output(Chunk.Stream, Chunk.Text, Now);
    if (Truncated) Log.ClientTruncated = true;
    return true;
  },

  // An execution's console history after AfterSeq, or null when the execution
  // is no longer tracked (cleared from the panel, or replaced by a retry).
  GetOutput(RequestID: string, AfterSeq = 0): ExecutionOutputView | null {
    const Request = ScriptExecutions.find((execution) => execution.RequestID === RequestID);
    if (!Request) return null;
    const Log = LogOf(Request);
    const { Entries, LastSeq } = Log.Since(AfterSeq);
    return {
      RequestID: Request.RequestID,
      Status: Request.Status,
      Entries,
      LastSeq,
      Trimmed: Log.Trimmed,
      HasStreamOutput: Log.HasStreamOutput,
      ClientTruncated: Log.ClientTruncated,
    };
  },

  // Mark a request as completed or failed; compute duration and broadcast
  async Complete(RequestID: string, Err: unknown, Whole?: string | null): Promise<void> {
    // Read first: this counts even when the task has timed out, or its row is gone.
    const Deployed = NoteDeploymentAnswered(RequestID, Err, Whole);
    // The client has everything it was sent, so nothing waits for it any more. The row
    // still says which scripts were not part of that.
    const Deployment = (Err ? [] : ScriptExecutions).find(
      (Request) =>
        Request.RequestID === RequestID &&
        Request.Internal &&
        Request.Script.Name === DEPLOY_TASK_NAME
    );
    const OS = Deployment?.Client?.OperatingSystem;
    const LeftOut = Deployment ? DescribeLeftOut(await ScriptManager.GetScripts(), OS) : null;
    SettleRequest(RequestID, Err, LeftOut);
    if (Deployed) await ResumeQueues();
  },
};

// From here on the client has a little time left to go offline without that being a fault.
function NotePowerActionEnded(Request: ScriptExecution, Ran: boolean): void {
  if (Request.Internal || !PowerActionOf(Request.Script)) return;
  ClientManager.EndPowerAction(Request.Client.UUID, Ran);
}

function SettleRequest(RequestID: string, Err: unknown, LeftOut: string | null = null): void {
  const Request = ScriptExecutions.find((execution) => execution.RequestID === RequestID);
  if (Err) Logger.error(`Script execution failed for ${Request?.Client?.UUID}`, Err);
  if (!Request) return;
  // The first answer stands. Only a success that arrives after its timeout
  // corrects what is shown; a second answer (two machines on one identity)
  // must not turn a finished run into a failure, or raise an alert for it.
  if (Request.Status === 'Completed' || (Request.Status === 'Failed' && Err)) return;
  Manager.ClearTimeout(Request);
  if (Err)
    Request.Error = typeof Err === 'string' ? Err : (Err as Error).message || 'Unknown error';
  else Request.Error = LeftOut;
  Request.Status = Request.Error ? 'Failed' : 'Completed';
  Request.Progress = Request.Error ? Request.Progress || 0 : 100;
  Request.StatusText = Request.Status;
  Request.Timer.End = Date.now();
  Request.Timer.Duration = Request.Timer.End - Request.Timer.Start;
  LogOf(Request).Result(Request.Error, Request.Timer.End);
  NotePowerActionEnded(Request, !Request.Error);
  BroadcastManager.emit('ScriptExecutionUpdated', ScriptExecutions);
  // The client is free again; dispatch its next queued script (if any).
  if (!Request.Internal) PumpClient(Request.Client ? Request.Client.UUID : null);
}

export { Manager, ToPublicScriptExecution, SetDispatchHandler };
export type { ScriptExecution };
