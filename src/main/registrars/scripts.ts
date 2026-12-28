// IPC registrar: script execution, script-catalog management, and local script
// file open/run. Extracted verbatim from main.ts, including the
// `openFileWithWorkspaceEditor` / `runCommandForOpen` helpers that only
// Scripts:OpenFile uses.

import { CreateLogger } from '../../Modules/Logger';
import { SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS } from '../../Modules/Config/constants';
import { RPC } from '../rpc';
import { validationErrorTuple } from '../ipc/create-handler';
import { TriggerScriptDeployment } from '../deployment';
import {
  resolveContainedScriptFile,
  normalizeRelativePathForCompare,
  getLocalPlatformKey,
  runLocalScriptFile,
} from '../local-scripts';
import { ParseArgumentString } from '@showtrak/protocol/common';
import { shell } from 'electron';
import path from 'path';
import fs from 'fs';
import type { ScriptManagerEntry } from '@showtrak/protocol';
import { runToExit } from '../run-to-exit';
import { Manager as ServerManager } from '../../Modules/Server';
import { Manager as ScriptManager } from '../../Modules/ScriptManager';
import { DescribeScriptProblem } from '../../Modules/ScriptManager/client-catalog';
import { Manager as ClientManager } from '../../Modules/ClientManager';
import { Manager as ScriptExecutionManager } from '../../Modules/ScriptExecutionManager';
import { PlanRetries } from '../../Modules/ScriptExecutionManager/retry';
import { Manager as ScriptWhitelistManager } from '../../Modules/ScriptWhitelistManager';
import { Manager as SampleScriptsManager } from '../../Modules/SampleScripts';
import { Manager as SettingsManager } from '../../Modules/SettingsManager';
import { Manager as AppDataManager } from '../../Modules/AppData';
import { Manager as BroadcastManager } from '../../Modules/Broadcast';
import { Manager as IPCValidation } from '../../Modules/IPCValidation';
import { RecordAction } from '../../Modules/AuditLog/edits';
import { Line, Value } from '../../Modules/AuditLog/message';
import { ClientDisplayName } from '../../Modules/AuditLog/status';
import { AuditBefore, AuditStep } from '../../Modules/Shared/audit-names';

const Logger = CreateLogger('Main');

// One action line per client a script or event was sent to, failed or not.
// Clients outside a script's whitelist were never sent it (ExecuteScripts drops
// them silently), so they are left out here too. The managers are required
// lazily: nothing here is needed unless the audit log is recording.
async function RecordDispatch(
  Targets: string[],
  Dispatch: { failed?: Array<{ UUID: string; message: string }> } | null | undefined,
  Summary: (Client: { IntegratedActions?: unknown }) => ReturnType<typeof Line>,
  ScriptID: string | null
): Promise<void> {
  await AuditStep(async () => {
    const { Manager: TagManager } =
      require('../../Modules/TagManager') as typeof import('../../Modules/TagManager');
    const Failed = (Dispatch && Dispatch.failed) || [];
    const Scope = ScriptID ? await ScriptWhitelistManager.GetScope(ScriptID) : null;
    const Restricted = !!Scope && !Scope.Workspace;
    const AllTags = Restricted ? await TagManager.GetAllViews() : [];
    const FailedBy = new Map(Failed.map((Entry) => [Entry.UUID, Entry.message]));
    for (const UUID of Targets) {
      const [Err, Client] = await ClientManager.Get(UUID);
      if (Err || !Client) continue;
      if (Restricted && !ScriptWhitelistManager.IsClientAllowed(Scope, Client, AllTags)) continue;
      const Failure = FailedBy.get(UUID);
      RecordAction({
        EntityType: 'client',
        EntityID: UUID,
        EntityName: ClientDisplayName(Client),
        Summary: Summary(Client),
        Severity: Failure ? 'error' : 'info',
        Details: Failure ? [Failure] : [],
      });
    }
  });
}

// The label a client gives the integrated action `EventID`, or the ID itself
// when the client offers no action by that ID.
function IntegratedActionLabel(Client: { IntegratedActions?: unknown }, EventID: string): string {
  const Action = (Array.isArray(Client.IntegratedActions) ? Client.IntegratedActions : []).find(
    (Entry: { ID?: unknown }) => Entry && Entry.ID === EventID
  ) as { Label?: string } | undefined;
  return (Action && Action.Label) || EventID;
}

// Run the command that opens a file in an editor, resolving to null when it
// worked or to why it did not. It has worked when the command's own process
// has exited 0: an editor it started may hold the command's output open for as
// long as it runs, and that is not waited for (see ../run-to-exit).
async function runCommandForOpen(command: string, args: string[]): Promise<string | null> {
  const Run = await runToExit(command, args);
  return Run.Failed ? Run.Message || 'Error' : null;
}

// The command that opens a file in Visual Studio Code on this platform.
function visualStudioCodeOpenCommand(filePath: string): [string, string[]] {
  if (process.platform === 'darwin') return ['open', ['-a', 'Visual Studio Code', filePath]];
  if (process.platform === 'win32') return ['cmd', ['/c', 'code', '-g', filePath]];
  return ['code', ['-g', filePath]];
}

async function openFileWithWorkspaceEditor(filePath: string) {
  const selectedEditor = await SettingsManager.GetValue('SYSTEM_WORKSPACE_DEFAULT_EDITOR');
  const editorName = String(selectedEditor || 'System Default').trim();

  if (!editorName || editorName === 'System Default') {
    return shell.openPath(filePath);
  }

  if (editorName === 'Visual Studio Code') {
    const [command, args] = visualStudioCodeOpenCommand(filePath);
    const openErr = await runCommandForOpen(command, args);
    if (!openErr) return '';
    Logger.warn('Open in Visual Studio Code failed, falling back to system default:', openErr);
    return shell.openPath(filePath);
  }

  return shell.openPath(filePath);
}

// Running a script or an integrated event on clients.
function registerScriptDispatch(): void {
  RPC.handle(
    'ExecuteScript',
    async (_Event: unknown, Scripts: unknown, Targets: unknown, ResetList: unknown) => {
      let ValidScripts, ValidTargets, ValidResetList;
      try {
        ValidScripts = IPCValidation.ScriptID(Scripts);
        ValidTargets = IPCValidation.UUIDList(Targets || [], 'Targets');
        ValidResetList = IPCValidation.Boolean(ResetList, 'ResetList');
      } catch (error) {
        return validationErrorTuple(error);
      }
      const Dispatch = await ServerManager.ExecuteScripts(
        ValidScripts,
        ValidTargets,
        ValidResetList
      );
      const Ran = await AuditBefore(async () => {
        const Script = await ScriptManager.Get(ValidScripts);
        return {
          Name: Script?.Name || ValidScripts,
          Elevated: !!Script && Script.Elevated === true,
        };
      });
      const ScriptName = Ran?.Name;
      // A run with administrator rights is recorded as one.
      await RecordDispatch(
        ValidTargets,
        Dispatch,
        () =>
          Ran?.Elevated
            ? Line('Ran script ', Value(ScriptName || ValidScripts), ' as administrator')
            : Line('Ran script ', Value(ScriptName || ValidScripts)),
        ValidScripts
      );
      return [null, true];
    }
  );

  // Trigger an integrated client action (event) on the selected integrated
  // clients. Validated like ExecuteScript but routed through the integrated
  // event protocol.
  RPC.handle(
    'TriggerIntegratedEvent',
    async (_Event: unknown, EventID: unknown, Targets: unknown) => {
      let ValidEventID, ValidTargets;
      try {
        ValidEventID = IPCValidation.IntegratedEventID(EventID);
        ValidTargets = IPCValidation.UUIDList(Targets || [], 'Targets');
      } catch (error) {
        return validationErrorTuple(error);
      }
      const Dispatch = await ServerManager.TriggerIntegratedEvent(ValidEventID, ValidTargets);
      await RecordDispatch(
        ValidTargets,
        Dispatch,
        (Client) => Line('Triggered ', Value(IntegratedActionLabel(Client, ValidEventID))),
        null
      );
      return [null, true];
    }
  );
}

// The execution panel: retrying failed runs, a run's console output, and
// clearing the finished rows.
// The failed rows a retry is replacing right now.
const RetryingRows = new Set<string>();

function registerExecutionPanel(): void {
  // Retry failed executions from the execution panel. Each retryable failure
  // (see ScriptExecutionManager/retry) has its row dropped and its action
  // re-dispatched through the normal path, so the retry takes the failure's
  // place in the panel and the whitelist, per-client queue and audit log apply
  // exactly as on the first run. Rows that cannot be retried (or whose script
  // has since been deleted) are left as they are.
  RPC.handle('Scripts:RetryExecutions', async (_Event: unknown, RequestIDs: unknown) => {
    let ValidIDs: string[];
    try {
      ValidIDs = IPCValidation.UUIDList(RequestIDs, 'RequestIDs');
    } catch (error) {
      return validationErrorTuple(error);
    }
    // Two retries of the same failure (two operators, or a surface that sends
    // it twice) are one: the second finds its rows taken.
    const Taken = ValidIDs.filter((RequestID) => !RetryingRows.has(RequestID));
    for (const RequestID of Taken) RetryingRows.add(RequestID);
    const Groups: ReturnType<typeof PlanRetries> = [];
    try {
      const Executions = await Promise.all(
        Taken.map((RequestID) => ScriptExecutionManager.GetExecution(RequestID))
      );
      for (const Group of PlanRetries(Executions)) {
        if (Group.Kind === 'script' && !(await ScriptManager.Get(Group.ID))) continue;
        Groups.push(Group);
      }
      await ScriptExecutionManager.RemoveSettled(Groups.flatMap((Group) => Group.RequestIDs));
    } finally {
      for (const RequestID of Taken) RetryingRows.delete(RequestID);
    }
    let Retried = 0;
    for (const Group of Groups) {
      Retried += Group.Targets.length;
      if (Group.Kind === 'script') {
        const Dispatch = await ServerManager.ExecuteScripts(Group.ID, Group.Targets, false);
        const ScriptName = await AuditBefore(
          async () => (await ScriptManager.Get(Group.ID))?.Name || Group.ID
        );
        await RecordDispatch(
          Group.Targets,
          Dispatch,
          () => Line('Retried script ', Value(ScriptName || Group.ID)),
          Group.ID
        );
      } else {
        const Dispatch = await ServerManager.TriggerIntegratedEvent(Group.ID, Group.Targets);
        await RecordDispatch(
          Group.Targets,
          Dispatch,
          (Client) => Line('Retried ', Value(IntegratedActionLabel(Client, Group.ID))),
          null
        );
      }
    }
    return [null, { Retried }];
  });

  // An execution's console history for the panel's console view: the entries
  // after AfterSeq (0 = everything kept). The view polls this while it is open,
  // so nothing is pushed for executions nobody is looking at.
  RPC.handle(
    'Scripts:GetExecutionOutput',
    async (_Event: unknown, RequestID: unknown, AfterSeq: unknown) => {
      let ValidID: string;
      try {
        ValidID = IPCValidation.UUID(RequestID, 'RequestID');
      } catch (error) {
        return validationErrorTuple(error);
      }
      const After = Number(AfterSeq);
      const Output = ScriptExecutionManager.GetOutput(
        ValidID,
        Number.isFinite(After) && After > 0 ? Math.floor(After) : 0
      );
      if (!Output) return ['This execution is no longer available.', null];
      return [null, Output];
    }
  );

  // Wipe the finished rows from the execution panel. Fired by the renderer when
  // the panel auto-dismisses, so the next batch renders into an empty list
  // instead of stacking on top of the previous run's results. Pending entries
  // survive; a batch queued during the dismiss window must not be dropped.
  RPC.handle('Scripts:ClearSettledExecutions', async () => {
    await ScriptExecutionManager.ClearSettled();
    return [null, true];
  });
}

// The copies of the scripts held on clients: delete them, or deploy the
// current catalog to them.
function registerClientScriptSync(): void {
  RPC.handle('DeleteScripts', async (_Event: unknown, List: unknown) => {
    let ValidList;
    try {
      ValidList = IPCValidation.UUIDList(List || [], 'Targets');
    } catch (error) {
      return validationErrorTuple(error);
    }
    await ServerManager.ExecuteBulkRequest('DeleteScripts', ValidList, 'Delete Scripts');
    return;
  });

  RPC.handle('UpdateScripts', async (_Event: unknown, List: unknown) => {
    try {
      List = IPCValidation.UUIDList(List || [], 'Targets');
    } catch (error) {
      return validationErrorTuple(error);
    }
    await TriggerScriptDeployment(List, 'manual-request');
    return [null, true];
  });
}

// Every client that has the script as its Run on Launch script follows it to its new
// ID, online or not: a client asks for the setting each time it starts.
async function RenameLaunchScript(OldID: string, NewID: string): Promise<void> {
  const [Err, Clients] = await ClientManager.GetAll();
  if (Err) Logger.error(`Failed to move Run on Launch from ${OldID} to ${NewID}`, Err);
  for (const Client of Clients || []) {
    if (Client.RunOnLaunchScriptID === OldID) await Client.SetRunOnLaunchScriptID(NewID);
  }
}

// The Script Manager's catalog: listing, editing, whitelisting, ordering,
// deleting and creating scripts.
function registerScriptCatalog(): void {
  // Script Manager: return the catalog (including invalid scripts) for editing.
  RPC.handle('Scripts:GetManagerList', async () => {
    const Scripts = (await ScriptManager.GetScripts()) || [];
    return Scripts.map((s): ScriptManagerEntry & { problem: string | null } => ({
      id: s.ID,
      name: s.Name,
      description: s.Description || '',
      colour: typeof s.Colour === 'number' ? s.Colour : 6,
      icon: typeof s.Icon === 'string' && s.Icon ? s.Icon : 'terminal',
      weight: s.Weight || 0,
      confirm: !!s.Confirmation,
      timeoutMs:
        'Timeout' in s && typeof s.Timeout === 'number'
          ? s.Timeout
          : SCRIPT_EXECUTION_DEFAULT_TIMEOUT_MS,
      enabled: !!s.isEnabled,
      elevated: s.Elevated === true,
      valid: !!s.isValid,
      parseError: 'ParseError' in s ? s.ParseError || null : null,
      platforms: s.Platforms || {},
      compatiblePlatforms: s.CompatiblePlatforms || [],
      issues: s.ValidationErrors || [],
      // What the clients do not get of it, and why.
      problem: DescribeScriptProblem(s),
    }));
  });

  // Script Manager: read the editable fields + folder file list for one script.
  RPC.handle('Scripts:GetConfig', async (_Event: unknown, ID: unknown) => {
    let ValidID;
    try {
      ValidID = IPCValidation.ScriptFolderID(ID);
    } catch (error) {
      return validationErrorTuple(error);
    }
    const [Err, Data] = await ScriptManager.GetEditable(ValidID);
    if (Err) return [Err, null];
    return [null, Data];
  });

  // Script Manager: validate, normalize and persist structured field edits
  // (optionally renaming the script folder/ID).
  RPC.handle('Scripts:SaveConfig', async (_Event: unknown, ID: unknown, Fields: unknown) => {
    let ValidID, ValidFields;
    try {
      ValidID = IPCValidation.ScriptFolderID(ID);
      ValidFields = IPCValidation.ScriptFieldsPayload(Fields);
    } catch (error) {
      return validationErrorTuple(error);
    }
    const [Err, Data] = await ScriptManager.SaveFields(ValidID, ValidFields);
    if (Err) return [Err, null];
    // A rename changes the folder ID; carry the whitelist across so a restricted
    // script does not silently revert to "all clients" under its new ID, and the
    // clients that run it on launch, which would otherwise find no such script.
    if (Data && Data.id && Data.id !== ValidID) {
      await ScriptWhitelistManager.RenameScript(ValidID, Data.id);
      await RenameLaunchScript(ValidID, Data.id);
    }
    return [null, Data];
  });

  // Script Manager: read the per-show whitelist scope for one script. Returns
  // null when unrestricted (all clients), the default for every script.
  RPC.handle('Scripts:GetWhitelist', async (_Event: unknown, ID: unknown) => {
    let ValidID;
    try {
      ValidID = IPCValidation.ScriptFolderID(ID);
    } catch (error) {
      return validationErrorTuple(error);
    }
    const Scope = await ScriptWhitelistManager.GetScope(ValidID);
    return [null, Scope];
  });

  // Script Manager: persist the per-show whitelist scope for one script.
  RPC.handle('Scripts:SetWhitelist', async (_Event: unknown, ID: unknown, Scope: unknown) => {
    let ValidID, ValidScope;
    try {
      ValidID = IPCValidation.ScriptFolderID(ID);
      ValidScope = IPCValidation.ScriptWhitelistScope(Scope);
    } catch (error) {
      return validationErrorTuple(error);
    }
    await ScriptWhitelistManager.SetScope(ValidID, ValidScope);
    // Re-push the catalog (from cache: no disk reload, fingerprint unchanged so
    // no redundant deployment) so every UI immediately reflects the restriction.
    BroadcastManager.emit('ScriptsUpdated');
    return [null, true];
  });

  // Script Manager: persist a new display order (drag-and-drop reordering).
  RPC.handle('Scripts:SetOrder', async (_Event: unknown, OrderedIDs: unknown) => {
    try {
      OrderedIDs = IPCValidation.ScriptOrderList(OrderedIDs);
    } catch (error) {
      return validationErrorTuple(error);
    }
    const [Err] = await ScriptManager.SetOrder(OrderedIDs);
    if (Err) return [Err, null];
    return [null, true];
  });

  // Script Manager: delete a script folder from disk.
  RPC.handle('Scripts:Delete', async (_Event: unknown, ID: unknown) => {
    let ValidID;
    try {
      ValidID = IPCValidation.ScriptFolderID(ID);
    } catch (error) {
      return validationErrorTuple(error);
    }
    const [Err] = await ScriptManager.Delete(ValidID);
    if (Err) return [Err, null];
    // Drop any whitelist row for the now-deleted script (no-op if unrestricted).
    await ScriptWhitelistManager.DeleteForScript(ValidID);
    return [null, true];
  });

  // Script Manager: create a new blank script (placeholder config + empty
  // per-platform script files, not yet runnable). Returns the new script ID.
  RPC.handle('Scripts:Create', async () => {
    const [Err, Data] = await ScriptManager.CreateBlank();
    if (Err) return [Err, null];
    if (!Data) return ['Failed to create script', null];
    return [null, { id: Data.id }];
  });
}

function registerSampleScripts(): void {
  // Script Manager: list the available sample scripts (templates) fetched from
  // the public ShowTrak SampleScripts repository.
  RPC.handle('Scripts:GetSampleList', async () => {
    try {
      const List = await SampleScriptsManager.GetSampleList();
      return [null, List];
    } catch (err) {
      Logger.error('Failed to list sample scripts:', err);
      return ['Failed to load sample scripts', null];
    }
  });

  // Script Manager: force a refresh of the sample scripts catalog.
  RPC.handle('Scripts:RefreshSamples', async () => {
    const Result = await SampleScriptsManager.Refresh();
    if (!Result.ok) return [Result.error || 'Failed to refresh sample scripts', null];
    const List = await SampleScriptsManager.GetSampleList();
    return [null, List];
  });

  // Script Manager: create a new script from a sample template. Requires a
  // DesiredID that does not collide with an existing script.
  RPC.handle(
    'Scripts:CreateFromTemplate',
    async (_Event: unknown, SampleID: unknown, DesiredID: unknown) => {
      let ValidSampleID;
      try {
        ValidSampleID = IPCValidation.ScriptSampleID(SampleID);
      } catch (error) {
        return validationErrorTuple(error);
      }
      const Sample = await SampleScriptsManager.GetSample(ValidSampleID);
      if (!Sample) return ['Template not found', null];
      const Result = await ScriptManager.CreateFromTemplate(Sample, DesiredID);
      if (!Result.ok) {
        const Message =
          Result.errors && Result.errors[0] ? Result.errors[0] : 'Failed to create script';
        return [Message, Result];
      }
      return [null, Result];
    }
  );
}

// The scripts directory on this machine: opening it, a script's folder or one
// of its files, and running a script's mapped executable here.
function registerLocalScriptFiles(): void {
  RPC.handle('OpenScriptsFolder', async (_event: unknown) => {
    const ScriptsPath = AppDataManager.GetScriptsDirectory();
    Logger.log('Opening scripts folder:', ScriptsPath);
    // Cross-platform and properly quoted
    await shell.openPath(ScriptsPath);
    return;
  });

  RPC.handle('Scripts:OpenFolder', async (_event: unknown, ID: unknown) => {
    let FolderID: string;
    try {
      // ScriptFolderID rejects path separators and "..", so the join below can
      // never escape the scripts directory.
      FolderID = IPCValidation.ScriptFolderID(ID);
    } catch {
      return;
    }
    const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
    const ScriptFolderPath = path.join(ScriptsDirectory, FolderID);
    Logger.log('Opening script folder:', ScriptFolderPath);
    await shell.openPath(ScriptFolderPath);
  });

  RPC.handle(
    'Scripts:OpenFile',
    async (_event: unknown, ID: unknown, RelativeFilePath: unknown) => {
      const [PathErr, TargetFilePath] = resolveContainedScriptFile(
        AppDataManager.GetScriptsDirectory(),
        ID,
        RelativeFilePath
      );
      if (PathErr || !TargetFilePath) return [PathErr || 'Invalid file path', null];

      if (!fs.existsSync(TargetFilePath)) return ['File not found', null];
      const stat = fs.statSync(TargetFilePath);
      if (!stat.isFile()) return ['Path is not a file', null];

      Logger.log('Opening script file:', TargetFilePath);
      const OpenErr = await openFileWithWorkspaceEditor(TargetFilePath);
      if (OpenErr) return [OpenErr, null];
      return [null, true];
    }
  );

  RPC.handle(
    'Scripts:RunLocalFile',
    async (_event: unknown, ID: unknown, RelativeFilePath: unknown) => {
      const [PathErr, TargetFilePath] = resolveContainedScriptFile(
        AppDataManager.GetScriptsDirectory(),
        ID,
        RelativeFilePath
      );
      if (PathErr || !TargetFilePath) return [PathErr || 'Invalid file path', null];

      // resolveContainedScriptFile above already proved ID resolves to a contained
      // script folder, so it is a usable folder/script id string here.
      const Script = await ScriptManager.Get(String(ID));
      if (!Script || !Script.Platforms) return ['Script not found', null];

      const PlatformKey = getLocalPlatformKey();
      const MappedFile = normalizeRelativePathForCompare(Script.Platforms[PlatformKey]);
      const PlatformArgumentString =
        Script && Script.Arguments && typeof Script.Arguments[PlatformKey] === 'string'
          ? Script.Arguments[PlatformKey]
          : '';
      const PlatformArgs = ParseArgumentString(PlatformArgumentString);
      const RequestedFile = normalizeRelativePathForCompare(RelativeFilePath);
      if (!MappedFile) {
        return [`No ${PlatformKey} executable is configured for this script`, null];
      }
      if (RequestedFile !== MappedFile) {
        return [`Only the mapped ${PlatformKey} executable can be run locally`, null];
      }

      if (!fs.existsSync(TargetFilePath)) return ['File not found', null];
      const stat = fs.statSync(TargetFilePath);
      if (!stat.isFile()) return ['Path is not a file', null];

      Logger.log(`Running local script (${PlatformKey}):`, TargetFilePath);
      const RunErr = await runLocalScriptFile(TargetFilePath, PlatformArgs);
      await AuditStep(() =>
        RecordAction({
          EntityType: 'script',
          EntityID: String(ID),
          EntityName: Script.Name || String(ID),
          Summary: Line('Ran ', Value(Script.Name || String(ID)), ' on this machine'),
          Severity: RunErr ? 'error' : 'info',
          Details: [String(RelativeFilePath), ...(RunErr ? [String(RunErr)] : [])],
        })
      );
      if (RunErr) return [RunErr, null];
      return [null, true];
    }
  );
}

function register(): void {
  registerScriptDispatch();
  registerExecutionPanel();
  registerClientScriptSync();
  registerScriptCatalog();
  registerSampleScripts();
  registerLocalScriptFiles();
}

export { register };
