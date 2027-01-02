// The shapes the Client (./client) carries in RAM for its telemetry domains,
// and the seed its constructor accepts.
import type {
  ClientMacAddressView,
  RunningApplicationItem,
  RunningApplicationsCapabilities,
  RunningApplicationsView,
  RunningApplicationsViewStatus,
  RunningApplicationViewItem,
} from '@showtrak/protocol';

// --- Local domain shapes ---------------------------------------------------
// The persisted "critical" entries we guard, as normalized by the SetCritical*
// methods and mirrored (minus UUID) by the DB rows in ../DB/rows.ts.

// The augmented per-entity view entries the _rebuild* methods emit for the
// renderer: connected entities merged with their critical/missing status. The
// protocol's RunningApplicationViewItem, with every annotation always set
// (Responding stays absent when the client cannot tell).
export type RunningApplicationViewEntry = RunningApplicationViewItem &
  Required<
    Pick<
      RunningApplicationViewItem,
      | 'Key'
      | 'IsRunning'
      | 'IsCritical'
      | 'Missing'
      | 'IsForeground'
      | 'RequireForeground'
      | 'RequireResponding'
    >
  >;

// Vitals as held in RAM: the last heartbeat's payload, or empty objects before
// the first heartbeat arrives. Kept structurally loose (the renderer reads the
// concrete @showtrak/protocol Vitals fields off the serialized projection).
export interface ClientVitals {
  CPU: Record<string, unknown>;
  Ram: Record<string, unknown>;
  Uptime: Record<string, unknown>;
}

// Network interfaces as normalized by SetNetworkInterfaces (a superset of the
// wire shape; the raw address fields are copied through verbatim).
export interface NormalizedNetworkAddress {
  family: unknown;
  address: unknown;
  netmask: unknown;
  cidr: unknown;
  mac: unknown;
  internal: boolean;
  scopeid: unknown;
}
export interface NormalizedNetworkInterface {
  name: string;
  addresses: NormalizedNetworkAddress[];
  gateway?: string | null;
}

// Running-applications status/snapshot as normalized in RAM. Distinct from the
// wire RunningApplicationsSnapshot: Platform is always present (nullable), so
// the status is the view's (RunningApplicationsViewStatus), and the stored
// items are the wire items (RunningApplicationItem), de-duplicated by name.
export interface ObservedRunningApplicationsState {
  SampledAt: number | null;
  TotalCount: number;
  Truncated: boolean;
  Items: RunningApplicationItem[];
  Status: RunningApplicationsViewStatus;
  // Absent (undefined) when the client cannot report the foreground at all.
  Foreground?: string | null;
  Capabilities: RunningApplicationsCapabilities | null;
}
// The view, serialized as ClientView.RunningApplications: the protocol's
// RunningApplicationsView with everything but Foreground always set.
export interface ClientRunningApplicationsView extends RunningApplicationsView {
  SampledAt: number | null;
  TotalCount: number;
  Truncated: boolean;
  Items: RunningApplicationViewEntry[];
  Status: RunningApplicationsViewStatus;
  Capabilities: RunningApplicationsCapabilities | null;
}

// Seed accepted by the constructor: a persisted `ClientRow` (mirrored in
// DB/rows.ts) or the partial literal `ClientManager.Create` builds for a freshly
// adopted client, which omits the ordering/identity columns defaulted below.
export interface ClientConstructorInput {
  UUID: string;
  Timestamp: number;
  Hostname: string | null;
  OperatingSystem: string | null;
  Version: string | null;
  IP: string | null;
  Nickname?: string | null;
  GroupID?: number | null;
  Weight?: number | null;
  MacAddress?: string | null;
  MacAddresses?: ClientMacAddressView[];
  RunOnLaunchScriptID?: string | null;
  RunOnLaunchDelaySeconds?: number | null;
  OfflineGraceSeconds?: number | null;
  Unassigned?: unknown;
  RemoteDesktopSeen?: unknown;
  MultiviewScreen?: number | null;
  RemoteDesktopScreen?: number | null;
  Slug?: string | null;
}
