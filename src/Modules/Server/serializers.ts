// Safe, serializable projections of internal manager objects for the Web UI.
import type {
  AudioDevicesView,
  ClientDuplicateIdentityView,
  ClientElevationView,
  ClientEncryptionBlock,
  ClientView,
  NetworkStatusView,
  ServiceStatusView,
  StorageStatusView,
  USBCapabilities,
  GroupView,
  Vitals,
  RunningApplicationsView,
  ClientResourceAlarm,
  ClientSystemChecks,
  PowerStatusSnapshot,
  TemperaturesSnapshot,
} from '@showtrak/protocol';
import type { ClientKeyChangeView, ClientNewKeyView } from '../../common/key-change';
import type { ExpectedOfflineView } from '../../common/power-action';
import { EmptyAudioView } from '../ClientManager/audio';
import { EmptyNetworkStatusView } from '../ClientManager/network';
import { EmptyStorageView } from '../ClientManager/storage';

// Structural view of the internal Client entity: only the fields the public
// projection reads. The array-shaped telemetry is accepted as `unknown` because
// the projection re-validates each field with `Array.isArray` before copying it
// (which narrows it to a safe array), so the caller's exact element types are
// intentionally not depended upon here.
interface PublicClientSource {
  UUID: string;
  Nickname?: string | null;
  Hostname?: string | null;
  OperatingSystem?: string | null;
  GroupID?: number | null;
  Weight?: number;
  Version?: string | null;
  Slug?: string | null;
  IP?: string | null;
  MacAddress?: string | null;
  // Every MAC the client is known by: the full Wake-on-LAN target set, of which
  // MacAddress above is the currently-active one. Loose here like the other
  // array telemetry; re-narrowed on output.
  MacAddresses?: unknown;
  Online?: boolean;
  LastSeen?: number;
  Encrypted?: boolean | null;
  EncryptionBlock?: ClientEncryptionBlock | null;
  DuplicateIdentity?: ClientDuplicateIdentityView | null;
  EncryptionKeyChange?: ClientKeyChangeView | null;
  NewEncryptionKey?: ClientNewKeyView | null;
  ExpectedOffline?: ExpectedOfflineView | null;
  Elevation?: ClientElevationView | null;
  // Accepted loosely (like the array telemetry below): the internal Client holds
  // either a full heartbeat Vitals or, before the first heartbeat, empty
  // placeholder objects. The projection re-narrows to the wire shape on output.
  Vitals?: unknown;
  BootTime?: number | null;
  PowerStatus?: unknown;
  Temperatures?: unknown;
  SystemChecks?: unknown;
  ResourceAlarms?: unknown;
  Integrated?: unknown;
  Identifying?: unknown;
  Unassigned?: unknown;
  Degraded?: unknown;
  Initialising?: unknown;
  // Loose like Vitals: the projection passes the entity's view through as it is.
  RunningApplications?: unknown;
  USBDeviceList?: unknown;
  CriticalUSBDevices?: unknown;
  CriticalUSBSerials?: unknown;
  MissingCriticalUSBDevices?: unknown;
  CriticalUSBNames?: unknown;
  MissingCriticalUSBNames?: unknown;
  USBCapabilities?: unknown;
  DegradedWarnings?: unknown;
  Outdated?: unknown;
  NetworkInterfaces?: unknown;
  IntegratedActions?: unknown;
  CriticalApplications?: unknown;
  MissingCriticalApplications?: unknown;
  DisplayList?: unknown;
  CriticalDisplays?: unknown;
  CriticalDisplayIDs?: unknown;
  MissingCriticalDisplays?: unknown;
  MismatchedCriticalDisplays?: unknown;
  AudioDevices?: unknown;
  CriticalAudioDevices?: unknown;
  NetworkStatus?: unknown;
  CriticalNetworkInterfaces?: unknown;
  StorageStatus?: unknown;
  CriticalStorageVolumes?: unknown;
  ServiceStatus?: unknown;
  CriticalServices?: unknown;
}

function IsIntegratedClient(c: PublicClientSource): boolean {
  if (!c) return false;
  if (c.Integrated === true) return true;
  return (
    String(c.OperatingSystem || '')
      .trim()
      .toLowerCase() === 'integrated'
  );
}

function FormatClientVersionLabel(c: PublicClientSource): string {
  const RawVersion = String((c && c.Version) || '')
    .trim()
    .replace(/^v\s*/i, '');
  const Version = RawVersion.length > 0 ? RawVersion : 'Unknown';
  return `${IsIntegratedClient(c) ? 'SDK v' : 'v'}${Version}`;
}

// Shared stand-ins for telemetry a source does not have. The projection is
// rebuilt for every push, and handing back the same empty value each time keeps
// it reference-stable, which is how the push pipeline (./client-push) tells an
// unchanged field from a changed one. Frozen, so no consumer can alter the
// value every other projection shares; the wire output is identical.
const NONE = Object.freeze([]) as unknown as never[];
const NO_APPLICATIONS = Object.freeze({ Items: NONE }) as unknown as RunningApplicationsView;
const EMPTY_AUDIO_VIEW = Object.freeze(EmptyAudioView()) as AudioDevicesView;
const EMPTY_NETWORK_VIEW = Object.freeze(EmptyNetworkStatusView()) as NetworkStatusView;
const EMPTY_STORAGE_VIEW = Object.freeze(EmptyStorageView()) as StorageStatusView;

// A client as the Web UI and the SDK are sent it: the protocol's ClientView, and
// what this server says beside it about its encryption key (see common/key-change; the Web UI's Info tab shows it, and
// nothing else has to read it).
type PublicClient = ClientView & {
  EncryptionKeyChange: ClientKeyChangeView | null;
  NewEncryptionKey: ClientNewKeyView | null;
  ExpectedOffline: ExpectedOfflineView | null;
};

const ToPublicClient = (c: PublicClientSource): PublicClient => ({
  Type: 'client',
  UUID: c.UUID,
  Nickname: c.Nickname,
  Hostname: c.Hostname,
  OperatingSystem: c.OperatingSystem || '',
  GroupID: c.GroupID,
  Weight: c.Weight,
  Version: c.Version,
  VersionLabel: FormatClientVersionLabel(c),
  Slug: c.Slug ?? null,
  IP: c.IP,
  MacAddress: c.MacAddress,
  MacAddresses: Array.isArray(c.MacAddresses) ? c.MacAddresses : NONE,
  Online: c.Online,
  LastSeen: c.LastSeen,
  // Describes the live connection, so it says nothing while there is none.
  Encrypted: c.Online && typeof c.Encrypted === 'boolean' ? c.Encrypted : null,
  EncryptionBlock: c.EncryptionBlock ?? null,
  DuplicateIdentity: c.DuplicateIdentity ?? null,
  EncryptionKeyChange: c.EncryptionKeyChange ?? null,
  NewEncryptionKey: c.NewEncryptionKey ?? null,
  ExpectedOffline: c.ExpectedOffline ?? null,
  // What the Web UI goes by before it offers what takes administrator rights.
  Elevation: c.Elevation ?? null,
  Vitals: (c.Vitals ?? null) as Vitals | null,
  BootTime: typeof c.BootTime === 'number' ? c.BootTime : null,
  PowerStatus: (c.PowerStatus ?? null) as PowerStatusSnapshot | null,
  Temperatures: (c.Temperatures ?? null) as TemperaturesSnapshot | null,
  ...(c.SystemChecks && typeof c.SystemChecks === 'object'
    ? { SystemChecks: c.SystemChecks as ClientSystemChecks }
    : {}),
  ResourceAlarms: Array.isArray(c.ResourceAlarms)
    ? (c.ResourceAlarms as ClientResourceAlarm[])
    : NONE,
  USBDeviceList: Array.isArray(c.USBDeviceList) ? c.USBDeviceList : NONE,
  CriticalUSBDevices: Array.isArray(c.CriticalUSBDevices) ? c.CriticalUSBDevices : NONE,
  CriticalUSBSerials: Array.isArray(c.CriticalUSBSerials) ? c.CriticalUSBSerials : NONE,
  MissingCriticalUSBDevices: Array.isArray(c.MissingCriticalUSBDevices)
    ? c.MissingCriticalUSBDevices
    : NONE,
  CriticalUSBNames: Array.isArray(c.CriticalUSBNames) ? c.CriticalUSBNames : NONE,
  MissingCriticalUSBNames: Array.isArray(c.MissingCriticalUSBNames)
    ? c.MissingCriticalUSBNames
    : NONE,
  USBCapabilities: (c.USBCapabilities ?? null) as USBCapabilities | null,
  Degraded: !!c.Degraded,
  DegradedWarnings: Array.isArray(c.DegradedWarnings) ? c.DegradedWarnings : NONE,
  Outdated: !!c.Outdated,
  Initialising: !!c.Initialising,
  NetworkInterfaces: Array.isArray(c.NetworkInterfaces) ? c.NetworkInterfaces : NONE,
  Integrated: !!c.Integrated,
  IntegratedActions: Array.isArray(c.IntegratedActions) ? c.IntegratedActions : NONE,
  Identifying: !!c.Identifying,
  Unassigned: !!c.Unassigned,
  RunningApplications:
    (c.RunningApplications as RunningApplicationsView | undefined) ?? NO_APPLICATIONS,
  CriticalApplications: Array.isArray(c.CriticalApplications) ? c.CriticalApplications : NONE,
  MissingCriticalApplications: Array.isArray(c.MissingCriticalApplications)
    ? c.MissingCriticalApplications
    : NONE,
  DisplayList: Array.isArray(c.DisplayList) ? c.DisplayList : NONE,
  CriticalDisplays: Array.isArray(c.CriticalDisplays) ? c.CriticalDisplays : NONE,
  CriticalDisplayIDs: Array.isArray(c.CriticalDisplayIDs) ? c.CriticalDisplayIDs : NONE,
  MissingCriticalDisplays: Array.isArray(c.MissingCriticalDisplays)
    ? c.MissingCriticalDisplays
    : NONE,
  MismatchedCriticalDisplays: Array.isArray(c.MismatchedCriticalDisplays)
    ? c.MismatchedCriticalDisplays
    : NONE,
  // Only the view: the client entity also holds the raw last report
  // (ObservedAudio), which is an internal baseline, not something to publish.
  AudioDevices:
    c.AudioDevices && typeof c.AudioDevices === 'object'
      ? (c.AudioDevices as AudioDevicesView)
      : EMPTY_AUDIO_VIEW,
  CriticalAudioDevices: Array.isArray(c.CriticalAudioDevices) ? c.CriticalAudioDevices : NONE,
  NetworkStatus:
    c.NetworkStatus && typeof c.NetworkStatus === 'object'
      ? (c.NetworkStatus as NetworkStatusView)
      : EMPTY_NETWORK_VIEW,
  CriticalNetworkInterfaces: Array.isArray(c.CriticalNetworkInterfaces)
    ? c.CriticalNetworkInterfaces
    : NONE,
  // Only the view, like audio: ObservedStorage is the internal last report.
  StorageStatus:
    c.StorageStatus && typeof c.StorageStatus === 'object'
      ? (c.StorageStatus as StorageStatusView)
      : EMPTY_STORAGE_VIEW,
  CriticalStorageVolumes: Array.isArray(c.CriticalStorageVolumes) ? c.CriticalStorageVolumes : NONE,
  ServiceStatus: (c.ServiceStatus ?? null) as ServiceStatusView | null,
  CriticalServices: Array.isArray(c.CriticalServices) ? c.CriticalServices : NONE,
});

// The group as the desktop renderer receives it (the group entity's own
// GroupView), with the optional fields settled for the Web UI and the SDK.
const ToPublicGroup = (g: GroupView): GroupView => ({
  GroupID: g.GroupID,
  Title: g.Title,
  Weight: g.Weight,
  isFullWidth: g.isFullWidth !== false,
  ColumnSpan: g.ColumnSpan ?? 1,
  Colour: g.Colour ?? null,
  KeyBind: g.KeyBind ?? null,
  Slug: g.Slug ?? null,
});

// Structural view of a MonitoringTarget snapshot read by ToPublicMonitor.
interface PublicMonitorSource {
  TargetID: number;
  Nickname?: string | null;
  Slug?: string | null;
  GroupID?: number | null;
  Online?: boolean;
  Degraded?: boolean;
}

// Structural view of a FreeKioskTerminal snapshot read by ToPublicFreeKiosk.
interface PublicFreeKioskSource {
  UUID: string;
  Nickname?: string | null;
  Hostname?: string | null;
  Slug?: string | null;
  GroupID?: number | null;
  IP?: string | null;
  Online?: boolean;
  Degraded?: boolean;
  DegradedWarnings?: unknown;
}

// Structural view of a DummyClient snapshot read by ToPublicDummy.
interface PublicDummySource {
  UUID: string;
  DummyID?: string | null;
  Nickname?: string | null;
  Hostname?: string | null;
  GroupID?: number | null;
  Online?: boolean;
  Degraded?: boolean;
  DegradedWarnings?: unknown;
}

// Monitors and dummies are surfaced to the SDK as CLIENT-shaped views so external
// integrations (Companion, etc.) treat them uniformly with real clients: they
// appear in the client list, carry status + label, and are addressable by slug.
// They reuse ToPublicClient to fill the full ClientView shape (empty telemetry),
// then override two things:
//   - Type: the wire discriminator ('monitor' / 'dummy' instead of 'client').
//   - UUID: a synthetic scoped id (`monitor:<TargetID>` / `dummy:<UUID>`) matching
//     the shared slug-namespace owner convention, so tag-scope membership (which
//     stores these scoped ids) resolves for them too.
// The Type override is not expressible against ClientView's 'client' literal, so
// each projection casts once at its boundary.
const ToPublicMonitor = (m: PublicMonitorSource): ClientView =>
  ({
    ...ToPublicClient({
      UUID: `monitor:${m.TargetID}`,
      Nickname: m.Nickname,
      Hostname: m.Nickname,
      Slug: m.Slug ?? null,
      GroupID: m.GroupID,
      Online: m.Online,
      Degraded: m.Degraded,
      Version: 'Monitor',
    }),
    Type: 'monitor',
  }) as unknown as ClientView;

const ToPublicDummy = (d: PublicDummySource): ClientView =>
  ({
    ...ToPublicClient({
      UUID: `dummy:${d.UUID}`,
      Nickname: d.Nickname,
      Hostname: d.Hostname ?? d.Nickname,
      Slug: d.DummyID ?? null,
      GroupID: d.GroupID,
      Online: d.Online,
      Degraded: d.Degraded,
      DegradedWarnings: Array.isArray(d.DegradedWarnings) ? d.DegradedWarnings : [],
      Version: 'Dummy',
    }),
    Type: 'dummy',
  }) as unknown as ClientView;

// FreeKiosk terminals follow the same projection. Deliberately read-only: the
// SDK and HTTP API can see a terminal's status but cannot command it; control
// stays on the desktop and Web UI surfaces.
const ToPublicFreeKiosk = (k: PublicFreeKioskSource): ClientView =>
  ({
    ...ToPublicClient({
      UUID: `kiosk:${k.UUID}`,
      Nickname: k.Nickname,
      Hostname: k.Hostname ?? k.Nickname,
      Slug: k.Slug ?? null,
      GroupID: k.GroupID,
      IP: k.IP ?? null,
      Online: k.Online,
      Degraded: k.Degraded,
      DegradedWarnings: Array.isArray(k.DegradedWarnings) ? k.DegradedWarnings : [],
      Version: 'FreeKiosk',
    }),
    Type: 'freekiosk',
  }) as unknown as ClientView;

export {
  FormatClientVersionLabel,
  ToPublicClient,
  ToPublicGroup,
  ToPublicMonitor,
  ToPublicDummy,
  ToPublicFreeKiosk,
};
