// Shapes shared by the AlertsManager files: the entities its event handlers
// receive, the rule payloads it is given, and what each fired action reports.

import type { ExpectedOfflineView } from '../../common/power-action';

// Client/dummy-shaped entity as delivered to the alert event handlers. Fields
// are optional because the handlers guard on UUID before reading the rest.
export interface AlertEntityLike {
  UUID?: string | null;
  Nickname?: string | null;
  Hostname?: string | null;
  GroupID?: number | null;
  IP?: string | null;
  Online?: boolean;
  Degraded?: boolean;
  Outdated?: boolean;
  Unassigned?: boolean;
  ExpectedOffline?: ExpectedOfflineView | null;
  [key: string]: unknown;
}

// Monitoring-target snapshot delivered to HandleMonitoringTargetUpdated.
export interface AlertTargetLike {
  TargetID?: number;
  Nickname?: string | null;
  Address?: string | null;
  GroupID?: number | null;
  Online?: boolean;
  Degraded?: boolean;
  LastLatencyMs?: number | null;
  LastError?: string | null;
  LastChecked?: number | null;
  Checks?: unknown;
  [key: string]: unknown;
}

// What the script-failure alert reads from an execution update. The entries are
// ScriptExecutionManager's own (each holds the live Client and the dispatched
// script); the handler still skips any hole in the list.
export interface AlertScriptExecutionLike {
  RequestID?: string | number | null;
  Status?: string;
  Client?: AlertEntityLike | null;
  Script?: { Name?: string | null; ID?: string | null } | null;
  Error?: string | null;
}

// Validated create/update payloads (IPCValidation guarantees Title/TriggerType
// on create; update is a partial patch).
export interface AlertRuleCreatePayload {
  Title: string;
  Scope?: { Workspace?: unknown; Groups?: unknown; Clients?: unknown; Tags?: unknown };
  TriggerTypes: string[];
  TriggerConfig?: Record<string, unknown>;
  Actions?: unknown[];
  Enabled?: unknown;
}
export type AlertRuleUpdatePayload = Partial<AlertRuleCreatePayload>;

// Per-action outcome recorded in alert history / broadcast payloads.
export interface AlertActionResultSummary {
  Type: string;
  Success: boolean;
  Error: string | null;
}

export type ClientEventHandler = (Client: AlertEntityLike, Payload?: unknown) => Promise<void>;
