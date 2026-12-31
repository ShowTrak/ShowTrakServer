// What the operator asks of the monitored items, and the requests that makes.
//
// Like the settings (./bulk-edit-fields), an item's draft holds only what was
// touched, and a request is made only where it changes something: saving twice
// asks nothing the second time.
import type { BulkItem, ConditionField, ItemCondition, ItemInstance } from './bulk-edit-items';
import { SameValue } from './changed-fields';
import { ParseNetworkRuleFields } from './network-interfaces';

/**
 * What a condition is to be: off, on, or on with this limit. Plain `true` for one
 * that has a limit leaves every client the limit it has, or gives it the usual one.
 */
export type ConditionValue = boolean | string[];

export interface ItemDraft {
  /** Monitor it, or stop. Absent while untouched. */
  Monitor?: boolean;
  /** Also where the application is not running. */
  Absent?: boolean;
  Conditions: Map<string, ConditionValue>;
}

export type ItemsDraft = Map<string, ItemDraft>;

export function DraftFor(Drafts: ItemsDraft, Key: string): ItemDraft {
  let Draft = Drafts.get(Key);
  if (!Draft) {
    Draft = { Conditions: new Map() };
    Drafts.set(Key, Draft);
  }
  return Draft;
}

/** Whether an item is, or is about to be, monitored on one client. */
export function WillMonitor(Instance: ItemInstance, Draft: ItemDraft | undefined): boolean {
  if (Draft?.Monitor === undefined) return Instance.Monitored;
  if (!Draft.Monitor) return false;
  return Instance.Monitored || !Instance.Absent || !!Draft.Absent;
}

/** The instances Monitor is about: applications that are not running only when asked for. */
function InPlay(Item: BulkItem, Draft: ItemDraft | undefined): ItemInstance[] {
  return Item.Instances.filter(
    (Instance) => Instance.Monitored || !Instance.Absent || !!Draft?.Absent
  );
}

const Clients = (Instances: readonly ItemInstance[]) =>
  new Set(Instances.map((Instance) => Instance.UUID)).size;

export type MonitorState = 'on' | 'off' | 'some';

export interface ItemSummary {
  State: MonitorState;
  /** Clients that have it (or are monitored on it already). */
  OnClients: number;
  /** Clients it is, or will be, monitored on. */
  MonitoredOn: number;
  /** Clients where an application is neither running nor monitored. */
  AbsentOn: number;
}

export function SummariseItem(Item: BulkItem, Draft: ItemDraft | undefined): ItemSummary {
  const Playing = InPlay(Item, Draft);
  const Monitored = Item.Instances.filter((Instance) => WillMonitor(Instance, Draft));
  const Absent = Item.Instances.filter((Instance) => Instance.Absent && !Instance.Monitored);
  return {
    State: !Monitored.length ? 'off' : Monitored.length >= Playing.length ? 'on' : 'some',
    OnClients: Clients(Item.Instances.filter((I) => !I.Absent || I.Monitored)),
    MonitoredOn: Clients(Monitored),
    AbsentOn: Clients(Absent),
  };
}

/** The next state of the Monitor button: some -> all -> none -> as it was. */
export function CycleMonitor(Item: BulkItem, Drafts: ItemsDraft): void {
  const Draft = DraftFor(Drafts, Item.Key);
  const Before = SummariseItem(Item, undefined).State;
  const Now = SummariseItem(Item, Draft).State;
  // Back to what it was, conditions included, whenever that is where it lands.
  const Next = Now === 'on' ? false : Now === 'off' && Before === 'some' ? undefined : true;
  if (Next === undefined || (Next && Before === 'on') || (!Next && Before === 'off')) {
    Drafts.delete(Item.Key);
  } else {
    Draft.Monitor = Next;
    if (!Next) {
      Draft.Conditions.clear();
      delete Draft.Absent;
    }
  }
}

/** Also monitor an application where it is not running, or no longer. */
export function SetAbsent(Item: BulkItem, Drafts: ItemsDraft, On: boolean): void {
  const Before = SummariseItem(Item, undefined).State;
  const Draft = DraftFor(Drafts, Item.Key);
  if (On) {
    Draft.Absent = true;
    Draft.Monitor = true;
    return;
  }
  delete Draft.Absent;
  // It was monitored everywhere it runs already: that needs no request.
  if (Before === 'on') delete Draft.Monitor;
}

// --- Conditions ----------------------------------------------------------------------

export interface ConditionSummary {
  Field: ConditionField;
  /** Clients that can be held to it. None: it reads "Unsupported". */
  Supported: number;
  /** Clients it is monitored on, or will be, that cannot. */
  Unsupported: number;
  Checked: boolean | 'some';
  /** The one limit they share, or null when they differ or there is none. */
  Limit: string[] | null;
  /** They are guarded, but not by the same limit. */
  LimitDiffers: boolean;
  /** What the clients have now, or null when it differs. */
  Reading: string | null;
  Changed: boolean;
}

function Shared<T>(Values: readonly T[]): T | null {
  return Values.length && Values.every((Value) => SameValue(Value, Values[0])) ? Values[0]! : null;
}

/** What a condition becomes on one client. */
function Outcome(Current: ItemCondition, Value: ConditionValue | undefined) {
  if (Value === undefined) return { Checked: Current.Checked, Limit: Current.Limit };
  if (Value === false) return { Checked: false, Limit: [] };
  if (Value === true) {
    return { Checked: true, Limit: Current.Checked ? Current.Limit : Current.Default };
  }
  return { Checked: true, Limit: Value };
}

export function SummariseCondition(
  Item: BulkItem,
  Field: ConditionField,
  Draft: ItemDraft | undefined
): ConditionSummary {
  const Value = Draft?.Conditions.get(Field.Key);
  const Monitored = Item.Instances.filter((Instance) => WillMonitor(Instance, Draft));
  const Able = Monitored.map((Instance) => Instance.Conditions.get(Field.Key)).filter(
    (Condition): Condition is ItemCondition => !!Condition?.Supported
  );
  const Outcomes = Able.map((Condition) => Outcome(Condition, Value));
  const Guarded = Outcomes.filter((Result) => Result.Checked);
  const Limit = Shared(Guarded.map((Result) => Result.Limit));
  return {
    Field,
    Supported: Able.length,
    Unsupported: Monitored.length - Able.length,
    Checked: !Guarded.length ? false : Guarded.length === Outcomes.length ? true : 'some',
    Limit: Limit?.length ? Limit : null,
    LimitDiffers: Guarded.length > 0 && !Limit,
    Reading: Shared(Able.map((Condition) => Condition.Reading)),
    Changed: Value !== undefined,
  };
}

/** Take a tick or a typed limit. An emptied limit is an unticked condition. */
export function SetCondition(
  Item: BulkItem,
  Field: ConditionField,
  Drafts: ItemsDraft,
  Value: ConditionValue
): void {
  const Draft = DraftFor(Drafts, Item.Key);
  const Emptied = Array.isArray(Value) && Value.every((Text) => !Text.trim());
  if (Emptied && Field.Always) Draft.Conditions.delete(Field.Key);
  else Draft.Conditions.set(Field.Key, Emptied ? false : Value);
}

/** Forget a condition's change. */
export function ResetCondition(Item: BulkItem, Field: ConditionField, Drafts: ItemsDraft): void {
  Drafts.get(Item.Key)?.Conditions.delete(Field.Key);
}

/** Why a condition cannot be saved as it was typed, or null. */
export function ConditionError(
  Item: BulkItem,
  Field: ConditionField,
  Draft: ItemDraft | undefined
): string | null {
  const Value = Draft?.Conditions.get(Field.Key);
  if (!Array.isArray(Value)) return null;
  if (Field.Input === 'number') {
    const Number_ = Number(Value[0]);
    const { Min = 0, Max = Infinity } = Field;
    if (!Number.isInteger(Number_) || Number_ < Min || Number_ > Max) {
      return `Enter a whole number from ${Min} to ${Max}`;
    }
    if (Item.Kind === 'audio') return LevelsError(Draft);
    return null;
  }
  if (Field.Input === 'text' || Field.Input === 'range') {
    const [First = '', Second = ''] = Value;
    const Parsed = ParseNetworkRuleFields('', {
      Address: '',
      RangeStart: Field.Input === 'range' ? First : '',
      RangeEnd: Field.Input === 'range' ? Second : '',
      Netmask: Field.Key === 'Netmask' ? First : '',
      Gateway: Field.Key === 'Gateway' ? First : '',
    });
    return 'Error' in Parsed ? Parsed.Error : null;
  }
  return null;
}

function LevelsError(Draft: ItemDraft | undefined): string | null {
  const Level = (Key: string) => {
    const Value = Draft?.Conditions.get(Key);
    return Array.isArray(Value) ? Number(Value[0]) : null;
  };
  const Min = Level('MinVolume');
  const Max = Level('MaxVolume');
  return Min !== null && Max !== null && Min > Max
    ? 'The minimum level cannot be above the maximum'
    : null;
}

// --- Requests ------------------------------------------------------------------------

/** One request about one item on one client. */
export interface ItemRequest {
  UUID: string;
  Kind: BulkItem['Kind'];
  Title: string;
  Action: 'mark' | 'remove';
  Payload: Record<string, unknown>;
}

function ConditionPayload(Field: ConditionField, Limit: string[] | null): Record<string, unknown> {
  if (Field.Input === 'range') {
    const [Start, End] = Limit ?? [];
    return { RangeStart: Start?.trim() || null, RangeEnd: End?.trim() || null };
  }
  const Text = Limit?.[0]?.trim();
  if (!Text) return { [Field.Key]: null };
  return { [Field.Key]: Field.Input === 'number' ? Number(Text) : Text };
}

/** The part of a request that changes one condition, or null when nothing changes. */
function ConditionChange(
  Field: ConditionField,
  Instance: ItemInstance,
  Value: ConditionValue
): Record<string, unknown> | null {
  const Current = Instance.Conditions.get(Field.Key);
  if (!Current?.Supported) return null;
  const Next = Outcome(Current, Value);
  if (Next.Checked === Current.Checked && SameValue(Next.Limit, Current.Limit)) return null;
  if (!Next.Checked) {
    return Field.Input === 'tick' && Field.Key !== 'Address'
      ? { [Field.Key]: false }
      : ConditionPayload(Field, null);
  }
  // The address of a network interface: the one this client has now.
  if (Field.Key === 'Address') {
    return Current.Default[0] ? { Address: Current.Default[0] } : null;
  }
  if (Field.Input === 'tick') return { [Field.Key]: true };
  // Ticked without a limit, and this client has none to start from.
  return Next.Limit.length ? ConditionPayload(Field, Next.Limit) : null;
}

function RequestFor(Item: BulkItem, Instance: ItemInstance, Draft: ItemDraft): ItemRequest | null {
  const { UUID, Ref } = Instance;
  const Base = { UUID, Kind: Item.Kind, Title: Item.Title };
  if (!WillMonitor(Instance, Draft)) {
    return Instance.Monitored ? { ...Base, Action: 'remove', Payload: Ref } : null;
  }
  const Changes: Record<string, unknown> = {};
  for (const Field of Item.Fields) {
    const Value = Draft.Conditions.get(Field.Key);
    if (Value !== undefined) Object.assign(Changes, ConditionChange(Field, Instance, Value));
  }
  if (Instance.Monitored && !Object.keys(Changes).length) return null;
  return { ...Base, Action: 'mark', Payload: { ...Ref, ...Changes } };
}

/** Everything the drafts ask for, in the order of the items. */
export function ItemRequests(Items: readonly BulkItem[], Drafts: ItemsDraft): ItemRequest[] {
  const Out: ItemRequest[] = [];
  for (const Item of Items) {
    const Draft = Drafts.get(Item.Key);
    if (!Draft) continue;
    for (const Instance of Item.Instances) {
      const Request = RequestFor(Item, Instance, Draft);
      if (Request) Out.push(Request);
    }
  }
  return Out;
}

export interface LostItem {
  UUID: string;
  ClientName: string;
  Title: string;
}

/**
 * What was to be monitored but is not there to be marked any more: unplugged, or
 * its client went offline, after it was asked for.
 */
export function LostItems(
  Before: readonly BulkItem[],
  After: readonly BulkItem[],
  Drafts: ItemsDraft
): LostItem[] {
  const Now = new Map(
    After.map((Item) => [Item.Key, new Set(Item.Instances.map((Instance) => Instance.UUID))])
  );
  const Lost = new Map<string, LostItem>();
  for (const Item of Before) {
    const Draft = Drafts.get(Item.Key);
    if (!Draft) continue;
    for (const Instance of Item.Instances) {
      const { UUID, ClientName } = Instance;
      if (Now.get(Item.Key)?.has(UUID)) continue;
      if (RequestFor(Item, Instance, Draft)?.Action !== 'mark') continue;
      Lost.set(`${Item.Key} ${UUID}`, { UUID, ClientName, Title: Item.Title });
    }
  }
  return [...Lost.values()];
}

/** The first problem among the drafts, or null when they can be saved. */
export function ItemsError(
  Items: readonly BulkItem[],
  Drafts: ItemsDraft
): { Item: BulkItem; Error: string } | null {
  for (const Item of Items) {
    const Draft = Drafts.get(Item.Key);
    if (!Draft) continue;
    for (const Field of Item.Fields) {
      const Error = ConditionError(Item, Field, Draft);
      if (Error) return { Item, Error };
    }
  }
  return null;
}
