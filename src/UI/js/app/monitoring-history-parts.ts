// The view modal's timelines pane as markup, built from the entity on show and
// its loaded series: a monitoring target's Status and Actions panes, a client's
// own timeline followed by one per monitored system check and critical item,
// or a dummy client's single timeline. Split out of ./monitoring-history-modal,
// which puts the parts on screen.
import { MonitorHistorySeries, MonitoringMethodsCache } from './state';
import type {
  ClientDisplayView,
  ClientView,
  DummyClientView,
  HistorySample,
  MonitoringTargetView,
  RunningApplicationViewItem,
  USBDeviceView,
} from '@showtrak/protocol';
import { ApplyLiveLevels, LiveLevelsSlotHtml } from './live-levels';
import { AudioTimelineLiveState } from './lib/audio-devices';
import { DisplayKey, DisplayTimelineLiveState } from './lib/displays';
import { USBTimelineLiveState } from './lib/usb-devices';
import { NetworkTimelineLiveState } from './lib/network-interfaces';
import { StorageTimelineLiveState, StorageVolumeTitle } from './lib/storage-volumes';
import { MonitoredServicesOf, ServiceTimelineLiveState, ServiceTitle } from './lib/services';
import { SYSTEM_CHECK_ORDER, SystemCheckCardFor, SystemCheckLiveState } from './lib/system-health';
import { UsageChartHtml } from './client-info-health';
import {
  PositionOpenActionsMenu,
  RenderTargetActionsPane,
  RenderTimelineWithActions,
} from './monitoring-actions';
import {
  BuildOverallStatusBlocks,
  BuildStatusBlocksFromSamples,
  type StatusBlock,
} from './lib/status-blocks';
import { IsMonitorAwaitingFirstCheck } from './lib/monitor-format';
import { GetClientStatusDisplayText } from './client-list';
import { IsExpectedOffline } from '../../../common/power-action';
import type { MonitorHistoryEntity } from './monitoring-history-load';
import {
  BuildLiveStatusText,
  LiveCheckState,
  RenderMonitorHistorySection,
  RenderMonitorStatusCard,
  RenderStatusTimeline,
} from './monitoring-history-timeline';

/** The view modal's timelines pane as markup: one top-level element per part. */
export interface TimelineParts {
  Parts: string[];
  /** Run once the parts are on screen. */
  After?: () => void;
}

// Critical telemetry list elements carry runtime-enriched flags beyond their
// base wire shapes (connection/mismatch state derived on the client entity).
type CriticalUSBItem = USBDeviceView & { Missing?: boolean };

export function BuildMonitoringHistoryParts(
  Entity: Exclude<MonitorHistoryEntity, { type: 'freekiosk' }>
): TimelineParts {
  if (Entity.type === 'target') return BuildTargetHistoryParts(Entity.target);
  if (Entity.type === 'client') return BuildClientHistoryParts(Entity.client);
  return BuildDummyHistoryParts(Entity.dummy);
}

function BuildTargetHistoryParts(Target: MonitoringTargetView): TimelineParts {
  const Parts: string[] = [];
  const Checks = Array.isArray(Target.Checks) ? Target.Checks : [];

  // Align fetched sample series with the live checks by CheckID.
  const SamplesByCheck = new Map<number, HistorySample[]>();
  for (const Series of MonitorHistorySeries) {
    if (Series && Series.checkID != null) {
      SamplesByCheck.set(Number(Series.checkID), Series.samples);
    }
  }

  const PerCheckBlocks: StatusBlock[][] = [];
  const CheckSections: string[] = [];
  for (const Check of Checks) {
    if (!Check || Check.CheckID == null) continue;
    const Samples = SamplesByCheck.get(Number(Check.CheckID)) || [];
    const Blocks = BuildStatusBlocksFromSamples(Samples);
    PerCheckBlocks.push(Blocks);

    const MethodMeta = MonitoringMethodsCache.find((m) => m.ID === Check.Method);
    const MethodName = (MethodMeta && MethodMeta.Name) || String(Check.Method || '').toUpperCase();
    const Label = Check.Name || MethodName || 'Check';
    const LiveState = LiveCheckState(Check);
    // Each check: its current-status card acts as the heading, its timeline
    // directly beneath, with a ⋯ controls menu on the end of it when its
    // method offers any (nothing at all for a read-only check type).
    CheckSections.push(
      RenderMonitorStatusCard({
        state: LiveState,
        name: Label,
        sub: Check.Address || '',
        badge: String(Check.Method || '').toUpperCase(),
        statusText: BuildLiveStatusText(LiveState, Check.LastLatencyMs, Check.LastError),
      }) +
        RenderTimelineWithActions(Check, RenderStatusTimeline(Blocks)) +
        LiveLevelsSlotHtml(Number(Check.CheckID))
    );
  }

  // Overall status timeline factoring in every dependent check, with its own
  // current-status card directly beneath it.
  const OverallBlocks = PerCheckBlocks.length
    ? BuildOverallStatusBlocks(PerCheckBlocks)
    : BuildStatusBlocksFromSamples([]);
  // A target whose first check has not landed yet has no verdict to report,
  // so it reads as pending rather than as an outage (see the tile above).
  const AwaitingFirstCheck = IsMonitorAwaitingFirstCheck(Target);
  const OverallState = AwaitingFirstCheck
    ? 'IDLE'
    : Target.Online
      ? Target.Degraded
        ? 'DEGRADED'
        : 'ONLINE'
      : Checks.length
        ? 'OFFLINE'
        : 'UNAVAILABLE';
  const StatusHtml =
    RenderMonitorHistorySection(
      {
        state: OverallState,
        name: 'Overall Status',
        sub: `${Checks.length} check${Checks.length === 1 ? '' : 's'}`,
        statusText: AwaitingFirstCheck
          ? 'Checking'
          : BuildLiveStatusText(OverallState, Target.LastLatencyMs, Target.LastError),
      },
      OverallBlocks
    ) +
    CheckSections.map((Section) => `<div class="monitor-history-section">${Section}</div>`).join(
      ''
    ) +
    (CheckSections.length
      ? ''
      : '<div class="status-timeline-empty">This target has no checks yet.</div>');
  Parts.push(`<div class="monitor-tab-pane" data-client-info-tab="status">${StatusHtml}</div>`);
  Parts.push(
    `<div class="monitor-tab-pane" data-client-info-tab="actions">${RenderTargetActionsPane(
      Target
    )}</div>`
  );
  return { Parts, After: AfterTargetParts };
}

/** Once a target's parts are on screen: its live level meters and its open ⋯ menu. */
function AfterTargetParts(): void {
  ApplyLiveLevels();
  PositionOpenActionsMenu();
}

// Client: a single online/degraded status series and one status card. The
// client detail fields render separately (RenderClientInfoDetails).
function BuildClientHistoryParts(Viewed: ClientView | null): TimelineParts {
  const Parts: string[] = [];
  const ClientSeries = MonitorHistorySeries.find((S) => S && S.client) || { samples: [] };
  const ClientBlocks = BuildStatusBlocksFromSamples(ClientSeries.samples);
  const Client = Viewed || ({} as Partial<ClientView>);
  const OfflineState = IsExpectedOffline(Client) ? 'IDLE' : 'OFFLINE';
  const ClientState = Client.Online ? (Client.Degraded ? 'DEGRADED' : 'ONLINE') : OfflineState;
  const StatusText = GetClientStatusDisplayText(Client);
  Parts.push(
    RenderMonitorHistorySection(
      {
        state: ClientState,
        name: Client.Nickname || Client.Hostname || 'Client',
        sub: Client.IP || '',
        statusText: StatusText,
      },
      ClientBlocks
    )
  );
  PushSystemCheckSections(Parts, Client);
  PushApplicationSections(Parts, Client);
  PushServiceSections(Parts, Client);
  PushUSBSections(Parts, Client);
  PushDisplaySections(Parts, Client);
  PushAudioSections(Parts, Client);
  PushNetworkSections(Parts, Client);
  PushStorageSections(Parts, Client);
  return { Parts };
}

// Dummy client: a single uptime series and one status card.
function BuildDummyHistoryParts(Viewed: DummyClientView): TimelineParts {
  const Parts: string[] = [];
  const Series = MonitorHistorySeries[0] || { samples: [] };
  const Blocks = BuildStatusBlocksFromSamples(Series.samples);
  const Dummy = Viewed || ({} as Partial<DummyClientView>);
  const DummyState = ['IDLE', 'ONLINE', 'DEGRADED', 'OFFLINE'].includes(Dummy.State || '')
    ? Dummy.State
    : Dummy.Online
      ? Dummy.Degraded
        ? 'DEGRADED'
        : 'ONLINE'
      : 'OFFLINE';
  Parts.push(
    RenderMonitorHistorySection(
      {
        state: DummyState,
        name: Dummy.Nickname || Dummy.DummyID || 'Dummy Client',
        sub: Dummy.IP || '',
        statusText: BuildLiveStatusText(DummyState, null, null),
      },
      Blocks
    )
  );
  return { Parts };
}

/** The series keys a client's critical items are filed under. */
type ItemSeriesKey =
  | 'applicationKey'
  | 'usbSerial'
  | 'displayID'
  | 'audioEndpointID'
  | 'networkInterfaceName'
  | 'storageMountPoint'
  | 'serviceKey';

/** The loaded series of one kind of critical item, by the key it is filed under. */
function SamplesByKey(Field: ItemSeriesKey): Map<string, HistorySample[]> {
  const Samples = new Map<string, HistorySample[]>();
  for (const Series of MonitorHistorySeries) {
    if (Series && Series[Field]) {
      Samples.set(String(Series[Field]), Series.samples);
    }
  }
  return Samples;
}

/** The items that have a key, keeping only the first of each key, in list order. */
function FirstByKey<T>(
  Items: readonly T[],
  KeyOf: (Item: T) => string
): Array<{ Key: string; Item: T }> {
  const Found: Array<{ Key: string; Item: T }> = [];
  const Seen = new Set<string>();
  for (const Item of Items) {
    const Key = KeyOf(Item);
    if (!Key || Seen.has(Key)) continue;
    Seen.add(Key);
    Found.push({ Key, Item });
  }
  return Found;
}

/** A section headed by a live state and label, as the critical-item timelines draw it. */
function LiveSection(
  Live: { State: string; Label: string },
  Name: string,
  Sub: string,
  Blocks: StatusBlock[]
): string {
  return RenderMonitorHistorySection(
    { state: Live.State, name: Name, sub: Sub, statusText: Live.Label },
    Blocks
  );
}

// Monitored system checks, straight under the client's own timeline: CPU
// and memory as usage charts with their limit, uptime, power and thermal as
// healthy/failing timelines. Driven by the client's CURRENT checks, so
// monitoring one shows its row at once.
function PushSystemCheckSections(Parts: string[], Client: Partial<ClientView>): void {
  const Viewed = { ...Client, UUID: String(Client.UUID || '') } as ClientView;
  for (const Key of SYSTEM_CHECK_ORDER) {
    const Card = SystemCheckCardFor(Viewed, Key);
    if (!Card.Monitored) continue;
    const Series = MonitorHistorySeries.find((Entry) => Entry && Entry.systemCheckKey === Key);
    const Live = SystemCheckLiveState(Viewed, Card);
    const Body =
      Key === 'cpu' || Key === 'ram'
        ? UsageChartHtml(Card, Viewed, (Series && Series.metricSamples) || [])
        : RenderStatusTimeline(BuildStatusBlocksFromSamples((Series && Series.samples) || []));
    Parts.push(
      `<div class="monitor-history-section">` +
        RenderMonitorStatusCard({
          state: Live.State,
          name: Card.Title,
          sub: 'Monitored System Check',
          statusText: Live.Label,
        }) +
        Body +
        `</div>`
    );
  }
}

function CriticalAppKey(Item: RunningApplicationViewItem): string {
  if (!Item || !Item.IsCritical) return '';
  return Item.Key ? String(Item.Key) : Item.Name ? String(Item.Name) : '';
}

// Per-critical-application timelines (running vs not running over the past
// hour). Rendered the same way individual monitoring checks are. The rows
// are driven by the client's CURRENT critical applications (not just the
// fetched history series) so marking or unmarking an application updates the
// modal immediately (even before any history samples exist for it) instead
// of waiting for the next client snapshot.
function PushApplicationSections(Parts: string[], Client: Partial<ClientView>): void {
  const SamplesByAppKey = SamplesByKey('applicationKey');
  const RunningItems = Array.isArray(Client?.RunningApplications?.Items)
    ? Client.RunningApplications.Items
    : [];
  const CriticalApps = FirstByKey(RunningItems, CriticalAppKey);
  const AppStatusState = String(Client?.RunningApplications?.Status?.State || '').toLowerCase();
  const AppMonitoringOk = !!Client.Online && AppStatusState === 'ok';
  for (const { Key, Item } of CriticalApps) {
    const Blocks = BuildStatusBlocksFromSamples(SamplesByAppKey.get(Key) || []);
    const Name = (Item && Item.Name) || Key || 'Application';
    let LiveState = 'IDLE';
    let StatusLabel = 'Idle';
    if (AppMonitoringOk) {
      const IsRunning = Item.IsRunning !== false;
      LiveState = IsRunning ? 'ONLINE' : 'OFFLINE';
      StatusLabel = IsRunning ? 'Running' : 'Not Running';
    }
    Parts.push(
      RenderMonitorHistorySection(
        {
          state: LiveState,
          name: Name,
          sub: 'Monitored Application',
          statusText: StatusLabel,
        },
        Blocks
      )
    );
  }
}

// Per-monitored-service timelines, likewise driven by the client's CURRENT
// monitored services.
function PushServiceSections(Parts: string[], Client: Partial<ClientView>): void {
  const SamplesByServiceKey = SamplesByKey('serviceKey');
  for (const Service of MonitoredServicesOf(Client)) {
    Parts.push(
      LiveSection(
        ServiceTimelineLiveState(Service, !!Client.Online),
        ServiceTitle(Service),
        'Monitored Service',
        BuildStatusBlocksFromSamples(SamplesByServiceKey.get(Service.Key) || [])
      )
    );
  }
}

function CriticalUSBSerial(Device: CriticalUSBItem): string {
  if (!Device || !Device.IsCritical) return '';
  return Device.SerialNumber ? String(Device.SerialNumber).trim() : '';
}

function CriticalUSBNameKey(Device: CriticalUSBItem): string {
  if (!Device || !Device.IsCriticalByName) return '';
  return Device.NameKey != null && String(Device.NameKey).trim()
    ? String(Device.NameKey).trim().toLowerCase()
    : '';
}

function USBDeviceName(Device: CriticalUSBItem): string {
  const Manufacturer = Device.ManufacturerName ? String(Device.ManufacturerName).trim() : '';
  const Product = Device.ProductName ? String(Device.ProductName).trim() : '';
  return [Manufacturer, Product].filter(Boolean).join(' ') || 'USB Device';
}

function PushUSBSections(Parts: string[], Client: Partial<ClientView>): void {
  // Per-critical-USB-device timelines (connected vs disconnected over the past
  // hour). Rendered the same way individual monitoring checks are, and driven
  // by the client's CURRENT critical USB devices so marking/unmarking updates
  // the modal immediately.
  const SamplesByUSBSerial = SamplesByKey('usbSerial');
  const USBItems: CriticalUSBItem[] = Array.isArray(Client?.USBDeviceList)
    ? Client.USBDeviceList
    : [];
  for (const { Key: Serial, Item: Device } of FirstByKey(USBItems, CriticalUSBSerial)) {
    const Blocks = BuildStatusBlocksFromSamples(SamplesByUSBSerial.get(Serial) || []);
    const Name = USBDeviceName(Device);
    const Live = USBTimelineLiveState([Device], !!Client.Online);
    Parts.push(LiveSection(Live, Name, 'Monitored USB Device', Blocks));
  }

  // Per-critical serial-less USB-device timelines. These are guarded by name +
  // quantity, so there is one timeline per distinct name (keyed by NameKey with
  // the same `usbname:` prefix the recorder uses). "Connected" here means the
  // expected quantity is satisfied; a shortfall or full absence reads as
  // "Disconnected".
  for (const { Key: NameKey, Item: Device } of FirstByKey(USBItems, CriticalUSBNameKey)) {
    const Blocks = BuildStatusBlocksFromSamples(SamplesByUSBSerial.get(`usbname:${NameKey}`) || []);
    const Name = USBDeviceName(Device);
    const Group = USBItems.filter(
      (Item) =>
        !!Item &&
        !!Item.IsCriticalByName &&
        String(Item.NameKey ?? '')
          .trim()
          .toLowerCase() === NameKey
    );
    const Live = USBTimelineLiveState(Group, !!Client.Online);
    Parts.push(LiveSection(Live, Name, 'Monitored USB Device', Blocks));
  }
}

function CriticalDisplayKey(Display: ClientDisplayView): string {
  if (!Display || !Display.IsCritical) return '';
  // Keyed by the critical entry's own id, as the history store is.
  return DisplayKey(Display);
}

// Per-critical-display timelines (connected / configuration-changed /
// missing over the past hour). Rendered the same way individual monitoring
// checks are, and driven by the client's CURRENT critical displays so
// marking/unmarking updates the modal immediately.
function PushDisplaySections(Parts: string[], Client: Partial<ClientView>): void {
  const SamplesByDisplayID = SamplesByKey('displayID');
  const DisplayItems = Array.isArray(Client?.DisplayList) ? Client.DisplayList : [];
  for (const { Key: DisplayID, Item: Display } of FirstByKey(DisplayItems, CriticalDisplayKey)) {
    const Blocks = BuildStatusBlocksFromSamples(SamplesByDisplayID.get(DisplayID) || []);
    const Name =
      Display.Label && String(Display.Label).trim() ? String(Display.Label).trim() : 'Display';
    const Live = DisplayTimelineLiveState(Display, !!Client.Online);
    Parts.push(LiveSection(Live, Name, 'Monitored Display', Blocks));
  }
}

// Per-critical-audio-endpoint timelines, driven by the client's CURRENT
// critical endpoints so marking/unmarking updates the modal at once.
function PushAudioSections(Parts: string[], Client: Partial<ClientView>): void {
  const SamplesByAudioEndpoint = SamplesByKey('audioEndpointID');
  const AudioEndpoints = Array.isArray(Client?.AudioDevices?.Endpoints)
    ? Client.AudioDevices.Endpoints
    : [];
  for (const Endpoint of AudioEndpoints) {
    if (!Endpoint || !Endpoint.IsCritical || !Endpoint.EndpointID) continue;
    const Live = AudioTimelineLiveState(Endpoint, !!Client.Online);
    Parts.push(
      LiveSection(
        Live,
        Endpoint.Name || 'Audio Device',
        Endpoint.Direction === 'input' ? 'Monitored Audio Input' : 'Monitored Audio Output',
        BuildStatusBlocksFromSamples(SamplesByAudioEndpoint.get(Endpoint.EndpointID) || [])
      )
    );
  }
}

// Per-critical-network-interface timelines, likewise driven by the client's
// CURRENT critical interfaces.
function PushNetworkSections(Parts: string[], Client: Partial<ClientView>): void {
  const SamplesByInterface = SamplesByKey('networkInterfaceName');
  const Interfaces = Array.isArray(Client?.NetworkStatus?.Interfaces)
    ? Client.NetworkStatus.Interfaces
    : [];
  for (const Iface of Interfaces) {
    if (!Iface || !Iface.IsCritical || !Iface.Name) continue;
    const Live = NetworkTimelineLiveState(Iface, !!Client.Online);
    Parts.push(
      LiveSection(
        Live,
        Iface.Name,
        'Monitored Network Interface',
        BuildStatusBlocksFromSamples(SamplesByInterface.get(Iface.Name) || [])
      )
    );
  }
}

// Per-monitored-storage-volume timelines, likewise driven by the client's
// CURRENT monitored volumes.
function PushStorageSections(Parts: string[], Client: Partial<ClientView>): void {
  const SamplesByMountPoint = SamplesByKey('storageMountPoint');
  const Volumes = Array.isArray(Client?.StorageStatus?.Volumes) ? Client.StorageStatus.Volumes : [];
  for (const Volume of Volumes) {
    if (!Volume || !Volume.IsCritical || !Volume.MountPoint) continue;
    const Live = StorageTimelineLiveState(Volume, !!Client.Online);
    Parts.push(
      LiveSection(
        Live,
        StorageVolumeTitle(Volume),
        'Monitored Volume',
        BuildStatusBlocksFromSamples(SamplesByMountPoint.get(Volume.MountPoint) || [])
      )
    );
  }
}
