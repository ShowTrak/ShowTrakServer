import type { ScriptExecutionView } from '@showtrak/protocol';
import type { ScriptExecution } from './index';

// The renderer-safe projection of an execution (the protocol's
// ScriptExecutionView). A live ScriptExecution carries a Client CLASS INSTANCE
// and a Node timer handle (TimeoutHandle); neither survives Electron's
// structured-clone IPC (or the Web UI socket), so anything pushed to a renderer
// MUST go through this plain-object projection instead of the raw entry.
// Reads defensively: the value arrives here through the untyped broadcast bus.
export function ToPublicScriptExecution(Exec: ScriptExecution): ScriptExecutionView {
  const C = Exec.Client;
  return {
    Internal: !!Exec.Internal,
    RequestID: String(Exec.RequestID),
    Status: Exec.Status,
    Progress: Exec.Progress,
    StatusText: Exec.StatusText,
    Timer: {
      Start: Exec.Timer ? Exec.Timer.Start : 0,
      End: Exec.Timer ? Exec.Timer.End : null,
      Duration: Exec.Timer ? Exec.Timer.Duration : null,
    },
    Client: {
      UUID: C ? C.UUID : null,
      Nickname: C ? (C.Nickname ?? null) : null,
      Hostname: C ? (C.Hostname ?? null) : null,
    },
    Script: {
      ID: Exec.Script ? String(Exec.Script.ID ?? '') : '',
      Name: Exec.Script ? String(Exec.Script.Name ?? '') : '',
    },
    Error: Exec.Error ?? null,
  };
}
