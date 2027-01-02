// TypeScript row shapes for every table declared in ./schema.ts.
// Keep these in lockstep with the DDL (and its versioned migrations): a column
// added there must be added here. Columns without NOT NULL are nullable.

export interface GroupRow {
  GroupID: number;
  Title: string | null;
  Weight: number | null;
  FullWidth: number; // 0 | 1
  ColumnSpan: number; // columns spanned when FullWidth is 0
  Colour: number | null; // SCRIPT_COLOURS index for the box tint; null = untinted
  KeyBind: string | null;
  Slug: string | null; // back-filled non-null on first boot; nullable pre-migration
}

export interface ClientRow {
  UUID: string;
  Nickname: string | null;
  Hostname: string | null;
  OperatingSystem: string | null;
  MacAddress: string | null;
  GroupID: number | null;
  Weight: number;
  Version: string | null;
  IP: string | null;
  RunOnLaunchScriptID: string | null;
  RunOnLaunchDelaySeconds: number | null;
  OfflineGraceSeconds: number | null; // null = inherit CLIENT_OFFLINE_GRACE_SECONDS
  // Reserved slot standing in for hardware that has not arrived yet. Cleared
  // when the slot is filled via ReplaceClientUUID.
  Unassigned: number; // 0 | 1
  RemoteDesktopSeen: number; // 0 | 1
  MultiviewScreen: number | null; // null = the primary one
  RemoteDesktopScreen: number | null; // null = the primary one
  Slug: string | null; // back-filled non-null on first boot; nullable pre-migration
  Timestamp: number;
}

// One MAC address a client is known by. `MacAddress` is stored normalized
// (upper-case, colon-separated) so the composite PK de-duplicates regardless of
// how the address was formatted on the way in.
export interface ClientMacAddressRow {
  UUID: string;
  MacAddress: string;
  Source: 'Reported' | 'Manual';
  // Interface the address was observed on, when known. Reporting-only metadata:
  // manual entries and pre-migration back-fills leave it null.
  InterfaceName: string | null;
  FirstSeen: number;
  LastSeen: number;
}

export interface SettingRow {
  Key: string;
  Value: unknown; // BLOB
}

export interface ShowFileInfoRow {
  Key: string; // 'CreatedWithVersion' | 'SavedWithVersion'
  Value: string | null;
}

export interface MonitoringTargetRow {
  TargetID: number;
  Nickname: string | null;
  Address: string | null;
  Method: string;
  Interval: number;
  Settings: string | null; // JSON
  GroupID: number | null;
  Weight: number;
  LastSuccessAt: number | null;
  DegradedThresholdMs: number;
  Slug: string | null; // back-filled non-null on first boot; nullable pre-migration
  FailureThreshold: number | null; // NULL = inherit the global setting
  Timestamp: number;
}

export interface MonitoringCheckRow {
  CheckID: number;
  TargetID: number;
  Name: string | null;
  Address: string | null;
  Method: string;
  Settings: string | null; // JSON
  DegradedThresholdMs: number;
  FailureThreshold: number | null; // NULL = inherit the target's threshold
  Weight: number;
  LastSuccessAt: number | null;
  Timestamp: number;
}

export interface MonitoringActionFavouriteRow {
  FavouriteID: number;
  Method: string;
  ActionID: string;
  Params: string | null; // JSON object of the action's parameters
  Weight: number;
  Timestamp: number;
}

export interface DummyClientRow {
  UUID: string;
  DummyID: string;
  Nickname: string | null;
  Interval: number;
  IP: string | null;
  GroupID: number | null;
  Weight: number;
  Timestamp: number;
}

export interface FreeKioskTerminalRow {
  UUID: string;
  Nickname: string | null;
  Address: string;
  Port: number;
  ApiKey: string | null;
  Interval: number;
  TimeoutMs: number;
  /** JSON: per-metric alarm configuration, keyed A_<MetricKey>_On/_Op/_V/_V2. */
  Settings: string | null;
  GroupID: number | null;
  Weight: number;
  LastSuccessAt: number | null;
  Slug: string | null;
  Timestamp: number;
}

export interface AlertRuleRow {
  RuleID: number;
  Title: string;
  Scope: string; // JSON
  TriggerType: string; // JSON array of trigger type IDs (legacy rows store a bare string)
  TriggerConfig: string | null; // JSON
  Actions: string; // JSON
  Enabled: number; // 0 | 1
  Timestamp: number;
  UpdatedAt: number;
}

export interface AlertHistoryRow {
  HistoryID: number;
  RuleID: number;
  TriggerType: string;
  TriggerSource: string;
  Context: string | null; // JSON
  Result: string | null; // JSON
  Timestamp: number;
}

// The conditions both critical USB tables carry (see CriticalUSBConditions).
export interface CriticalUSBConditionColumns {
  RequirePresent: number; // sqlite 0/1
  Location: string | null;
  FirmwareVersion: string | null;
  RequireNoError: number; // sqlite 0/1
}

export interface CriticalUSBDeviceRow extends CriticalUSBConditionColumns {
  UUID: string;
  SerialNumber: string;
  ManufacturerName: string | null;
  ProductName: string | null;
  Timestamp: number;
}

export interface CriticalUSBDeviceNameRow extends CriticalUSBConditionColumns {
  UUID: string;
  NameKey: string;
  ManufacturerName: string | null;
  ProductName: string | null;
  Quantity: number;
  Timestamp: number;
}

export interface CriticalApplicationRow {
  UUID: string;
  ApplicationKey: string;
  ApplicationName: string;
  Timestamp: number;
  RequireForeground?: number; // 0 | 1; absent on rows read before migration 55
  RequireResponding?: number; // 0 | 1; absent on rows read before migration 57 (= 1)
}

export interface CriticalDisplayRow {
  UUID: string;
  DisplayID: string;
  Label: string | null;
  RequirePresent: number; // sqlite 0/1
  Width: number | null;
  Height: number | null;
  RefreshRate: number | null;
  ScaleFactor: number | null;
  Rotation: number | null;
  RequirePrimary: number; // sqlite 0/1
  PositionX: number | null;
  PositionY: number | null;
  Timestamp: number;
}

export interface CriticalAudioDeviceRow {
  UUID: string;
  EndpointID: string;
  Direction: string;
  Name: string;
  Channels: number | null;
  SampleRate: number | null;
  RequireDefault: number; // sqlite 0/1
  RequireUnmuted: number; // sqlite 0/1
  MinVolume: number | null;
  MaxVolume: number | null;
  Timestamp: number;
}

export interface CriticalNetworkInterfaceRow {
  UUID: string;
  Name: string;
  MAC: string | null;
  Family: string | null;
  RequirePresent: number; // sqlite 0/1
  Address: string | null;
  RangeStart: string | null;
  RangeEnd: string | null;
  Netmask: string | null;
  Gateway: string | null;
  Timestamp: number;
}

export interface CriticalStorageVolumeRow {
  UUID: string;
  MountPoint: string;
  Name: string | null;
  MinFreePercent: number | null;
  MinFreeGB: number | null;
  RequireWritable: number; // sqlite 0/1
  RequireHealthy: number; // sqlite 0/1
  Timestamp: number;
}

export interface CriticalServiceRow {
  UUID: string;
  ServiceKey: string; // '<scope>:<name in lower case>'
  Name: string;
  Scope: string; // 'system' | 'user'
  DisplayName: string | null;
  Expected: string; // 'running' | 'stopped'
  Timestamp: number;
}

// One monitored system check of one client (see ClientManager/system-checks).
// Only the columns of its own check are meaningful; a NULL condition is not
// guarded.
export interface SystemCheckRow {
  UUID: string;
  CheckKey: string; // 'cpu' | 'ram' | 'uptime' | 'power' | 'thermal'
  MaxPercent: number | null; // cpu, ram
  SustainSeconds: number | null; // cpu, ram
  MaxDays: number | null; // uptime, in days
  RequireMains: number; // power; sqlite 0/1
  MinBatteryPercent: number | null; // power
  ChargingBelowPercent: number | null; // power
  MaxCelsius: number | null; // thermal
  MaxThermalState: string | null; // thermal: 'nominal' | 'fair' | 'serious'
  Timestamp: number;
}

export interface ScriptWhitelistRow {
  ScriptID: string;
  Scope: string; // JSON: { Workspace, Groups[], Clients[], Tags[] }
  UpdatedAt: number;
}

export interface TagRow {
  TagID: number;
  Slug: string | null; // back-filled non-null on first boot; nullable pre-migration
  Colour: number; // index into the shared Scripts colour palette
  Icon: string; // bare Bootstrap Icons name (no "bi-" prefix)
  Display: string; // tile presentation: 'hidden' | 'icon' | 'name' | 'both'
  Scope: string; // JSON: { Workspace, Groups[], Clients[], Tags[] }
  Weight: number;
}

export interface VariableRow {
  VariableID: number;
  Key: string; // bare name, upper snake case; the SHOWTRAK_VAR_ prefix is not stored
  Description: string | null;
  DefaultValue: string;
  ExportToSystem: number; // sqlite boolean: mirror into the Windows user environment
  Weight: number;
  Timestamp: number;
}

export interface ClientVariableRow {
  UUID: string;
  VariableID: number;
  Value: string;
  UpdatedAt: number;
}

/** Row shape of the definition-plus-override join used by the client editor. */
export interface ClientVariableJoinRow extends VariableRow {
  /** NULL when this client inherits the default. */
  Value: string | null;
}

export interface FogHostRow {
  UUID: string; // ShowTrak client UUID
  FogHostID: number;
  FogHostName: string | null; // cached at link time so the editor reads offline
  Timestamp: number;
}

export interface FogTaskRow {
  FogTaskRecordID: number;
  UUID: string | null; // owning ShowTrak client; null if the link was since removed
  FogHostID: number;
  FogHostName: string | null;
  FogTaskID: number | null; // null until the poller matches the task up by host
  TaskTypeID: number;
  TaskTypeName: string | null;
  StateID: number; // see FOG_TASK_STATES in Modules/Config/fog
  Percent: string | null; // FOG returns percent as display text, not a number
  LastError: string | null;
  CreatedAt: number;
  UpdatedAt: number;
}

export interface RemoteDeviceRow {
  DeviceID: string;
  TokenHash: string; // sha256 hex; the plaintext token is never stored
  DeviceName: string | null; // operator-facing, supplied by the device at pairing
  Platform: string | null; // 'ios' | 'android'; advisory, for the settings list
  PairedAt: number;
  LastSeenAt: number | null; // null until the device's first reconnect
}

export interface SchemaMigrationRow {
  Version: number;
  AppliedAt: number;
}
