// Status changes of a ShowTrak client for the audit log (pure): its encryption
// standing, a changed key, a duplicate identity, connects and disconnects, the
// monitored items of every domain (see ./status-items), its system-check
// alarms, and degraded or recovered. Each phase below reads the live client
// once and adds its entries in the order the log shows them.
import type { AuditSegment } from '@showtrak/protocol';
import { Device, Entity, Line } from './message';
import type { SummaryPart } from './message';
import { IsExpectedOffline } from '../../common/power-action';
import type { ExpectedOfflineView } from '../../common/power-action';
import { SYSTEM_CHECK_WARNINGS } from '../ClientManager/system-checks';
import { Seconds } from '../Shared/audit-names';
import {
  APPLICATION_WORDS,
  ApplicationItems,
  AUDIO_WORDS,
  AudioItems,
  DISPLAY_WORDS,
  DiffItems,
  DisplayItems,
  NETWORK_WORDS,
  NetworkItems,
  Rows,
  SERVICE_WORDS,
  ServiceItems,
  STORAGE_WORDS,
  StorageItems,
  StringList,
  Text,
  Unique,
  USB_WORDS,
  USBItems,
  type DomainWords,
  type Entry,
  type ItemMap,
  type Row,
} from './status-items';

// The slice of a Client this reads. It is handed the live instance, so every
// field is read once, synchronously, and never kept.
export interface ClientStatusLike {
  UUID?: unknown;
  Nickname?: unknown;
  Hostname?: unknown;
  Unassigned?: unknown;
  Online?: unknown;
  Degraded?: unknown;
  DegradedWarnings?: unknown;
  Initialising?: unknown;
  HasUSBTelemetry?: unknown;
  HasDisplayTelemetry?: unknown;
  HasAudioTelemetry?: unknown;
  HasNetworkTelemetry?: unknown;
  HasStorageTelemetry?: unknown;
  HasServiceTelemetry?: unknown;
  HasApplicationTelemetry?: unknown;
  USBDeviceList?: unknown;
  DisplayList?: unknown;
  AudioDevices?: { Endpoints?: unknown } | null;
  NetworkStatus?: { Interfaces?: unknown } | null;
  StorageStatus?: { Volumes?: unknown } | null;
  ServiceStatus?: { Monitored?: unknown } | null;
  RunningApplications?: { Items?: unknown; Status?: { State?: unknown } | null } | null;
  ResourceAlarms?: unknown;
  Encrypted?: unknown;
  EncryptionBlock?: unknown;
  DuplicateIdentity?: { Addresses?: unknown } | null;
  EncryptionKeyChange?: { Addresses?: unknown } | null;
  ExpectedOffline?: ExpectedOfflineView | null;
}

type ClientDomain = 'usb' | 'display' | 'audio' | 'network' | 'storage' | 'services' | 'apps';

export interface ClientAuditState {
  Online: boolean;
  // Whether this server has seen it online before, so a return reads as a
  // reconnect rather than a first connection.
  EverOnline: boolean;
  // Offline because a script is restarting it. Said once it is back, or overdue.
  Restarting?: ExpectedOfflineView | null;
  Degraded: boolean;
  // Kept across a disconnect, so a device unplugged while the machine was down
  // is reported once it reconnects and reports again.
  Domains: Partial<Record<ClientDomain, ItemMap>>;
  // The list each domain was last judged from. The client rebuilds a view into
  // a new list whenever it changes and keeps the same one when it does not, so
  // the same list again (a heartbeat) has nothing new to say and is skipped.
  Sources?: Partial<Record<ClientDomain, unknown>>;
  Alarms: Map<string, string>;
  // Likewise the ResourceAlarms list the alarms were last judged from.
  AlarmSource?: unknown;
  // Why it and the server are not talking, while that is so (see
  // ClientView.EncryptionBlock).
  Block?: string | null;
  // Whether its connection was encrypted when last known. Kept across a
  // disconnect, so coming back the other way is noticed.
  Encrypted?: boolean;
  // The addresses two machines are connected as it from, while they are (see
  // ClientView.DuplicateIdentity), as one string.
  Duplicate?: string | null;
  // Whether a connection is here as it with a different key from the one on
  // record (see Client.EncryptionKeyChange).
  KeyChange?: boolean;
}

// A client and the server not talking because of encryption, one line each.
const BLOCK_WORDS: Record<string, { Summary: string; Details: string[] }> = {
  required: {
    Summary: ' refused: encryption is required and it connected without it',
    Details: ['Client Encryption is set to Required.'],
  },
  key: {
    Summary: ' refused: its encryption key does not match the one on record',
    Details: [
      'If the client was reset or reinstalled, reset its encryption key from its Info tab.',
    ],
  },
  certificate: {
    Summary: " is refusing this server: it trusts a different server's certificate",
    Details: [
      "If this machine replaced the old server, import the old server's identity (Show File and Folders > Import Server Identity).",
      'Otherwise factory reset the client at its own machine.',
    ],
  },
};

// Every monitored domain, in the order its entries are written: whether the
// client has reported it on this connection, the list it is judged from, and
// that list read as monitored items.
interface MonitoredDomain {
  Domain: ClientDomain;
  Trusted(Client: ClientStatusLike): boolean;
  Source(Client: ClientStatusLike): unknown;
  Read(Source: unknown): ItemMap;
  Words: DomainWords;
}

const MONITORED_DOMAINS: readonly MonitoredDomain[] = [
  {
    Domain: 'usb',
    Trusted: (Client) => !!Client.HasUSBTelemetry,
    Source: (Client) => Client.USBDeviceList,
    Read: USBItems,
    Words: USB_WORDS,
  },
  {
    Domain: 'display',
    Trusted: (Client) => !!Client.HasDisplayTelemetry,
    Source: (Client) => Client.DisplayList,
    Read: DisplayItems,
    Words: DISPLAY_WORDS,
  },
  {
    Domain: 'audio',
    Trusted: (Client) => !!Client.HasAudioTelemetry,
    Source: (Client) => Client.AudioDevices && Client.AudioDevices.Endpoints,
    Read: AudioItems,
    Words: AUDIO_WORDS,
  },
  {
    Domain: 'network',
    Trusted: (Client) => !!Client.HasNetworkTelemetry,
    Source: (Client) => Client.NetworkStatus && Client.NetworkStatus.Interfaces,
    Read: NetworkItems,
    Words: NETWORK_WORDS,
  },
  {
    Domain: 'storage',
    Trusted: (Client) => !!Client.HasStorageTelemetry,
    Source: (Client) => Client.StorageStatus && Client.StorageStatus.Volumes,
    Read: StorageItems,
    Words: STORAGE_WORDS,
  },
  {
    Domain: 'services',
    Trusted: (Client) => !!Client.HasServiceTelemetry,
    Source: (Client) => Client.ServiceStatus && Client.ServiceStatus.Monitored,
    Read: ServiceItems,
    Words: SERVICE_WORDS,
  },
  {
    Domain: 'apps',
    Trusted: (Client) =>
      !!Client.HasApplicationTelemetry &&
      Text(Client.RunningApplications?.Status?.State).toLowerCase() === 'ok',
    Source: (Client) => Client.RunningApplications?.Items,
    Read: (Source) => ItemsOrEmpty(ApplicationItems, Source),
    Words: APPLICATION_WORDS,
  },
];

const ALARM_UNITS: Record<string, string> = {
  cpu: '%',
  ram: '%',
  battery: '%',
  temperature: '°C',
  uptime: ' hours',
};

function FormatReading(Key: string, Reading: unknown): string | null {
  if (Reading === null || Reading === undefined || Reading === '') return null;
  const Number_ = Number(Reading);
  if (typeof Reading === 'number' || (typeof Reading === 'string' && Number.isFinite(Number_))) {
    const Rounded = Math.round(Number_ * 10) / 10;
    return `${Rounded}${ALARM_UNITS[Key] || ''}`;
  }
  return String(Reading);
}

function AlarmMap(List: unknown): Map<string, Row> {
  const Alarms = new Map<string, Row>();
  for (const Alarm of Rows(List)) {
    const Key = Text(Alarm.Key);
    if (Key) Alarms.set(Key, Alarm);
  }
  return Alarms;
}

export function ClientDisplayName(Client: {
  Nickname?: unknown;
  Hostname?: unknown;
  UUID?: unknown;
}) {
  return Text(Client.Nickname) || Text(Client.Hostname) || Text(Client.UUID);
}

export function NewClientAuditState(): ClientAuditState {
  return {
    Online: false,
    EverOnline: false,
    Degraded: false,
    Domains: {},
    Sources: {},
    Alarms: new Map(),
  };
}

function SameKeys(A: ReadonlyMap<string, unknown>, B: ReadonlyMap<string, unknown>): boolean {
  if (A.size !== B.size) return false;
  for (const Key of A.keys()) if (!B.has(Key)) return false;
  return true;
}

// ---- One client's diff --------------------------------------------------------------

// The diff in progress: the state as it stands, whether it is already this
// diff's own copy, the entries produced so far and the client being read.
interface ClientDiff {
  State: ClientAuditState;
  Owned: boolean;
  readonly Entries: Entry[];
  readonly Client: ClientStatusLike;
  readonly UUID: string;
  // Named once, on the first entry that needs it.
  Base: { EntityType: 'client'; EntityID: string; EntityName: string } | null;
}

// The state to change, copied first unless this diff already owns it.
function Edit(Diff: ClientDiff): ClientAuditState {
  if (!Diff.Owned) {
    const State = Diff.State;
    Diff.State = { ...State, Domains: { ...State.Domains }, Sources: { ...(State.Sources || {}) } };
    Diff.Owned = true;
  }
  return Diff.State;
}

function BaseOf(Diff: ClientDiff): { EntityType: 'client'; EntityID: string; EntityName: string } {
  return (Diff.Base ??= {
    EntityType: 'client' as const,
    EntityID: Diff.UUID,
    EntityName: ClientDisplayName(Diff.Client),
  });
}

function Say(
  Diff: ClientDiff,
  Severity: Entry['Severity'],
  Parts: SummaryPart[],
  Details: string[] = []
): void {
  Diff.Entries.push({
    ...BaseOf(Diff),
    Category: 'status',
    Severity,
    Summary: Line(...Parts),
    Details,
  });
}

function NameEntity(Diff: ClientDiff): AuditSegment {
  return Entity(BaseOf(Diff).EntityName);
}

export function DiffClientStatus(
  Previous: ClientAuditState | undefined,
  Client: ClientStatusLike
): { State: ClientAuditState; Entries: Entry[] } {
  // Copy-on-write: this runs for every client update (every heartbeat), and
  // almost all of them change nothing, so the previous state is handed back
  // as it is unless something actually moves. It is never mutated.
  const State: ClientAuditState = Previous || NewClientAuditState();
  const UUID = Text(Client.UUID);
  if (!UUID || Client.Unassigned) return { State, Entries: [] };
  const Diff: ClientDiff = { State, Owned: !Previous, Entries: [], Client, UUID, Base: null };

  DiffEncryptionBlock(Diff);
  DiffKeyChange(Diff);
  DiffDuplicateIdentity(Diff);
  if (Client.Online) DiffOnline(Diff);
  else DiffOffline(Diff);
  return { State: Diff.State, Entries: Diff.Entries };
}

// Before anything about being online: a client that is refused, or is
// refusing, never gets that far.
function DiffEncryptionBlock(Diff: ClientDiff): void {
  const Block = Text(Diff.Client.EncryptionBlock) || null;
  if (Block === (Diff.State.Block ?? null)) return;
  const Words = Block ? BLOCK_WORDS[Block] : null;
  if (Words) Say(Diff, 'warning', [NameEntity(Diff), Words.Summary], Words.Details);
  Edit(Diff).Block = Block;
}

// A connection that is here as this client with a different key from the one
// on record, which is kept. Said once when it starts and once when it is over:
// that connection has gone, or the operator accepted the key (an entry of its
// own). Where from is a detail, and one that can change without it being news.
function DiffKeyChange(Diff: ClientDiff): void {
  const Change = Diff.Client.EncryptionKeyChange;
  if (!!Change === !!Diff.State.KeyChange) return;
  if (Change) {
    const Addresses = (Array.isArray(Change.Addresses) ? Change.Addresses : [])
      .map((Address) => Text(Address))
      .filter(Boolean);
    Say(
      Diff,
      'warning',
      [
        NameEntity(Diff),
        ' has a connection with a different encryption key from the one on record',
      ],
      [
        `Connected from: ${Addresses.join(', ') || 'unknown'}.`,
        'The key on record was kept. That connection gets no Live Terminal and no administrator scripts until the key is accepted.',
        "The client's Info tab says what to do.",
      ]
    );
  } else {
    Say(Diff, 'success', [
      NameEntity(Diff),
      ' no longer has a connection with a different encryption key',
    ]);
  }
  Edit(Diff).KeyChange = !!Change;
}

// Two machines connected as this one client. Said once when it starts and
// once when it is over; which addresses is a detail, and one that can change
// without it being news.
function DiffDuplicateIdentity(Diff: ClientDiff): void {
  const Client = Diff.Client;
  const DuplicateAddresses = (
    Array.isArray(Client.DuplicateIdentity?.Addresses) ? Client.DuplicateIdentity.Addresses : []
  )
    .map((Address) => Text(Address))
    .filter(Boolean);
  const Duplicate = Client.DuplicateIdentity ? DuplicateAddresses.join(', ') || 'unknown' : null;
  if (!!Duplicate === !!Diff.State.Duplicate) return;
  if (Duplicate) {
    Say(
      Diff,
      'warning',
      [NameEntity(Diff), ' has two machines connected as it'],
      [
        `Connected from: ${Duplicate}.`,
        'One is a copy of the other. Everything sent to this client reaches both.',
      ]
    );
  } else {
    Say(Diff, 'success', [NameEntity(Diff), ' has only one machine connected as it again']);
  }
  Edit(Diff).Duplicate = Duplicate;
}

// Going offline because of a script is one line: a shutdown when it is down, a restart
// when it is over (see DiffOnline).
function SayOffline(Diff: ClientDiff): void {
  const Expected = IsExpectedOffline(Diff.Client) ? Diff.Client.ExpectedOffline : null;
  if (!Expected) Say(Diff, 'warning', [NameEntity(Diff), ' Disconnected']);
  else if (Expected.Action === 'Restart') Edit(Diff).Restarting = Expected;
  else {
    Say(Diff, 'info', [NameEntity(Diff), ' Shut Down'], [`By the script ${Expected.Script}.`]);
  }
}

function SayOnline(Diff: ClientDiff): void {
  const { Restarting, EverOnline } = Diff.State;
  if (!Restarting) {
    Say(Diff, 'success', [NameEntity(Diff), EverOnline ? ' Reconnected' : ' Connected']);
    return;
  }
  const Away = Math.max(0, Math.round((Date.now() - Restarting.Since) / 1000));
  Say(
    Diff,
    'success',
    [NameEntity(Diff), ' Restarted'],
    [`By the script ${Restarting.Script}.`, `Back after ${Seconds(Away)}.`]
  );
}

function DiffOffline(Diff: ClientDiff): void {
  const State = Diff.State;
  if (State.Online) SayOffline(Diff);
  else if (State.Restarting && !IsExpectedOffline(Diff.Client)) {
    Say(
      Diff,
      'warning',
      [NameEntity(Diff), ' Did Not Come Back After a Restart'],
      [`Restarted by the script ${State.Restarting.Script}.`]
    );
    Edit(Diff).Restarting = null;
  }
  // A disconnect stands every alarm down (the client re-proves them once it
  // is back) and ends any degraded state, so neither is "recovered" later.
  if (State.Online || State.Degraded || State.Alarms.size || 'AlarmSource' in State) {
    const Next = Edit(Diff);
    Next.Online = false;
    Next.Degraded = false;
    Next.Alarms = new Map();
    delete Next.AlarmSource;
  }
}

function DiffOnline(Diff: ClientDiff): void {
  if (!Diff.State.Online) {
    SayOnline(Diff);
    const Next = Edit(Diff);
    Next.Restarting = null;
    Next.Online = true;
    Next.EverOnline = true;
  }
  DiffEncryption(Diff);

  // Inside the start-up window the client holds what it infers as faults, and
  // so does the log: a device still enumerating is not a disconnect. The diff
  // happens once the window publishes its verdict.
  if (Diff.Client.Initialising) return;

  DiffMonitoredDomains(Diff);
  DiffAlarms(Diff);
  DiffDegraded(Diff);
}

// Encrypted or not is only known once the connection has been judged, a
// moment after it is online, and is nothing to report the first time: what
// is logged is a client that used to connect one way and now connects the
// other.
function DiffEncryption(Diff: ClientDiff): void {
  const Encrypted = Diff.Client.Encrypted;
  if (typeof Encrypted !== 'boolean' || Encrypted === Diff.State.Encrypted) return;
  if (Diff.State.Encrypted !== undefined) {
    if (Encrypted) Say(Diff, 'success', [NameEntity(Diff), ' connection is now encrypted']);
    else Say(Diff, 'warning', [NameEntity(Diff), ' connection is no longer encrypted']);
  }
  Edit(Diff).Encrypted = Encrypted;
}

function DiffMonitoredDomains(Diff: ClientDiff): void {
  for (const Monitored of MONITORED_DOMAINS) {
    // Until the domain is reported on this connection its list says nothing.
    if (!Monitored.Trusted(Diff.Client)) continue;
    const Domain = Monitored.Domain;
    const Source = Monitored.Source(Diff.Client);
    const State = Diff.State;
    // Judged from this very list already: nothing can have changed.
    if (State.Domains[Domain] && State.Sources && State.Sources[Domain] === Source) continue;
    const Next = Monitored.Read(Source);
    Diff.Entries.push(
      ...DiffItems(State.Domains[Domain] || null, Next, Monitored.Words, BaseOf(Diff))
    );
    const Edited = Edit(Diff);
    Edited.Domains[Domain] = Next;
    Edited.Sources![Domain] = Source;
  }
}

// The system-check alarms (CPU, memory, uptime, power, temperature) raised or
// cleared since the list they were last judged from.
function DiffAlarms(Diff: ClientDiff): void {
  const Client = Diff.Client;
  const State = Diff.State;
  if ('AlarmSource' in State && Client.ResourceAlarms === State.AlarmSource) return;
  const Alarms = AlarmMap(Client.ResourceAlarms);
  for (const [Key, Alarm] of Alarms) {
    if (State.Alarms.has(Key)) continue;
    const Label = SYSTEM_CHECK_WARNINGS[Key as keyof typeof SYSTEM_CHECK_WARNINGS] || Key;
    const Reading = FormatReading(Key, Alarm.Value);
    const Limit = FormatReading(Key, Alarm.Threshold);
    Say(
      Diff,
      'warning',
      [Device(Label)],
      [Reading && Limit ? `${Reading} (limit ${Limit})` : Reading || ''].filter(Boolean)
    );
  }
  for (const [Key, Label] of State.Alarms) {
    if (!Alarms.has(Key)) Say(Diff, 'success', [Device(Label), ' cleared']);
  }
  const Edited = Edit(Diff);
  if (!SameKeys(Alarms, State.Alarms)) {
    Edited.Alarms = new Map(
      [...Alarms.keys()].map((Key) => [
        Key,
        SYSTEM_CHECK_WARNINGS[Key as keyof typeof SYSTEM_CHECK_WARNINGS] || Key,
      ])
    );
  }
  Edited.AlarmSource = Client.ResourceAlarms;
}

function DiffDegraded(Diff: ClientDiff): void {
  const Degraded = !!Diff.Client.Degraded;
  if (Degraded && !Diff.State.Degraded) {
    Say(
      Diff,
      'warning',
      [NameEntity(Diff), ' Degraded'],
      Unique(StringList(Diff.Client.DegradedWarnings))
    );
  } else if (!Degraded && Diff.State.Degraded) {
    Say(Diff, 'success', [NameEntity(Diff), ' Recovered']);
  }
  if (Diff.State.Degraded !== Degraded) Edit(Diff).Degraded = Degraded;
}

function ItemsOrEmpty(Read: (List: unknown) => ItemMap, List: unknown): ItemMap {
  try {
    return Read(List);
  } catch {
    return new Map();
  }
}
