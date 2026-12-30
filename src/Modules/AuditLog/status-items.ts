// Monitored items for the status diffs (pure): the defensive readers every
// diff shares, one domain's monitored items as the audit log sees them (USB
// devices, displays, audio endpoints, network interfaces, storage volumes,
// services and applications), and how two readings of one domain are compared.
import type { AuditRecordInput } from './index';
import { Device, Line, Value } from './message';
import type { SummaryPart } from './message';
import { ServiceEnding } from '../ClientManager/services';
import { DescribeUSBLocation } from '../ClientManager/usb';
import { IsArray, IsObject } from '@showtrak/protocol/common';

// ---- Shared ------------------------------------------------------------------

export type Entry = AuditRecordInput;

export interface ItemState {
  Name: string;
  Connected: boolean;
  // Where or how it is attached: a USB port, a display mode, an address. A
  // change while it stays connected is news of its own.
  Position: string | null;
  // The monitored conditions it currently breaks, as operator-facing sentences.
  Issues: string[];
  // Extra context for a disconnect ("1 of 2 connected").
  Note: string | null;
}

export type ItemMap = Map<string, ItemState>;

export interface DomainWords {
  Up: string;
  Down: string;
  // Not there the first time it is seen (nothing to say it ever was).
  Absent: string;
  // A Position change while connected.
  Moved: (From: string | null, To: string | null) => { Parts: SummaryPart[]; Details: string[] };
}

export function Text(Value: unknown): string {
  return Value === null || Value === undefined ? '' : String(Value).trim();
}

export function Unique(Values: string[]): string[] {
  return [...new Set(Values.filter(Boolean))];
}

export function StringList(Value: unknown): string[] {
  return Array.isArray(Value) ? Value.map(Text).filter(Boolean) : [];
}

export type Row = Record<string, unknown>;

export function Rows(List: unknown): Row[] {
  return Array.isArray(List)
    ? (List.filter((Item) => Item && typeof Item === 'object') as Row[])
    : [];
}

function IssueMessages(Issues: unknown): string[] {
  if (!IsArray(Issues)) return [];
  // Presence is the item's own Connected state, logged as a connect or a
  // disconnect, so a "missing" issue would only say it a second time.
  return Unique(
    Issues.filter(
      (Issue) => !!Issue && (IsObject(Issue) ? Issue.Kind : undefined) !== 'missing'
    ).map((Issue) => Text(IsObject(Issue) ? Issue.Message : undefined))
  );
}

// Compare one domain's monitored items. `Previous` null means this domain has
// never been judged for this entity: only faults are reported then, since an
// item that is fine was not "connected" just now; it always was.
export function DiffItems(
  Previous: ItemMap | null,
  Next: ItemMap,
  Words: DomainWords,
  Base: Omit<Entry, 'Summary' | 'Category'>
): Entry[] {
  const Entries: Entry[] = [];
  const Push = (Severity: Entry['Severity'], Parts: SummaryPart[], Details: string[] = []) =>
    Entries.push({ ...Base, Category: 'status', Severity, Summary: Line(...Parts), Details });

  for (const [Key, Item] of Next) {
    const Before = Previous ? Previous.get(Key) : undefined;
    const Name = Device(Item.Name);
    if (!Before) {
      // First sight of it: a first report, or newly monitored (the mark itself
      // is logged as an edit). Only a fault is news then.
      if (!Item.Connected)
        Push('warning', [Name, ` ${Words.Absent}`], Item.Note ? [Item.Note] : []);
      else if (Item.Issues.length) Push('warning', [Name, ' has an issue'], Item.Issues);
      continue;
    }
    const Added = Item.Issues.filter((Issue) => !Before.Issues.includes(Issue));
    const Cleared = Before.Issues.filter((Issue) => !Item.Issues.includes(Issue));
    const Context = [...Added, ...Cleared.map((Issue) => `Resolved: ${Issue}`)];

    if (Before.Connected && !Item.Connected) {
      Push('warning', [Name, ` ${Words.Down}`], Item.Note ? [Item.Note] : []);
      continue;
    }
    if (!Before.Connected && Item.Connected) {
      const Moved =
        Before.Position && Item.Position && Before.Position !== Item.Position
          ? [`Now at ${Item.Position} (was ${Before.Position})`]
          : [];
      Push(Added.length ? 'warning' : 'success', [Name, ` ${Words.Up}`], [...Moved, ...Context]);
      continue;
    }
    if (Item.Connected && Before.Position !== Item.Position && Before.Position && Item.Position) {
      const Moved = Words.Moved(Before.Position, Item.Position);
      Push(
        Added.length ? 'warning' : 'info',
        [Name, ...Moved.Parts],
        [...Moved.Details, ...Context]
      );
      continue;
    }
    for (const Issue of Added) Push('warning', [Name, ': ', Issue]);
    if (Cleared.length && !Item.Issues.length) {
      Push(
        'success',
        [Name, ' back to normal'],
        Cleared.map((Issue) => `Resolved: ${Issue}`)
      );
    } else {
      for (const Issue of Cleared) Push('success', [Name, ' resolved: ', Issue]);
    }
  }
  return Entries;
}

const ATTACHED_WORDS = { Up: 'Reconnected', Down: 'Disconnected', Absent: 'Not Connected' };

export const USB_WORDS: DomainWords = {
  ...ATTACHED_WORDS,
  Moved: (From, To) => ({ Parts: [' moved from ', Value(From), ' → ', Value(To)], Details: [] }),
};

export const DISPLAY_WORDS: DomainWords = {
  ...ATTACHED_WORDS,
  Moved: (From, To) => ({ Parts: [' configuration changed'], Details: [`${From} → ${To}`] }),
};

export const AUDIO_WORDS: DomainWords = {
  ...ATTACHED_WORDS,
  Moved: () => ({ Parts: [' changed'], Details: [] }),
};

export const NETWORK_WORDS: DomainWords = {
  ...ATTACHED_WORDS,
  Moved: (From, To) => ({
    Parts: [' address changed from ', Value(From), ' → ', Value(To)],
    Details: [],
  }),
};

export const STORAGE_WORDS: DomainWords = {
  Up: 'Remounted',
  Down: 'Unmounted',
  Absent: 'Not Mounted',
  Moved: () => ({ Parts: [' changed'], Details: [] }),
};

export const SERVICE_WORDS: DomainWords = {
  Up: 'Service Started',
  Down: 'Service Stopped',
  Absent: 'Service Not Running',
  Moved: () => ({ Parts: [' changed'], Details: [] }),
};

export const APPLICATION_WORDS: DomainWords = {
  Up: 'Started',
  Down: 'Stopped',
  Absent: 'Not Running',
  Moved: () => ({ Parts: [' changed'], Details: [] }),
};

// ---- One domain's monitored items -----------------------------------------------

export function USBItems(List: unknown): ItemMap {
  const Items: ItemMap = new Map();
  const Groups = new Map<string, { Name: string; Rows: Row[] }>();
  for (const Entry of Rows(List)) {
    if (!Entry.IsCritical) continue;
    const Name =
      Text(Entry.ProductName) ||
      Text(Entry.ManufacturerName) ||
      Text(Entry.SerialNumber) ||
      'USB Device';
    if (Entry.IsCriticalByName) {
      const Key = `name:${Text(Entry.NameKey) || Name.toLowerCase()}`;
      const Group = Groups.get(Key) || { Name, Rows: [] };
      Group.Rows.push(Entry);
      Groups.set(Key, Group);
      continue;
    }
    const Serial = Text(Entry.SerialNumber).toUpperCase();
    if (!Serial) continue;
    const Location = Text(Entry.Location);
    Items.set(`serial:${Serial}`, {
      Name,
      Connected: !!Entry.IsConnected,
      Position: Entry.IsConnected && Location ? DescribeUSBLocation(Location) : null,
      Issues: IssueMessages(Entry.Issues),
      Note: null,
    });
  }
  // A name group is one monitored item however many devices it counts: it is
  // connected while it has its full quantity.
  for (const [Key, Group] of Groups) {
    const First = Group.Rows[0]!;
    const Quantity = Math.max(1, Number(First.Quantity) || 1);
    const Count = Math.max(0, Number(First.ConnectedCount) || 0);
    const Locations = Group.Rows.filter((Entry) => Entry.IsConnected && Text(Entry.Location))
      .map((Entry) => DescribeUSBLocation(Text(Entry.Location)))
      .sort();
    Items.set(Key, {
      Name: Group.Name,
      Connected: Count >= Quantity,
      Position: Locations.length ? Locations.join(', ') : null,
      Issues: Unique(Group.Rows.flatMap((Entry) => IssueMessages(Entry.Issues))),
      Note: Quantity > 1 ? `${Count} of ${Quantity} connected` : null,
    });
  }
  return Items;
}

export function DescribeDisplayMode(Display: Row): string | null {
  const Width = Number(Display.Width);
  const Height = Number(Display.Height);
  if (!Number.isFinite(Width) || !Number.isFinite(Height) || Width <= 0 || Height <= 0) return null;
  const Parts = [`${Width}×${Height}`];
  const Refresh = Number(Display.RefreshRate);
  if (Display.RefreshRate !== null && Number.isFinite(Refresh) && Refresh > 0) {
    Parts[0] += ` @ ${Math.round(Refresh)} Hz`;
  }
  const Scale = Number(Display.ScaleFactor);
  if (Number.isFinite(Scale) && Scale > 0 && Scale !== 1) Parts.push(`${Scale}× scale`);
  const Rotation = Number(Display.Rotation);
  if (Number.isFinite(Rotation) && Rotation) Parts.push(`rotated ${Rotation}°`);
  if (Display.Primary) Parts.push('primary');
  const Bounds = Display.Bounds as Row | null | undefined;
  if (Bounds && Number.isFinite(Number(Bounds.x)) && Number.isFinite(Number(Bounds.y))) {
    Parts.push(`at ${Number(Bounds.x)},${Number(Bounds.y)}`);
  }
  return Parts.join(', ');
}

export function DisplayItems(List: unknown): ItemMap {
  const Items: ItemMap = new Map();
  for (const Entry of Rows(List)) {
    if (!Entry.IsCritical) continue;
    const Critical = (Entry.Critical || null) as Row | null;
    const Key = Text(Critical && Critical.DisplayID) || Text(Entry.DisplayID);
    if (!Key) continue;
    const Screen = Number(Entry.ScreenNumber);
    Items.set(Key, {
      Name:
        Text(Entry.Label) ||
        Text(Critical && Critical.Label) ||
        (Number.isFinite(Screen) && Screen > 0 ? `Display ${Screen}` : 'Display'),
      Connected: !!Entry.IsConnected,
      Position: Entry.IsConnected ? DescribeDisplayMode(Entry) : null,
      Issues: IssueMessages(Entry.Issues),
      Note: null,
    });
  }
  return Items;
}

export function AudioItems(List: unknown): ItemMap {
  const Items: ItemMap = new Map();
  for (const Entry of Rows(List)) {
    if (!Entry.IsCritical) continue;
    const Critical = (Entry.Critical || null) as Row | null;
    const Key = Text(Critical && Critical.EndpointID) || Text(Entry.EndpointID);
    if (!Key) continue;
    Items.set(Key, {
      Name: Text(Entry.Name) || Text(Critical && Critical.Name) || 'Audio Device',
      Connected: !!Entry.IsConnected,
      Position: null,
      Issues: IssueMessages(Entry.Issues),
      Note: null,
    });
  }
  return Items;
}

export function NetworkItems(List: unknown): ItemMap {
  const Items: ItemMap = new Map();
  for (const Entry of Rows(List)) {
    if (!Entry.IsCritical) continue;
    const Name = Text(Entry.Name);
    if (!Name) continue;
    const Addresses = Rows(Entry.Addresses)
      .filter((Address) => !Address.internal && String(Address.family).includes('4'))
      .map((Address) => Text(Address.address))
      .filter(Boolean)
      .sort();
    Items.set(Name, {
      Name,
      Connected: !!Entry.IsConnected,
      Position: Entry.IsConnected && Addresses.length ? Addresses.join(', ') : null,
      Issues: IssueMessages(Entry.Issues),
      Note: null,
    });
  }
  return Items;
}

// A volume's free space moves with every report, so its issues are logged as
// the condition broken ("Free space below 10%") rather than the live reading;
// otherwise each report of a filling disk would resolve and re-raise the issue.
function StorageIssuePhrases(Issues: unknown, Critical: Row | null): string[] {
  const Phrases: string[] = [];
  for (const Issue of Rows(Issues)) {
    let Phrase: string;
    if (Issue.Kind === 'free_percent') {
      Phrase = `Free space below ${Text(Critical && Critical.MinFreePercent)}%`;
    } else if (Issue.Kind === 'free_space') {
      Phrase = `Free space below ${Text(Critical && Critical.MinFreeGB)} GB`;
    } else {
      Phrase = Text(Issue.Message);
    }
    if (Phrase && !Phrases.includes(Phrase)) Phrases.push(Phrase);
  }
  return Phrases;
}

export function StorageItems(List: unknown): ItemMap {
  const Items: ItemMap = new Map();
  for (const Entry of Rows(List)) {
    if (!Entry.IsCritical) continue;
    const Critical = (Entry.Critical || null) as Row | null;
    const Key = Text(Entry.MountPoint);
    if (!Key) continue;
    Items.set(Key, {
      Name: Text(Entry.Name) || Text(Critical && Critical.Name) || Key,
      Connected: !!Entry.IsConnected,
      Position: null,
      Issues: StorageIssuePhrases(Entry.Issues, Critical),
      Note: null,
    });
  }
  return Items;
}

// Why a service that should be running is not, beyond having been stopped.
function ServiceNote(Entry: Row): string | null {
  if (Entry.Missing) return 'No longer installed';
  if (Entry.State === 'paused') return 'Paused';
  if (Entry.State === 'starting' || Entry.State === 'stopping') return `Still ${Entry.State}`;
  if (Entry.State !== 'failed') return null;
  return typeof Entry.ExitCode === 'number' && Entry.ExitCode
    ? `Failed (${ServiceEnding(Entry.ExitCode)})`
    : 'Failed';
}

// A service that should be running counts as connected while nothing is wrong
// with it; one that should be stopped only ever has or has not an issue. The key
// carries which of the two, so that changing it does not read as a start or stop.
export function ServiceItems(List: unknown): ItemMap {
  const Items: ItemMap = new Map();
  for (const Entry of Rows(List)) {
    const Key = Text(Entry.Key);
    // One that cannot be read has nothing to say.
    if (!Entry.IsCritical || !Key || (Entry.State === 'unknown' && !Entry.Missing)) continue;
    const Faulty = StringList(Entry.Issues).length > 0;
    const ShouldRun = Entry.Expected !== 'stopped';
    Items.set(`${ShouldRun ? 'running' : 'stopped'}:${Key}`, {
      Name: Text(Entry.DisplayName) || Text(Entry.Name) || Key,
      Connected: !ShouldRun || !Faulty,
      Position: null,
      Issues:
        Faulty && !ShouldRun
          ? [Entry.State === 'running' ? 'Running and should be stopped' : 'Not stopped']
          : [],
      Note: Faulty ? ServiceNote(Entry) : null,
    });
  }
  return Items;
}

export function ApplicationItems(List: unknown): ItemMap {
  const Items: ItemMap = new Map();
  for (const Entry of Rows(List)) {
    if (!Entry.IsCritical) continue;
    const Name = Text(Entry.Name);
    const Key = Text(Entry.Key) || Name.toLowerCase();
    if (!Key) continue;
    const Running = !!Entry.IsRunning;
    const Issues: string[] = [];
    if (Running && Entry.RequireResponding && Entry.Responding === false)
      Issues.push('Not Responding');
    if (Running && Entry.RequireForeground && Entry.IsForeground === false) {
      Issues.push('Not in the foreground');
    }
    Items.set(Key, { Name: Name || Key, Connected: Running, Position: null, Issues, Note: null });
  }
  return Items;
}
