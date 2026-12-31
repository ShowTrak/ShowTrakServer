// The things a client can be monitored on, lined up over many clients.
//
// The same application, display or USB device has a different id on every
// machine, so an item here is what an operator would call the same thing: its
// name (a storage volume's mount point, a USB device's maker and product). It
// carries one instance per client that has it, each with the id that client's
// server record goes by and what is monitored about it.
//
// The conditions are read off the same rows the view modal draws. For something
// not monitored yet they are the rows it would have just after pressing Monitor,
// which mirrors the server's defaults for a first mark (see ./bulk-edit-marked).
import type {
  ClientServiceView,
  ClientSystemCheckKey,
  ClientView,
  RunningApplicationViewItem,
} from '@showtrak/protocol';
import { ArrayOrEmpty } from '@showtrak/protocol/common';
import { ApplicationConditionRows } from './applications';
import { AudioConditionRows } from './audio-devices';
import {
  MarkedApplication,
  MarkedDisplay,
  MarkedEndpoint,
  MarkedInterface,
  MarkedService,
  MarkedUSBDevice,
  MarkedVolume,
  WithSystemCheck,
} from './bulk-edit-marked';
import { BulkTargetName } from './bulk-edit-selection';
import { DisplayConditionRows, DisplayKey, DisplayTitle } from './displays';
import { HomeFamily, NetworkConditionRows } from './network-interfaces';
import {
  MonitoredServicesOf,
  SERVICE_EXPECTED_OPTIONS,
  ServiceConditionRows,
  ServiceTitle,
} from './services';
import { StorageConditionRows, StorageVolumeTitle, StorageVolumesOf } from './storage-volumes';
import { SYSTEM_CHECK_ORDER, SystemCheckCardFor } from './system-health';
import { USBConditionRows, USBDeviceTitle, USBGuardMode } from './usb-devices';

export type BulkItemKind =
  'system' | 'apps' | 'services' | 'usb' | 'displays' | 'audio' | 'network' | 'storage';

export const BULK_ITEM_KINDS: ReadonlyArray<{ Kind: BulkItemKind; Title: string }> = [
  { Kind: 'system', Title: 'System' },
  { Kind: 'apps', Title: 'Applications' },
  { Kind: 'services', Title: 'Services' },
  { Kind: 'usb', Title: 'USB Devices' },
  { Kind: 'displays', Title: 'Displays' },
  { Kind: 'audio', Title: 'Audio Devices' },
  { Kind: 'network', Title: 'Network Interfaces' },
  { Kind: 'storage', Title: 'Storage Devices' },
];

/**
 * How a condition is set.
 *  - `tick`: on or off; what is guarded is what each client has.
 *  - `number`, `select`, `text`: a limit, the same for every client.
 *  - `range`: two of them.
 */
export type ConditionInput = 'tick' | 'number' | 'select' | 'text' | 'range';

export interface ConditionField {
  Key: string;
  Label: string;
  Input: ConditionInput;
  /** A tick that holds each client to what it has when ticked (a resolution, an address). */
  Captures?: boolean;
  /** Has no tick: it always applies while the item is monitored. */
  Always?: boolean;
  Unit?: string;
  Min?: number;
  Max?: number;
  Options?: ReadonlyArray<{ Value: string; Label: string }>;
}

/** One condition on one client. */
export interface ItemCondition {
  Supported: boolean;
  Checked: boolean;
  /** What the client has now, in words. */
  Reading: string;
  /** The limit while it is guarded: one text, two for a range, none otherwise. */
  Limit: string[];
  /** The limit ticking it without typing one gives this client. Empty: there is none to give. */
  Default: string[];
}

export interface ItemInstance {
  UUID: string;
  ClientName: string;
  /** The part of a request that says which one: { DisplayID }, { Name, Scope }, ... */
  Ref: Record<string, unknown>;
  Monitored: boolean;
  /** An application that is not running there. It can be monitored all the same. */
  Absent: boolean;
  /** Monitored: what is guarded. Otherwise: what would be after pressing Monitor. */
  Conditions: Map<string, ItemCondition>;
}

export interface BulkItem {
  /** `<kind>:<name>`, the same for one thing on every client. */
  Key: string;
  Kind: BulkItemKind;
  Title: string;
  /** What tells two items of one name apart ("Output", a mount point). */
  Detail: string;
  Fields: ConditionField[];
  Instances: ItemInstance[];
}

interface Row {
  Field: string;
  Label: string;
  Value?: string;
  Supported: boolean;
  Checked: boolean;
  Locked?: boolean;
}

/** A row of any kind as a field and one client's state of it. */
type Reader<R extends Row> = (Row: R) => {
  Field: Omit<ConditionField, 'Key' | 'Label'>;
  Limit?: string[];
  Default?: string[];
};

class ItemTable {
  private readonly Items = new Map<string, BulkItem>();
  /** Fields whose limits are known: a client that cannot be held to one does not say them. */
  private readonly Settled = new WeakSet<ConditionField>();

  Add<R extends Row>(
    Kind: BulkItemKind,
    Name: string,
    Titles: { Title: string; Detail?: string },
    Instance: Omit<ItemInstance, 'Conditions'>,
    Rows: readonly R[],
    Read: Reader<R>
  ): void {
    const Key = `${Kind}:${Name}`;
    let Item = this.Items.get(Key);
    if (!Item) {
      Item = {
        Key,
        Kind,
        Title: Titles.Title,
        Detail: Titles.Detail || '',
        Fields: [],
        Instances: [],
      };
      this.Items.set(Key, Item);
    }
    const Conditions = new Map<string, ItemCondition>();
    for (const Row of Rows) {
      // Being there is what monitoring something means; it is never a choice.
      if (Row.Locked) continue;
      const { Field, Limit, Default } = Read(Row);
      let Known = Item.Fields.find((Candidate) => Candidate.Key === Row.Field);
      if (!Known) {
        Known = { Key: Row.Field, Label: Row.Label, ...Field };
        Item.Fields.push(Known);
      }
      if (Row.Supported && !this.Settled.has(Known)) {
        Object.assign(Known, Field);
        this.Settled.add(Known);
      }
      Conditions.set(Row.Field, {
        Supported: Row.Supported,
        Checked: Row.Checked && Row.Supported,
        Reading: Row.Value || '',
        Limit: Row.Checked ? (Limit ?? []) : [],
        Default: (Default ?? []).filter(Boolean),
      });
    }
    Item.Instances.push({ ...Instance, Conditions });
  }

  Has(Kind: BulkItemKind, Name: string): boolean {
    return this.Items.has(`${Kind}:${Name}`);
  }

  List(): BulkItem[] {
    return [...this.Items.values()];
  }
}

const Tick = (Row: { Field: string }) => ({
  Field: { Input: 'tick' as const, Captures: Row.Field.startsWith('Check') },
});
const Lower = (Text: unknown) =>
  String(Text ?? '')
    .trim()
    .toLowerCase();

function Of(Client: ClientView, Ref: Record<string, unknown>, Monitored: boolean) {
  return { UUID: Client.UUID, ClientName: BulkTargetName(Client), Ref, Monitored, Absent: false };
}

// --- Per kind --------------------------------------------------------------------

function AddSystem(Table: ItemTable, Client: ClientView): void {
  for (const Key of SYSTEM_CHECK_ORDER) {
    const Card = SystemCheckCardFor(Client, Key as ClientSystemCheckKey);
    // A machine that cannot report it is not offered it.
    if (!Card.CanMonitor) continue;
    const Rows = Card.Monitored
      ? Card.Rows
      : SystemCheckCardFor(WithSystemCheck(Client, Key), Key).Rows;
    Table.Add(
      'system',
      Key,
      { Title: Card.Title },
      Of(Client, { Key }, Card.Monitored),
      Rows,
      (Row) => ({
        Field: Row.Input
          ? {
              Input: Row.Input.Kind,
              Always: !Row.Tickable || undefined,
              Unit: Row.Input.Unit,
              Min: Row.Input.Min,
              Max: Row.Input.Max,
              Options: Row.Input.Options,
            }
          : { Input: Row.Field === 'RequireMains' ? 'tick' : 'number' },
        Limit: Row.Input?.Value ? [Row.Input.Value] : [],
        Default: Row.Input ? [Row.Input.Default] : [],
      })
    );
  }
}

function ApplicationsOf(Client: ClientView): readonly RunningApplicationViewItem[] {
  const Items = ArrayOrEmpty(Client.RunningApplications?.Items);
  return Client.Online ? Items : Items.filter((App) => App.IsCritical);
}

function AddApplication(Table: ItemTable, Client: ClientView, App: RunningApplicationViewItem) {
  const Monitored = !!App.IsCritical;
  Table.Add(
    'apps',
    Lower(App.Name),
    { Title: String(App.Name) },
    {
      ...Of(Client, { Name: App.Name }, Monitored),
      Absent: !Monitored && App.IsRunning === false,
    },
    ApplicationConditionRows(Monitored ? App : MarkedApplication(App), Client),
    Tick
  );
}

/** Every client gets an instance of every application: it need not be running to be monitored. */
function AddApplications(Table: ItemTable, Clients: readonly ClientView[]): void {
  const Names = new Map<string, string>();
  const Held = new Map<string, Set<string>>();
  for (const Client of Clients) {
    const Own = new Set<string>();
    for (const App of ApplicationsOf(Client)) {
      const Key = Lower(App?.Name);
      if (!Key || Own.has(Key)) continue;
      Own.add(Key);
      if (!Names.has(Key)) Names.set(Key, String(App.Name));
      AddApplication(Table, Client, App);
    }
    Held.set(Client.UUID, Own);
  }
  for (const [Key, Name] of Names) {
    for (const Client of Clients) {
      if (Held.get(Client.UUID)!.has(Key)) continue;
      AddApplication(Table, Client, { Name, Count: 0, IsRunning: false });
    }
  }
}

// The full list dates from when it was asked for; what is monitored is known now.
function ServicesOf(
  Client: ClientView,
  Loaded: readonly ClientServiceView[] | null
): ClientServiceView[] {
  const Monitored = MonitoredServicesOf(Client);
  const Held = new Set(Monitored.map((Service) => Service.Key));
  const Others = Client.Online ? (Loaded ?? []).filter((Service) => !Held.has(Service.Key)) : [];
  return [...Monitored, ...Others.map((Service) => ({ ...Service, IsCritical: false }))];
}

function AddServices(
  Table: ItemTable,
  Client: ClientView,
  Loaded: readonly ClientServiceView[] | null
): void {
  for (const Service of ServicesOf(Client, Loaded)) {
    // Gone from the machine and not monitored: there is nothing to mark.
    if (!Service.IsCritical && Service.Missing) continue;
    const { Name, Scope } = Service;
    Table.Add(
      'services',
      Lower(Service.Key),
      { Title: ServiceTitle(Service), Detail: Service.DisplayName ? Name : '' },
      Of(Client, { Name, Scope }, Service.IsCritical),
      ServiceConditionRows(Service.IsCritical ? Service : MarkedService(Service)),
      (Row) => ({
        Field: { Input: 'select', Always: true, Options: SERVICE_EXPECTED_OPTIONS },
        Limit: [Row.Value],
      })
    );
  }
}

function AddUSBDevices(Table: ItemTable, Client: ClientView): void {
  const Named = new Set<string>();
  for (const Device of ArrayOrEmpty(Client.USBDeviceList)) {
    const Monitored = !!Device.IsCritical;
    if (!Monitored && (!Client.Online || Device.IsConnected === false)) continue;
    const Title = USBDeviceTitle(Device);
    const Serial = USBGuardMode(Device) === 'serial';
    // Devices without a serial number are monitored as a group, once per name.
    if (!Serial) {
      if (Named.has(Title)) continue;
      Named.add(Title);
    }
    Table.Add(
      'usb',
      Lower(Title),
      { Title },
      Of(
        Client,
        Serial
          ? { SerialNumber: Device.SerialNumber }
          : { ManufacturerName: Device.ManufacturerName, ProductName: Device.ProductName },
        Monitored
      ),
      USBConditionRows(
        Monitored ? Device : MarkedUSBDevice(Device),
        Client.USBCapabilities ?? null
      ),
      Tick
    );
  }
}

function AddDisplays(Table: ItemTable, Client: ClientView): void {
  for (const Display of ArrayOrEmpty(Client.DisplayList)) {
    const Monitored = !!Display.IsCritical;
    if (!Monitored && (!Client.Online || Display.IsConnected === false)) continue;
    const DisplayID = DisplayKey(Display);
    if (!DisplayID) continue;
    const Title = DisplayTitle(Display);
    Table.Add(
      'displays',
      Lower(Title),
      { Title },
      Of(Client, { DisplayID }, Monitored),
      DisplayConditionRows(Monitored ? Display : MarkedDisplay(Display)),
      Tick
    );
  }
}

function AddAudioDevices(Table: ItemTable, Client: ClientView): void {
  const Capabilities = Client.AudioDevices?.Capabilities ?? null;
  for (const Endpoint of ArrayOrEmpty(Client.AudioDevices?.Endpoints)) {
    if (!Endpoint.IsCritical && (!Client.Online || !Endpoint.IsConnected)) continue;
    const Level = (Field: string) => String(Endpoint.Volume ?? (Field === 'MinVolume' ? 0 : 100));
    Table.Add(
      'audio',
      `${Endpoint.Direction}:${Lower(Endpoint.Name)}`,
      { Title: Endpoint.Name, Detail: Endpoint.Direction === 'input' ? 'Input' : 'Output' },
      Of(Client, { EndpointID: Endpoint.EndpointID }, Endpoint.IsCritical),
      AudioConditionRows(
        Endpoint.IsCritical ? Endpoint : MarkedEndpoint(Endpoint, Capabilities),
        Capabilities
      ),
      (Row) =>
        Row.Field === 'MinVolume' || Row.Field === 'MaxVolume'
          ? {
              Field: { Input: 'number', Unit: '%', Min: 0, Max: 100 },
              Limit: Row.Bound === null ? [] : [String(Row.Bound)],
              Default: [Level(Row.Field)],
            }
          : Tick(Row)
    );
  }
}

function AddInterfaces(Table: ItemTable, Client: ClientView): void {
  const Capabilities = Client.NetworkStatus?.Capabilities ?? null;
  for (const Iface of ArrayOrEmpty(Client.NetworkStatus?.Interfaces)) {
    // Loopback and the like can never be monitored.
    if (Iface.Internal) continue;
    if (!Iface.IsCritical && (!Client.Online || !Iface.IsConnected)) continue;
    const Family = HomeFamily(Iface);
    Table.Add(
      'network',
      Lower(Iface.Name),
      { Title: Iface.Name },
      Of(Client, { Name: Iface.Name, Family }, Iface.IsCritical),
      NetworkConditionRows(
        Iface.IsCritical ? Iface : MarkedInterface(Iface, Capabilities),
        Capabilities
      ),
      (Row) => ({
        // One address cannot be right for several machines: each keeps its own.
        Field: {
          Input: Row.Field === 'Address' ? 'tick' : Row.Field === 'Range' ? 'range' : 'text',
          Captures: Row.Field === 'Address',
        },
        Limit: Row.Expected,
        Default: Row.Defaults,
      })
    );
  }
}

function AddVolumes(Table: ItemTable, Client: ClientView): void {
  for (const Volume of StorageVolumesOf(Client)) {
    if (!Volume.IsCritical && (!Client.Online || !Volume.IsConnected)) continue;
    const Title = StorageVolumeTitle(Volume);
    Table.Add(
      'storage',
      Volume.MountPoint,
      { Title, Detail: Title === Volume.MountPoint ? '' : Volume.MountPoint },
      Of(Client, { MountPoint: Volume.MountPoint }, Volume.IsCritical),
      StorageConditionRows(Volume.IsCritical ? Volume : MarkedVolume(Volume)),
      (Row) =>
        Row.Input
          ? {
              Field: {
                Input: 'number',
                Unit: Row.Input.Unit,
                Min: Row.Input.Min,
                Max: Row.Input.Max,
              },
              Limit: Row.Input.Value ? [Row.Input.Value] : [],
              Default: [Row.Input.Default],
            }
          : Tick(Row)
    );
  }
}

/**
 * Everything the clients are, or could be, monitored on. An offline client only
 * adds what is monitored already, its system checks and applications by name:
 * the rest has to be there to be marked. `Services` holds the full lists asked
 * for so far; a client without one adds its monitored services.
 */
export function CollectBulkItems(
  Clients: readonly ClientView[],
  Services: ReadonlyMap<string, readonly ClientServiceView[]>
): BulkItem[] {
  const Table = new ItemTable();
  for (const Client of Clients) {
    AddSystem(Table, Client);
    AddServices(Table, Client, Services.get(Client.UUID) ?? null);
    AddUSBDevices(Table, Client);
    AddDisplays(Table, Client);
    AddAudioDevices(Table, Client);
    AddInterfaces(Table, Client);
    AddVolumes(Table, Client);
  }
  AddApplications(Table, Clients);
  return Table.List();
}
