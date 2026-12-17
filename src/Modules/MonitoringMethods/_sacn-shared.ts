// Shared plumbing for the sACN (ANSI E1.31 streaming DMX) monitoring methods.
//
// sACN is a *passive* protocol: transmitters continuously multicast DMX data and
// there is nothing to actively probe. Every existing monitoring method is an
// outbound probe run once per tick; sACN is the opposite, so instead of opening
// a socket per check we run ONE process-wide receiver:
//
//   - A single UDP socket bound to port 5568 (shared with SO_REUSEADDR).
//   - It joins the multicast group for each universe any check is interested in,
//     joining each universe exactly once no matter how many checks/targets watch
//     it (see SacnReceiver.Observe -> JoinUniverse, guarded by Entry.Joined).
//   - Inbound packets are parsed and the latest state per (universe, source IP)
//     is cached in memory. A check's Run() merely reads that cache.
//
// Universes whose checks stop asking about them are swept off the socket after
// INTEREST_TTL_MS so memberships don't accumulate forever. The receiver is fully
// lazy (nothing binds until the first Observe()), so importing this module (e.g.
// from the method registry) has no side effects.
import dgram from 'dgram';
import { CreateLogger } from '../Logger';
import { Manager as NetworkInterfaces, type InterfaceChange } from '../NetworkInterfaces';
import { SACN_PORT } from '../Config/constants';
import { Esc, Pill, Rows, TextRow, Row, Note, FormatLatency } from './debug';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import {
  AddressesEqual,
  NormalizeAddress,
  OpenReceiverSocket,
  ReconcileMemberships,
} from './_udp-receiver-shared';

const Logger = CreateLogger('sACN');

// E1.31 packet identifiers (see ANSI E1.31 §5).
const ACN_PACKET_IDENTIFIER = Buffer.from([
  0x41, 0x53, 0x43, 0x2d, 0x45, 0x31, 0x2e, 0x31, 0x37, 0x00, 0x00, 0x00,
]); // "ASC-E1.17\0\0\0"
const VECTOR_ROOT_E131_DATA = 0x00000004;
const VECTOR_E131_DATA_PACKET = 0x00000002;

// Byte offsets within the UDP payload for the fields we read.
const OFFSET_ACN_ID = 4;
const OFFSET_ROOT_VECTOR = 18;
const OFFSET_FRAMING_VECTOR = 40;
const OFFSET_SOURCE_NAME = 44;
const SOURCE_NAME_LENGTH = 64;
const OFFSET_PRIORITY = 108;
const OFFSET_SEQUENCE = 111;
const OFFSET_UNIVERSE = 113;
// Enough bytes to safely read through the framing-layer universe field.
const MIN_PACKET_LENGTH = OFFSET_UNIVERSE + 2;

// Valid universe range per E1.31 (0 and 64000-65535 are reserved).
export const MIN_UNIVERSE = 1;
export const MAX_UNIVERSE = 63999;
// Valid per-packet priority range per E1.31 (default 100).
export const MIN_PRIORITY = 0;
export const MAX_PRIORITY = 200;
export const DEFAULT_PRIORITY = 100;
// Default freshness window: how recently a packet must have arrived for a source
// to count as "currently transmitting". Compliant senders refresh at least once
// per second, so a few seconds tolerates a couple of dropped frames.
export const DEFAULT_GRACE_PERIOD_MS = 5000;
// How responsive the checks feel; sACN state changes fast, so poll often.
export const DEFAULT_SACN_INTERVAL_MS = 5000;

const INTEREST_TTL_MS = 120000; // drop a universe's membership if unwatched this long
const SOURCE_RETENTION_MS = 60000; // forget a source unheard-from this long
const SWEEP_INTERVAL_MS = 30000;
const RETRY_COOLDOWN_MS = 15000; // after a bind failure, wait before retrying

// The multicast group a given universe is transmitted on: 239.255.<hi>.<lo>.
export function MulticastAddressForUniverse(Universe: number): string {
  const U = Universe & 0xffff;
  return `239.255.${(U >> 8) & 0xff}.${U & 0xff}`;
}

export { NormalizeAddress };

export interface SacnSource {
  Address: string;
  Priority: number;
  SourceName: string;
  Sequence: number;
  Universe: number;
  LastSeenAt: number;
}

// Parse an inbound datagram as an E1.31 data packet. Returns null for anything
// that is not a well-formed data packet (sync packets, other protocols, runts).
export function ParseSacnPacket(Msg: Buffer, SourceAddress: string): SacnSource | null {
  if (!Buffer.isBuffer(Msg) || Msg.length < MIN_PACKET_LENGTH) return null;
  if (
    Msg.compare(
      ACN_PACKET_IDENTIFIER,
      0,
      ACN_PACKET_IDENTIFIER.length,
      OFFSET_ACN_ID,
      OFFSET_ACN_ID + ACN_PACKET_IDENTIFIER.length
    ) !== 0
  ) {
    return null;
  }
  if (Msg.readUInt32BE(OFFSET_ROOT_VECTOR) !== VECTOR_ROOT_E131_DATA) return null;
  if (Msg.readUInt32BE(OFFSET_FRAMING_VECTOR) !== VECTOR_E131_DATA_PACKET) return null;

  const Universe = Msg.readUInt16BE(OFFSET_UNIVERSE);
  if (Universe < MIN_UNIVERSE || Universe > MAX_UNIVERSE) return null;

  const RawName = Msg.toString('utf8', OFFSET_SOURCE_NAME, OFFSET_SOURCE_NAME + SOURCE_NAME_LENGTH);
  const NulIndex = RawName.indexOf('\0');
  const SourceName = (NulIndex === -1 ? RawName : RawName.slice(0, NulIndex)).trim();

  return {
    Address: NormalizeAddress(SourceAddress),
    Priority: Msg[OFFSET_PRIORITY]!, // in range: length checked >= MIN_PACKET_LENGTH above
    SourceName,
    Sequence: Msg[OFFSET_SEQUENCE]!, // in range: length checked >= MIN_PACKET_LENGTH above
    Universe,
    LastSeenAt: Date.now(),
  };
}

interface UniverseEntry {
  Universe: number;
  Group: string;
  // Interface addresses this universe's group is currently joined on. The empty
  // string is a sentinel for "the default interface" (addMembership with no IP),
  // used only when the host reports no external interfaces or every explicit
  // join failed. Tracking per-interface lets us add/drop deltas as NICs change.
  JoinedIfaces: Set<string>;
  LastInterestAt: number;
  Sources: Map<string, SacnSource>;
}

export interface SacnSnapshot {
  Ready: boolean;
  Error: string | null;
  Sources: SacnSource[];
}

// The process-wide singleton receiver.
class SacnReceiverImpl {
  private Universes = new Map<number, UniverseEntry>();
  private Socket: dgram.Socket | null = null;
  private State: 'idle' | 'binding' | 'ready' | 'failed' = 'idle';
  private LastError: string | null = null;
  private LastFailAt = 0;
  private SweepTimer: NodeJS.Timeout | null = null;
  // Unsubscribe handle for interface add/remove notifications; non-null only
  // while the socket is live.
  private IfaceUnsub: (() => void) | null = null;

  // Register interest in a universe: start the socket if needed, remember that a
  // check is watching, and join the multicast group on every interface.
  Observe(Universe: number): void {
    if (!Number.isInteger(Universe) || Universe < MIN_UNIVERSE || Universe > MAX_UNIVERSE) return;
    this.EnsureStarted();
    let Entry = this.Universes.get(Universe);
    if (!Entry) {
      Entry = {
        Universe,
        Group: MulticastAddressForUniverse(Universe),
        JoinedIfaces: new Set(),
        LastInterestAt: Date.now(),
        Sources: new Map(),
      };
      this.Universes.set(Universe, Entry);
    }
    Entry.LastInterestAt = Date.now();
    this.ReconcileEntry(Entry);
  }

  // Read the current cache for a universe. Does not start the socket; callers
  // are expected to Observe() first.
  Snapshot(Universe: number): SacnSnapshot {
    const Entry = this.Universes.get(Universe);
    return {
      Ready: this.State === 'ready',
      Error: this.State === 'failed' ? this.LastError : null,
      Sources: Entry ? Array.from(Entry.Sources.values()) : [],
    };
  }

  private EnsureStarted(): void {
    if (this.State === 'ready' || this.State === 'binding') return;
    if (this.State === 'failed' && Date.now() - this.LastFailAt < RETRY_COOLDOWN_MS) return;

    this.State = 'binding';
    this.LastError = null;

    const Opened = OpenReceiverSocket(SACN_PORT, {
      Adopt: (Sock) => {
        this.Socket = Sock;
      },
      Owns: (Sock) => this.Socket === Sock,
      OnMessage: (Msg: Buffer, RInfo: dgram.RemoteInfo) => this.HandleMessage(Msg, RInfo),
      OnListening: () => {
        this.State = 'ready';
        // Some universes may have been Observed while we were binding.
        for (const Entry of this.Universes.values()) this.ReconcileEntry(Entry);
        Logger.log(`sACN receiver listening on udp/${SACN_PORT}`);
      },
      OnFail: (Err) => this.Fail(Err),
    });
    if (!Opened) return;

    // React to NICs coming and going: re-join newly present interfaces and drop
    // removed ones so a lighting VLAN that appears after boot is still covered.
    if (!this.IfaceUnsub) {
      this.IfaceUnsub = NetworkInterfaces.OnChange((Change) => this.OnInterfacesChanged(Change));
    }

    this.EnsureSweep();
  }

  // Interface set changed: reconcile every active universe's memberships against
  // the new set of interfaces.
  private OnInterfacesChanged(Change: InterfaceChange): void {
    if (!this.Socket || this.State !== 'ready') return;
    Logger.log(
      `Reconciling sACN memberships after interface change ` +
        `(+${Change.Added.length}/-${Change.Removed.length})`
    );
    for (const Entry of this.Universes.values()) this.ReconcileEntry(Entry);
  }

  private Fail(Err: unknown): void {
    this.LastError = Err && (Err as Error).message ? (Err as Error).message : String(Err);
    this.LastFailAt = Date.now();
    this.State = 'failed';
    this.Socket = null;
    // Memberships are invalid on a dead socket; they'll be re-joined on restart.
    for (const Entry of this.Universes.values()) Entry.JoinedIfaces.clear();
    // Stop listening for interface changes until we have a live socket again.
    if (this.IfaceUnsub) {
      this.IfaceUnsub();
      this.IfaceUnsub = null;
    }
    Logger.warn(`sACN receiver unavailable: ${this.LastError}`);
  }

  // Bring a universe's multicast memberships in line with the current interface
  // set: join the group on any interface it isn't yet joined on, and drop it from
  // interfaces that have gone away. Safe to call repeatedly; it only issues the
  // deltas.
  private ReconcileEntry(Entry: UniverseEntry): void {
    if (!this.Socket || this.State !== 'ready') return;
    ReconcileMemberships(
      NetworkInterfaces.Addresses(),
      Entry.JoinedIfaces,
      (Iface) => this.TryAddMembership(Entry.Group, Iface),
      (Iface) => this.TryDropMembership(Entry.Group, Iface)
    );
  }

  private TryAddMembership(Group: string, Iface?: string): boolean {
    if (!this.Socket) return false;
    try {
      this.Socket.addMembership(Group, Iface);
      Logger.log(`Joined sACN group ${Group}${Iface ? ` on ${Iface}` : ' (default iface)'}`);
      return true;
    } catch (Err) {
      // A NIC may not support multicast, or the group may already be joined on
      // it; neither is fatal, other interfaces can still carry the traffic.
      Logger.warn(
        `Failed to join ${Group}${Iface ? ` on ${Iface}` : ''}: ${
          Err && (Err as Error).message ? (Err as Error).message : Err
        }`
      );
      return false;
    }
  }

  private TryDropMembership(Group: string, Iface?: string): void {
    if (!this.Socket) return;
    try {
      this.Socket.dropMembership(Group, Iface);
      Logger.log(`Left sACN group ${Group}${Iface ? ` on ${Iface}` : ' (default iface)'}`);
    } catch {
      // Best-effort; the membership may already be gone (e.g. the interface was
      // removed out from under us, which drops the membership automatically).
    }
  }

  private HandleMessage(Msg: Buffer, RInfo: dgram.RemoteInfo): void {
    const Parsed = ParseSacnPacket(Msg, RInfo && RInfo.address ? RInfo.address : '');
    if (!Parsed) return;
    // Ignore universes nothing is watching (unicast can arrive uninvited).
    const Entry = this.Universes.get(Parsed.Universe);
    if (!Entry) return;
    Entry.Sources.set(Parsed.Address, Parsed);
  }

  private EnsureSweep(): void {
    if (this.SweepTimer) return;
    this.SweepTimer = setInterval(() => this.Sweep(), SWEEP_INTERVAL_MS);
    // Timer must not hold the process open by itself.
    if (typeof this.SweepTimer.unref === 'function') this.SweepTimer.unref();
  }

  private Sweep(): void {
    const Now = Date.now();
    for (const [Universe, Entry] of this.Universes) {
      if (Now - Entry.LastInterestAt > INTEREST_TTL_MS) {
        this.DropUniverse(Entry);
        this.Universes.delete(Universe);
        continue;
      }
      for (const [Addr, Src] of Entry.Sources) {
        if (Now - Src.LastSeenAt > SOURCE_RETENTION_MS) Entry.Sources.delete(Addr);
      }
    }
  }

  private DropUniverse(Entry: UniverseEntry): void {
    if (!this.Socket || this.State !== 'ready' || Entry.JoinedIfaces.size === 0) return;
    for (const Ip of Array.from(Entry.JoinedIfaces)) {
      this.TryDropMembership(Entry.Group, Ip || undefined);
    }
    Entry.JoinedIfaces.clear();
  }

  // Test-only teardown so a suite can bind/unbind deterministically.
  Stop(): void {
    if (this.IfaceUnsub) {
      this.IfaceUnsub();
      this.IfaceUnsub = null;
    }
    if (this.SweepTimer) {
      clearInterval(this.SweepTimer);
      this.SweepTimer = null;
    }
    if (this.Socket) {
      try {
        this.Socket.close();
      } catch {
        // ignore
      }
    }
    this.Socket = null;
    this.State = 'idle';
    this.LastError = null;
    this.Universes.clear();
  }
}

export const SacnReceiver = new SacnReceiverImpl();

// --- Settings / Run / Debug shared by both method modules -------------------

export function BuildSacnSettings(RequirePriority: boolean): MonitoringSettingField[] {
  const Fields: MonitoringSettingField[] = [
    {
      Key: 'Universe',
      Label: 'Universe',
      Type: 'number',
      Default: 1,
      Min: MIN_UNIVERSE,
      Max: MAX_UNIVERSE,
      Required: true,
    },
  ];
  if (RequirePriority) {
    Fields.push({
      Key: 'Priority',
      Label: 'Priority',
      Type: 'number',
      Default: DEFAULT_PRIORITY,
      Min: MIN_PRIORITY,
      Max: MAX_PRIORITY,
      Required: true,
    });
  }
  Fields.push({
    Key: 'Timeout',
    Label: 'Grace period (ms)',
    Type: 'number',
    Default: DEFAULT_GRACE_PERIOD_MS,
    Min: 500,
    Max: 60000,
    Advanced: true,
  });
  return Fields;
}

interface EvaluateParams {
  Snapshot: SacnSnapshot;
  Address: string;
  Universe: number;
  Priority: number | null;
  RequirePriority: boolean;
  GracePeriodMs: number;
  Now: number;
}

// Pure decision logic, separated from the receiver so it can be unit-tested with
// a hand-built snapshot. Result semantics match MonitoringTarget.Tick:
//   Success:true                 -> online (source seen, priority OK if required)
//   Success:false + Degraded     -> amber (present but wrong source/priority)
//   Success:false                -> offline (universe not seen from anyone)
export function EvaluateSacn(P: EvaluateParams): MonitoringResult {
  const Base = {
    Universe: P.Universe,
    Address: P.Address,
    Priority: P.Priority,
    Group: MulticastAddressForUniverse(P.Universe),
  };

  if (P.Snapshot.Error) {
    return {
      Success: false,
      Error: `sACN listener error: ${P.Snapshot.Error}`,
      ...Base,
      Sources: [],
    };
  }

  const Fresh = P.Snapshot.Sources.filter((S) => P.Now - S.LastSeenAt <= P.GracePeriodMs).sort(
    (A, B) => B.LastSeenAt - A.LastSeenAt
  );
  const WithSources = { ...Base, Sources: Fresh };

  const FromTarget = Fresh.filter((S) => AddressesEqual(S.Address, P.Address));
  if (FromTarget.length) {
    const Src = FromTarget[0]!; // non-empty: length checked above
    if (P.RequirePriority && Src.Priority !== P.Priority) {
      return {
        Success: false,
        Degraded: true,
        DegradedReason: `Priority ${Src.Priority} (expected ${P.Priority})`,
        Matched: false,
        MatchedSource: Src,
        ...WithSources,
      };
    }
    return {
      Success: true,
      LatencyMs: P.Now - Src.LastSeenAt,
      Matched: true,
      MatchedSource: Src,
      ...WithSources,
    };
  }

  if (Fresh.length) {
    const Other = Fresh[0]!; // non-empty: length checked above
    return {
      Success: false,
      Degraded: true,
      DegradedReason: `Universe ${P.Universe} present from ${Other.Address}, not ${P.Address}`,
      Matched: false,
      ...WithSources,
    };
  }

  return {
    Success: false,
    Error: P.Snapshot.Ready
      ? `No sACN data for universe ${P.Universe} from ${P.Address}`
      : 'sACN listener starting...',
    Matched: false,
    ...WithSources,
  };
}

export function RunSacn(
  Target: MonitoringTargetLike,
  Opts: { RequirePriority: boolean }
): MonitoringResult {
  const Address = Target && Target.Address ? String(Target.Address).trim() : '';
  if (!Address) return { Success: false, Error: 'No source IP configured' };

  const Cfg = (Target && Target.Settings) || {};
  const Universe = Number.isFinite(Cfg.Universe) ? (Cfg.Universe as number) | 0 : 1;
  if (Universe < MIN_UNIVERSE || Universe > MAX_UNIVERSE) {
    return { Success: false, Error: `Invalid universe: ${Universe}` };
  }

  const GracePeriodMs = Number.isFinite(Cfg.Timeout)
    ? Math.max(500, (Cfg.Timeout as number) | 0)
    : DEFAULT_GRACE_PERIOD_MS;

  let Priority: number | null = null;
  if (Opts.RequirePriority) {
    Priority = Number.isFinite(Cfg.Priority) ? (Cfg.Priority as number) | 0 : DEFAULT_PRIORITY;
    if (Priority < MIN_PRIORITY || Priority > MAX_PRIORITY) {
      return { Success: false, Error: `Invalid priority: ${Priority}` };
    }
  }

  SacnReceiver.Observe(Universe);
  const Snapshot = SacnReceiver.Snapshot(Universe);

  return EvaluateSacn({
    Snapshot,
    Address,
    Universe,
    Priority,
    RequirePriority: Opts.RequirePriority,
    GracePeriodMs,
    Now: Date.now(),
  });
}

export function BuildSacnDebug(
  Result: MonitoringResult,
  Target: MonitoringTargetLike,
  Opts: { RequirePriority: boolean }
): string {
  const RequirePriority = !!Opts.RequirePriority;
  const Address = Target && Target.Address ? String(Target.Address).trim() : '';
  const Cfg = (Target && Target.Settings) || {};
  const Universe =
    Result && Number.isFinite(Result.Universe as number)
      ? (Result.Universe as number)
      : Number.isFinite(Cfg.Universe)
        ? (Cfg.Universe as number) | 0
        : 1;
  const Priority = RequirePriority
    ? Result && Number.isFinite(Result.Priority as number)
      ? (Result.Priority as number)
      : Number.isFinite(Cfg.Priority)
        ? (Cfg.Priority as number) | 0
        : DEFAULT_PRIORITY
    : null;
  const Group = MulticastAddressForUniverse(Universe);

  const Online = !!(Result && Result.Success);
  const Degraded = !!(Result && Result.Degraded);
  const StatusPill = Online
    ? Pill('success', 'Receiving')
    : Degraded
      ? Pill('warning', (Result && (Result.DegradedReason as string)) || 'Degraded')
      : Pill('danger', 'Not receiving');

  const Head = Rows([
    TextRow('Source IP', Address || '-'),
    TextRow('Universe', String(Universe)),
    TextRow('Multicast group', Group),
    RequirePriority ? TextRow('Expected priority', String(Priority)) : null,
    Row('Status', StatusPill),
    Online
      ? Row('Data age', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : Result && Result.Error
        ? TextRow('Detail', Result.Error as string)
        : null,
  ]);

  const Sources: SacnSource[] = Array.isArray(Result && Result.Sources)
    ? (Result.Sources as SacnSource[])
    : [];
  if (!Sources.length) {
    return (
      Head +
      '<div class="mt-2">' +
      Note('No sources currently transmitting this universe') +
      '</div>'
    );
  }

  const List = Sources.map((S) => {
    const IsTarget = AddressesEqual(S.Address, Address);
    const PriorityOk = !RequirePriority || S.Priority === Priority;
    const IsMatch = IsTarget && PriorityOk;
    const RowCls = IsMatch ? 'border border-success' : 'border border-transparent';
    const PriorityKind = RequirePriority
      ? S.Priority === Priority
        ? 'success'
        : 'warning'
      : 'muted';
    return (
      `<div class="bg-ghost rounded p-2 ${RowCls}">` +
      '<div class="d-flex justify-content-between align-items-center gap-2">' +
      `<span class="text-light small font-monospace text-break">${Esc(S.Address)}</span>` +
      Pill(PriorityKind, `Priority ${S.Priority}`) +
      '</div>' +
      (S.SourceName ? `<div class="text-muted small text-break">${Esc(S.SourceName)}</div>` : '') +
      '</div>'
    );
  }).join('');

  return (
    Head +
    `<div class="text-muted small mt-2 mb-1">Sources on universe ${Universe} (${Sources.length})</div>` +
    `<div class="d-grid gap-1">${List}</div>`
  );
}

// Exported for unit tests.
export const _internal = {
  ParseSacnPacket,
  MulticastAddressForUniverse,
  NormalizeAddress,
  AddressesEqual,
  EvaluateSacn,
  SacnReceiver,
};
