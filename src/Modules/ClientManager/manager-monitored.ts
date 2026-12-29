// The ClientManager's monitored kinds: each kind bound to its side table, its
// warm index and the Client calls that hold its list, and how its entries read
// in the audit log; plus the other per-client side tables (MAC addresses,
// system checks) that hydrate a Client the same way.
import { NewClientKeys } from '../SecureTransport/new-client-keys';
import { Manager as DB } from '../DB';
import {
  CreateCriticalEntitiesRepository,
  type CriticalTable,
} from '../DB/repositories/critical-entities';
import { CreateClientMacAddressesRepository } from '../DB/repositories/client-mac-addresses';
import { NormalizeMacAddress } from '../MacAddress';
import type { Client } from './client';
import * as ClientCritical from './client-critical';
import { makeCriticalIndex, type CriticalIndex } from './critical-index';
import { ProjectCriticalRow, type CriticalKind } from './critical-kind';
import { APPLICATION_KIND, type CriticalApplicationEntry } from './applications';
import { normalizeSystemCheckRow, type SystemCheck } from './system-checks';
import { AUDIO_KIND } from './audio';
import { DescribeUSBLocation, USB_NAME_KIND, USB_SERIAL_KIND } from './usb';
import { DISPLAY_KIND } from './display';
import { NETWORK_KIND } from './network';
import { STORAGE_KIND, StorageVolumeLabel } from './storage';
import { SERVICE_KIND, ServiceLabel } from './services';
import type { ClientMacAddressRow, SystemCheckRow } from '../DB/rows';
import { RecordEdit, RecordUpdate } from '../AuditLog/edits';
import { Device, Line } from '../AuditLog/message';
import { DiffFields, type FieldSpec } from '../AuditLog/diff';
import { AuditStep, Seconds } from '../Shared/audit-names';
import type {
  ClientPowerCheck,
  ClientSystemCheckKey,
  ClientThermalCheck,
  ClientUptimeCheck,
  ClientUsageCheck,
  CriticalAudioDevice,
  CriticalDisplay,
  CriticalNetworkInterface,
  CriticalService,
  CriticalStorageVolume,
  CriticalUSBConditions,
  CriticalUSBDevice,
  CriticalUSBName,
  ClientMacAddressView,
} from '@showtrak/protocol';
import { ClientAuditBase } from './manager-audit';

const CriticalRepo = CreateCriticalEntitiesRepository(DB);
const MacAddressesRepo = CreateClientMacAddressesRepository(DB);

// --- Monitored kinds --------------------------------------------------------------
// USB devices (by serial and by name), applications, displays, audio endpoints,
// network interfaces, volumes and services are each a per-client list of monitored entries, kept
// in three places that must agree: the side table, the warm index below and the
// Client's own list. A ManagedCriticalKind binds a kind (./critical-kind) to its
// table and index and to the Client calls that hold its list, so the plumbing
// every request shares (persist, index, update the client, broadcast; remove;
// look up) is written once. Each Mark* below only works out what its entry
// should be, which is where the kinds genuinely differ.
export interface ManagedCriticalKind<Row, Entry> extends CriticalIndex<Entry> {
  Kind: CriticalKind<Entry>;
  Table: CriticalTable<Row>;
  /** Put one entry on the Client. */
  MarkOn(Target: Client, Entry: Entry): void;
  /** Take the entry under a key off the Client. */
  UnmarkOn(Target: Client, Key: string): void;
  Audit: CriticalAudit<Entry>;
}

// How a monitored entry reads in the audit log: its name, and the conditions an
// edit to it reports, labelled as its conditions table labels them. Presence is
// locked on for every kind, so it is never reported.
export interface CriticalAudit<Entry> {
  Name(Entry: Entry): string;
  Conditions: readonly FieldSpec<Entry>[];
}

function ManageCriticalKind<Row extends { UUID: string }, Entry>(Spec: {
  Kind: CriticalKind<Entry>;
  Table: CriticalTable<Row>;
  /** Replace the Client's whole list (hydration). */
  SetOn(Target: Client, Entries: Entry[]): void;
  MarkOn(Target: Client, Entry: Entry): void;
  UnmarkOn(Target: Client, Key: string): void;
  Audit: CriticalAudit<Entry>;
}): ManagedCriticalKind<Row, Entry> {
  const Index = makeCriticalIndex<Row, Entry>({
    loadAll: () => Spec.Table.LoadAll(),
    fromRow: (Row) => ProjectCriticalRow(Spec.Kind, Row),
    apply: Spec.SetOn,
  });
  return Object.assign(Index, {
    Kind: Spec.Kind,
    Table: Spec.Table,
    MarkOn: Spec.MarkOn,
    UnmarkOn: Spec.UnmarkOn,
    Audit: Spec.Audit,
  });
}

const WithUnit =
  (Suffix: string) =>
  (Value: unknown): string | null =>
    Value === null || Value === undefined || Value === '' ? null : `${Value}${Suffix}`;

const USBLocationText = (Value: unknown) =>
  typeof Value === 'string' && Value ? DescribeUSBLocation(Value) : null;

function USBConditionSpecs(PortLabel: string): FieldSpec<CriticalUSBConditions>[] {
  return [
    { Key: 'Location', Label: PortLabel, Format: USBLocationText },
    { Key: 'FirmwareVersion', Label: 'Firmware version' },
    { Key: 'RequireNoError', Label: 'No device error' },
  ];
}

const USB_SERIAL_AUDIT: CriticalAudit<CriticalUSBDevice> = {
  Name: (Entry) => Entry.ProductName || Entry.ManufacturerName || Entry.SerialNumber,
  Conditions: USBConditionSpecs('Port'),
};

const USB_NAME_AUDIT: CriticalAudit<CriticalUSBName> = {
  Name: (Entry) => Entry.ProductName || Entry.ManufacturerName || Entry.NameKey,
  Conditions: USBConditionSpecs('Ports'),
};

const APPLICATION_AUDIT: CriticalAudit<CriticalApplicationEntry> = {
  Name: (Entry) => Entry.Name,
  Conditions: [
    { Key: 'RequireResponding', Label: 'Is responding' },
    { Key: 'RequireForeground', Label: 'Is in foreground' },
  ],
};

const DISPLAY_AUDIT: CriticalAudit<CriticalDisplay> = {
  Name: (Entry) => Entry.Label || 'Display',
  Conditions: [
    {
      Key: 'Width',
      Label: 'Resolution',
      Format: (_Value, Entry) =>
        Entry.Width !== null && Entry.Height !== null ? `${Entry.Width}×${Entry.Height}` : null,
    },
    { Key: 'RefreshRate', Label: 'Refresh rate', Format: WithUnit(' Hz') },
    { Key: 'ScaleFactor', Label: 'Scaling', Format: WithUnit('×') },
    { Key: 'Rotation', Label: 'Rotation', Format: WithUnit('°') },
    { Key: 'RequirePrimary', Label: 'Is primary display' },
    {
      Key: 'PositionX',
      Label: 'Position',
      Format: (_Value, Entry) =>
        Entry.PositionX !== null && Entry.PositionY !== null
          ? `${Entry.PositionX},${Entry.PositionY}`
          : null,
    },
  ],
};

const AUDIO_AUDIT: CriticalAudit<CriticalAudioDevice> = {
  Name: (Entry) => Entry.Name || 'Audio Device',
  Conditions: [
    { Key: 'RequireDefault', Label: 'Is default device' },
    { Key: 'Channels', Label: 'Channels' },
    { Key: 'SampleRate', Label: 'Sample rate', Format: WithUnit(' Hz') },
    { Key: 'RequireUnmuted', Label: 'Is unmuted' },
    { Key: 'MinVolume', Label: 'Minimum level', Format: WithUnit('%') },
    { Key: 'MaxVolume', Label: 'Maximum level', Format: WithUnit('%') },
  ],
};

const NETWORK_AUDIT: CriticalAudit<CriticalNetworkInterface> = {
  Name: (Entry) => Entry.Name,
  Conditions: [
    { Key: 'Address', Label: 'IP address' },
    {
      Key: 'RangeStart',
      Label: 'IP range',
      Format: (_Value, Entry) =>
        Entry.RangeStart && Entry.RangeEnd ? `${Entry.RangeStart} – ${Entry.RangeEnd}` : null,
    },
    { Key: 'Netmask', Label: 'Subnet mask' },
    { Key: 'Gateway', Label: 'Router' },
  ],
};

const STORAGE_AUDIT: CriticalAudit<CriticalStorageVolume> = {
  Name: (Entry) => StorageVolumeLabel(Entry),
  Conditions: [
    { Key: 'MinFreePercent', Label: 'Minimum free space', Format: WithUnit('%') },
    { Key: 'MinFreeGB', Label: 'Minimum free space', Format: WithUnit(' GB') },
    { Key: 'RequireWritable', Label: 'Is writable' },
    { Key: 'RequireHealthy', Label: 'Is healthy' },
  ],
};

const SERVICE_AUDIT: CriticalAudit<CriticalService> = {
  Name: (Entry) => ServiceLabel(Entry),
  Conditions: [
    {
      Key: 'Expected',
      Label: 'Should be',
      Format: (Value) => (Value === 'stopped' ? 'Stopped' : 'Running'),
    },
  ],
};

// System checks share no entry type, so their conditions are read off the
// union of every check's fields (a field a check lacks reads as unchanged).
export type SystemCheckFields = Partial<
  ClientUsageCheck & ClientUptimeCheck & ClientPowerCheck & ClientThermalCheck
>;

export const SYSTEM_CHECK_NAMES: Record<ClientSystemCheckKey, string> = {
  cpu: 'CPU usage',
  ram: 'Memory usage',
  uptime: 'Uptime',
  power: 'Power',
  thermal: 'Temperature',
};

const THERMAL_STATE_NAMES: Record<string, string> = {
  nominal: 'Normal',
  fair: 'Fair',
  serious: 'Serious',
};

export const SYSTEM_CHECK_CONDITIONS: readonly FieldSpec<SystemCheckFields>[] = [
  { Key: 'MaxPercent', Label: 'Maximum usage', Format: WithUnit('%') },
  { Key: 'SustainSeconds', Label: 'For at least', Format: Seconds },
  { Key: 'MaxDays', Label: 'Maximum uptime', Format: WithUnit(' days') },
  { Key: 'RequireMains', Label: 'On mains power' },
  { Key: 'MinBatteryPercent', Label: 'Minimum battery', Format: WithUnit('%') },
  { Key: 'ChargingBelowPercent', Label: 'Charging when below', Format: WithUnit('%') },
  { Key: 'MaxCelsius', Label: 'Maximum temperature', Format: WithUnit('°C') },
  {
    Key: 'MaxThermalState',
    Label: 'Maximum thermal state',
    Format: (Value) => (typeof Value === 'string' ? THERMAL_STATE_NAMES[Value] || Value : null),
  },
];

// A mark is a new monitored item, or a change to the conditions of one already
// monitored (only what actually changed is reported).
export function RecordMonitoredMark<Entry>(
  Target: Client,
  Name: string,
  Previous: Entry | null,
  Next: Entry,
  Conditions: readonly FieldSpec<Entry>[]
): Promise<void> {
  return AuditStep(() => {
    if (!Previous) {
      RecordEdit({
        ...ClientAuditBase(Target),
        Summary: Line('Started monitoring ', Device(Name)),
      });
      return;
    }
    RecordUpdate({
      ...ClientAuditBase(Target),
      Summary: Line('Changed monitored conditions for ', Device(Name)),
      Changes: DiffFields(Previous, Next, Conditions),
    });
  });
}

export function RecordMonitoredRemoval(Target: Client, Name: string): Promise<void> {
  return AuditStep(() =>
    RecordEdit({ ...ClientAuditBase(Target), Summary: Line('Stopped monitoring ', Device(Name)) })
  );
}

export const CriticalUSB = ManageCriticalKind({
  Kind: USB_SERIAL_KIND,
  Table: CriticalRepo.USB,
  SetOn: (Target, Entries) => Target.SetCriticalUSBDevices(Entries),
  MarkOn: (Target, Entry) => Target.MarkCriticalUSBDevice(Entry),
  UnmarkOn: (Target, Key) => Target.UnmarkCriticalUSBSerial(Key),
  Audit: USB_SERIAL_AUDIT,
});

export const CriticalUSBNames = ManageCriticalKind({
  Kind: USB_NAME_KIND,
  Table: CriticalRepo.USBNames,
  SetOn: (Target, Entries) => Target.SetCriticalUSBNames(Entries),
  MarkOn: (Target, Entry) => Target.MarkCriticalUSBName(Entry),
  UnmarkOn: (Target, Key) => Target.UnmarkCriticalUSBName(Key),
  Audit: USB_NAME_AUDIT,
});

export const CriticalApplications = ManageCriticalKind({
  Kind: APPLICATION_KIND,
  Table: CriticalRepo.Applications,
  SetOn: (Target, Entries) => Target.SetCriticalApplications(Entries),
  MarkOn: (Target, Entry) => Target.MarkCriticalApplication(Entry),
  UnmarkOn: (Target, Key) => Target.UnmarkCriticalApplication(Key),
  Audit: APPLICATION_AUDIT,
});

export const CriticalDisplays = ManageCriticalKind({
  Kind: DISPLAY_KIND,
  Table: CriticalRepo.Displays,
  SetOn: (Target, Entries) => Target.SetCriticalDisplays(Entries),
  MarkOn: (Target, Entry) => Target.MarkCriticalDisplay(Entry),
  UnmarkOn: (Target, Key) => Target.UnmarkCriticalDisplay(Key),
  Audit: DISPLAY_AUDIT,
});

export const CriticalAudio = ManageCriticalKind({
  Kind: AUDIO_KIND,
  Table: CriticalRepo.Audio,
  SetOn: (Target, Entries) => Target.SetCriticalAudioDevices(Entries),
  MarkOn: (Target, Entry) => Target.MarkCriticalAudioDevice(Entry),
  UnmarkOn: (Target, Key) => Target.UnmarkCriticalAudioDevice(Key),
  Audit: AUDIO_AUDIT,
});

export const CriticalNetwork = ManageCriticalKind({
  Kind: NETWORK_KIND,
  Table: CriticalRepo.Network,
  SetOn: (Target, Entries) => Target.SetCriticalNetworkInterfaces(Entries),
  MarkOn: (Target, Entry) => Target.MarkCriticalNetworkInterface(Entry),
  UnmarkOn: (Target, Key) => Target.UnmarkCriticalNetworkInterface(Key),
  Audit: NETWORK_AUDIT,
});

export const CriticalStorage = ManageCriticalKind({
  Kind: STORAGE_KIND,
  Table: CriticalRepo.Storage,
  SetOn: (Target, Entries) => Target.SetCriticalStorageVolumes(Entries),
  MarkOn: (Target, Entry) => Target.MarkCriticalStorageVolume(Entry),
  UnmarkOn: (Target, Key) => Target.UnmarkCriticalStorageVolume(Key),
  Audit: STORAGE_AUDIT,
});

export const CriticalServices = ManageCriticalKind({
  Kind: SERVICE_KIND,
  Table: CriticalRepo.Services,
  SetOn: (Target, Entries) => ClientCritical.ReplaceList(Target, ClientCritical.SERVICES, Entries),
  MarkOn: (Target, Entry) => ClientCritical.MarkEntry(Target, ClientCritical.SERVICES, Entry),
  UnmarkOn: (Target, Key) => ClientCritical.UnmarkEntry(Target, ClientCritical.SERVICES, Key),
  Audit: SERVICE_AUDIT,
});

// Per-client MAC addresses. Structurally identical to the critical-entity
// indexes (per-client keyed rows in a side table, projected onto the Client on
// every hydration), so it reuses the same factory. Keyed by the normalized MAC.
export const MacAddresses = makeCriticalIndex<ClientMacAddressRow, ClientMacAddressView>({
  loadAll: () => MacAddressesRepo.LoadAll(),
  fromRow: (Row) => {
    const UUID = Row && Row.UUID ? String(Row.UUID) : '';
    const MacAddress = NormalizeMacAddress(Row && Row.MacAddress);
    if (!UUID || !MacAddress) return null;
    return {
      UUID,
      Key: MacAddress,
      Entry: {
        MacAddress,
        Source: Row.Source === 'Manual' ? 'Manual' : 'Reported',
        InterfaceName: Row.InterfaceName || null,
        FirstSeen: Row.FirstSeen || 0,
        LastSeen: Row.LastSeen || 0,
      },
    };
  },
  apply: (client, entries) => client.SetMacAddresses(entries),
});

// Monitored system checks: keyed by a fixed set of check names, each holding its
// own thresholds, so they share the index but not the kind plumbing.
export const CriticalSystemChecks = makeCriticalIndex<
  SystemCheckRow,
  { Key: ClientSystemCheckKey; Check: SystemCheck }
>({
  loadAll: () => CriticalRepo.SystemChecks.LoadAll(),
  fromRow: (Row) => {
    const UUID = Row && Row.UUID ? String(Row.UUID) : '';
    const Entry = normalizeSystemCheckRow(Row);
    if (!UUID || !Entry) return null;
    return { UUID, Key: Entry.Key, Entry };
  },
  apply: (client, entries) => client.SetSystemChecks(entries),
});

// The operations that touch every per-client index at once never look inside an
// entry, so the lists below hold just those (which any index satisfies).
type ClientSideIndex = Pick<
  CriticalIndex<unknown>,
  'applyState' | 'clearForClient' | 'rekeyClient' | 'load' | 'clear'
>;

// The monitored-entry indexes, which move with a client when it is replaced.
export const CRITICAL_INDEXES: readonly ClientSideIndex[] = [
  CriticalUSB,
  CriticalUSBNames,
  CriticalApplications,
  CriticalDisplays,
  CriticalAudio,
  CriticalNetwork,
  CriticalStorage,
  CriticalServices,
  CriticalSystemChecks,
];

// Every per-client side table, for hydration, delete, start-up load and reset.
export const CLIENT_SIDE_INDEXES: readonly ClientSideIndex[] = [...CRITICAL_INDEXES, MacAddresses];

// Apply the current per-client side-table state (USB serials, USB names, apps,
// displays, MAC addresses) onto a freshly built Client. Every hydration path
// funnels through here so the applyState calls stay in one place instead of
// being copied at each `new Client(...)` site. Returns the same instance for
// chaining.
export function applyCriticalState(Entity: Client): Client {
  Entity.NewEncryptionKey = NewClientKeys.Get(Entity.UUID);
  for (const Index of CLIENT_SIDE_INDEXES) Index.applyState(Entity);
  return Entity;
}
