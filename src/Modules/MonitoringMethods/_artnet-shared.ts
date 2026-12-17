// Shared Art-Net plumbing for the artnet-* monitoring methods: the ONE
// process-wide UDP socket on port 6454, plus the packet codecs
// (./_artnet-packets), re-exported here.
//
// Why one socket: Art-Net fixes both source and destination port at 0x1936
// (6454) for every packet, and nodes send their ArtPollReply to port 6454 of the
// controller that polled them. Every Art-Net check therefore has to share a
// single socket bound to 6454 (with SO_REUSEADDR so a lighting console or
// DMX-Workshop on the same host can bind it too). That socket:
//
//   - RECEIVES and dispatches by OpCode:
//       ArtDmx       (OpDmx 0x5000)       -> latest state per (universe, source IP),
//                                            only for universes a check observes.
//       ArtPollReply (OpPollReply 0x2100) -> latest reply per (source IP, BindIndex),
//                                            and handed to any poll in flight.
//       ArtTimeCode  (OpTimeCode 0x9700)  -> latest value per (source IP, StreamId),
//                                            only while a timecode check is watching.
//     Everything else (ArtPoll from consoles, ArtSync, RDM, etc.) is ignored.
//   - SENDS ArtPoll (OpPoll 0x2000), so the node's reply comes back to 6454
//     (the socket that is already listening) rather than to an ephemeral port a
//     spec-following node would never answer.
//
// Because the socket is bound to the wildcard address, the kernel delivers
// broadcast and unicast arriving on ANY interface, including VLAN NICs that
// appear at runtime; there are no multicast memberships to reconcile (contrast
// sACN). One caveat: when another process on this host has also bound 6454,
// broadcast reaches both sockets but the kernel hands each UNICAST datagram to
// only one of them, so a unicast ArtPollReply can be swallowed by the other
// application. That is inherent to sharing a UDP port and is called out in the
// node check's Info text.
//
// The receiver is fully lazy (nothing binds until the first check asks), so
// importing this module has no side effects.
import dgram from 'dgram';
import { CreateLogger } from '../Logger';
import { ARTNET_PORT, MONITORING_INTEREST_TTL_MS } from '../Config/constants';
import { AddressesEqual, NormalizeAddress, OpenReceiverSocket } from './_udp-receiver-shared';
import {
  ARTNET_PACKET_IDENTIFIER,
  OP_POLL,
  OP_POLL_REPLY,
  OP_DMX,
  OP_TIMECODE,
  PROTOCOL_VERSION,
  MIN_UNIVERSE,
  MAX_UNIVERSE,
  ReadOpCode,
  DMX_OFFSET_SUBUNI,
  DMX_OFFSET_NET,
  DMX_MIN_LENGTH,
  ParseArtnetPacket,
  BuildArtPoll,
  STYLE_CODES,
  PortAddress,
  ParseArtPollReply,
  TIMECODE_TYPES,
  ParseArtTimeCode,
  FormatTimecode,
  type ArtnetSource,
  type ArtPollReplyPort,
  type ArtPollReply,
  type ArtTimecodePacket,
} from './_artnet-packets';

const Logger = CreateLogger('Art-Net');

// --- Packet codecs (./_artnet-packets) -----------------------------------------

export {
  ARTNET_PACKET_IDENTIFIER,
  OP_POLL,
  OP_POLL_REPLY,
  OP_DMX,
  OP_TIMECODE,
  PROTOCOL_VERSION,
  MIN_UNIVERSE,
  MAX_UNIVERSE,
  ReadOpCode,
  ParseArtnetPacket,
  BuildArtPoll,
  STYLE_CODES,
  PortAddress,
  ParseArtPollReply,
  TIMECODE_TYPES,
  ParseArtTimeCode,
  FormatTimecode,
};
export type { ArtnetSource, ArtPollReplyPort, ArtPollReply, ArtTimecodePacket };

// --- Addresses ---------------------------------------------------------------

export { NormalizeAddress, AddressesEqual };

// --- The receiver ------------------------------------------------------------

// Drop a universe / stop caching timecode once unwatched this long. Must outlast
// the longest check interval (see MONITORING_INTEREST_TTL_MS).
const INTEREST_TTL_MS = MONITORING_INTEREST_TTL_MS;
const SOURCE_RETENTION_MS = 60000; // forget a source unheard-from this long
const SWEEP_INTERVAL_MS = 30000;
const RETRY_COOLDOWN_MS = 15000; // after a bind failure, wait before retrying
// Caps on per-source caches so a flood of spoofed source addresses cannot grow
// memory without bound between sweeps. Real rigs are far below these.
const MAX_POLL_REPLY_SOURCES = 512;
const MAX_TIMECODE_SOURCES = 256;

export interface ArtTimecodeSource extends ArtTimecodePacket {
  LastSeenAt: number;
  // When the time value last differed from the previous packet. Starts at the
  // first packet, so a stream that has never moved stalls from first sight.
  LastChangedAt: number;
  FirstSeenAt: number;
  PacketCount: number;
}

interface UniverseEntry {
  Universe: number;
  LastInterestAt: number;
  Sources: Map<string, ArtnetSource>;
}

export interface ArtnetSnapshot {
  Ready: boolean;
  Error: string | null;
  Sources: ArtnetSource[];
}

export interface ArtTimecodeSnapshot {
  Ready: boolean;
  Error: string | null;
  Sources: ArtTimecodeSource[];
}

export type PollOutcome =
  | { Ok: true; SentAt: number; FirstReplyAt: number; Replies: ArtPollReply[] }
  | { Ok: false; Error: string };

// After the first reply of a poll arrives, keep listening this long for the
// other BindIndex replies of a node with more than four ports; each new reply
// restarts the window. Bound devices send their replies as a burst.
export const POLL_SETTLE_MS = 300;
// A second poll of the same IP inside this window reuses the last outcome rather
// than putting another ArtPoll on the wire (e.g. the editor's test button racing
// the scheduled run). Well inside the spec's 2.5–3 s controller poll cadence.
export const POLL_MIN_GAP_MS = 1000;

function ReplyMatches(Reply: ArtPollReply, Address: string): boolean {
  // A node with several IPs can answer from one and report another, so accept
  // either the datagram source or the IP the node reports in the packet.
  return Reply.Address === Address || NormalizeAddress(Reply.ReportedIp) === Address;
}

class ArtnetReceiverImpl {
  private Universes = new Map<number, UniverseEntry>();
  // Latest ArtPollReply per source IP, then per BindIndex.
  private PollReplies = new Map<string, Map<number, ArtPollReply>>();
  private Timecodes = new Map<string, ArtTimecodeSource>();
  private TimecodeInterestAt = 0;
  private ReplyListeners = new Set<(Reply: ArtPollReply) => void>();
  private InFlightPolls = new Map<string, Promise<PollOutcome>>();
  private RecentPolls = new Map<string, { At: number; Outcome: PollOutcome }>();
  private ReadyWaiters: Array<(Ready: boolean) => void> = [];
  private Socket: dgram.Socket | null = null;
  private State: 'idle' | 'binding' | 'ready' | 'failed' = 'idle';
  private LastError: string | null = null;
  private LastFailAt = 0;
  private SweepTimer: NodeJS.Timeout | null = null;

  // Register interest in a universe: start the socket if needed and remember that
  // a check is watching it. No multicast join is required for Art-Net.
  Observe(Universe: number): void {
    if (!Number.isInteger(Universe) || Universe < MIN_UNIVERSE || Universe > MAX_UNIVERSE) return;
    this.EnsureStarted();
    let Entry = this.Universes.get(Universe);
    if (!Entry) {
      Entry = {
        Universe,
        LastInterestAt: Date.now(),
        Sources: new Map(),
      };
      this.Universes.set(Universe, Entry);
    }
    Entry.LastInterestAt = Date.now();
  }

  // Read the current cache for a universe. Does not start the socket; callers
  // are expected to Observe() first.
  Snapshot(Universe: number): ArtnetSnapshot {
    const Entry = this.Universes.get(Universe);
    return {
      Ready: this.State === 'ready',
      Error: this.ListenerError(),
      Sources: Entry ? Array.from(Entry.Sources.values()) : [],
    };
  }

  // Register interest in ArtTimeCode. Timecode is only cached while a check has
  // asked within INTEREST_TTL_MS, so a rig with no timecode checks never stores it.
  ObserveTimecode(): void {
    this.EnsureStarted();
    this.TimecodeInterestAt = Date.now();
  }

  TimecodeSnapshot(): ArtTimecodeSnapshot {
    return {
      Ready: this.State === 'ready',
      Error: this.ListenerError(),
      Sources: Array.from(this.Timecodes.values()).map((S) => ({ ...S })),
    };
  }

  // Every cached ArtPollReply (all BindIndexes) from a node, oldest bind first.
  LatestReplies(Address: string): ArtPollReply[] {
    const Entry = this.PollReplies.get(NormalizeAddress(Address));
    return Entry ? Array.from(Entry.values()).sort((A, B) => A.BindIndex - B.BindIndex) : [];
  }

  ListenerError(): string | null {
    return this.State === 'failed' ? this.LastError : null;
  }

  // Resolve true once the socket is listening, false on a bind failure or when
  // TimeoutMs elapses first.
  WhenReady(TimeoutMs: number): Promise<boolean> {
    this.EnsureStarted();
    if (this.State === 'ready') return Promise.resolve(true);
    if (this.State !== 'binding') return Promise.resolve(false);
    return new Promise((Resolve) => {
      let Settled = false;
      const Waiter = (Ready: boolean): void => {
        if (Settled) return;
        Settled = true;
        clearTimeout(Timer);
        Resolve(Ready);
      };
      const Timer = setTimeout(
        () => {
          this.ReadyWaiters = this.ReadyWaiters.filter((W) => W !== Waiter);
          Waiter(false);
        },
        Math.max(0, TimeoutMs)
      );
      this.ReadyWaiters.push(Waiter);
    });
  }

  // Send a datagram from the shared 6454 socket.
  Send(Msg: Buffer, Address: string, Port: number = ARTNET_PORT): Promise<void> {
    const Sock = this.Socket;
    if (!Sock || this.State !== 'ready') {
      return Promise.reject(new Error('Art-Net socket is not ready'));
    }
    return new Promise((Resolve, Reject) => {
      try {
        Sock.send(Msg, Port, Address, (Err) => (Err ? Reject(Err) : Resolve()));
      } catch (Err) {
        Reject(Err instanceof Error ? Err : new Error(String(Err)));
      }
    });
  }

  // Unicast an ArtPoll to one node and collect its ArtPollReply(s). Concurrent
  // polls of the same IP share one ArtPoll, and a poll within POLL_MIN_GAP_MS of
  // the last completed one reuses its outcome, so several checks on one node
  // never multiply the traffic.
  PollNode(
    Address: string,
    TimeoutMs: number,
    SettleMs: number = POLL_SETTLE_MS
  ): Promise<PollOutcome> {
    const Key = NormalizeAddress(Address);
    const InFlight = this.InFlightPolls.get(Key);
    if (InFlight) return InFlight;
    const Recent = this.RecentPolls.get(Key);
    if (Recent && Date.now() - Recent.At < POLL_MIN_GAP_MS) return Promise.resolve(Recent.Outcome);

    const Pending = this.DoPoll(Key, TimeoutMs, SettleMs).then((Outcome) => {
      this.InFlightPolls.delete(Key);
      this.RecentPolls.set(Key, { At: Date.now(), Outcome });
      return Outcome;
    });
    this.InFlightPolls.set(Key, Pending);
    return Pending;
  }

  private async DoPoll(Address: string, TimeoutMs: number, SettleMs: number): Promise<PollOutcome> {
    const Deadline = Date.now() + TimeoutMs;
    const Ready = await this.WhenReady(TimeoutMs);
    if (!Ready) {
      const Err = this.ListenerError();
      return {
        Ok: false,
        Error: Err ? `Art-Net listener error: ${Err}` : 'Art-Net listener starting...',
      };
    }

    return new Promise<PollOutcome>((Resolve) => {
      const Replies = new Map<number, ArtPollReply>();
      let FirstReplyAt: number | null = null;
      let SettleTimer: NodeJS.Timeout | null = null;
      let Done = false;
      // Taken before the send so a reply racing the send callback still counts.
      const SentAt = Date.now();

      const Finish = (SendError?: string): void => {
        if (Done) return;
        Done = true;
        this.ReplyListeners.delete(Listener);
        clearTimeout(DeadlineTimer);
        if (SettleTimer) clearTimeout(SettleTimer);
        if (SendError) Resolve({ Ok: false, Error: SendError });
        else if (FirstReplyAt == null) {
          Resolve({ Ok: false, Error: `No ArtPollReply from ${Address} within ${TimeoutMs} ms` });
        } else {
          Resolve({
            Ok: true,
            SentAt,
            FirstReplyAt,
            Replies: Array.from(Replies.values()).sort((A, B) => A.BindIndex - B.BindIndex),
          });
        }
      };

      // Any reply from the node after our ArtPoll went out counts, including one
      // provoked by another controller's poll, since it equally proves the node
      // is alive now. Replies heard BEFORE the poll never do.
      const Listener = (Reply: ArtPollReply): void => {
        if (Reply.ReceivedAt < SentAt || !ReplyMatches(Reply, Address)) return;
        Replies.set(Reply.BindIndex, Reply);
        if (FirstReplyAt == null) FirstReplyAt = Reply.ReceivedAt;
        if (SettleTimer) clearTimeout(SettleTimer);
        SettleTimer = setTimeout(
          () => Finish(),
          Math.min(SettleMs, Math.max(0, Deadline - Date.now()))
        );
      };

      const DeadlineTimer = setTimeout(() => Finish(), Math.max(0, Deadline - Date.now()));
      this.ReplyListeners.add(Listener);
      this.Send(BuildArtPoll(), Address).catch((Err: unknown) => {
        Finish(`Failed to send ArtPoll: ${Err instanceof Error ? Err.message : String(Err)}`);
      });
    });
  }

  // Feed one datagram through the dispatcher. The socket's message handler calls
  // this; tests call it directly with crafted packets.
  Ingest(Msg: Buffer, FromAddress: string): void {
    const OpCode = ReadOpCode(Msg);
    if (OpCode === OP_DMX) this.IngestDmx(Msg, FromAddress);
    else if (OpCode === OP_POLL_REPLY) this.IngestPollReply(Msg, FromAddress);
    else if (OpCode === OP_TIMECODE) this.IngestTimecode(Msg, FromAddress);
  }

  private IngestDmx(Msg: Buffer, FromAddress: string): void {
    // A busy network carries DMX for many universes nothing here watches, up to
    // 44 packets a second each: read the universe from its two header bytes and
    // drop those before parsing and normalising anything.
    if (Msg.length >= DMX_MIN_LENGTH) {
      const Universe = ((Msg[DMX_OFFSET_NET]! & 0x7f) << 8) | Msg[DMX_OFFSET_SUBUNI]!;
      if (!this.Universes.has(Universe)) return;
    }
    const Parsed = ParseArtnetPacket(Msg, FromAddress);
    if (!Parsed) return;
    // Ignore universes nothing is watching.
    const Entry = this.Universes.get(Parsed.Universe);
    if (!Entry) return;
    Entry.Sources.set(Parsed.Address, Parsed);
  }

  private IngestPollReply(Msg: Buffer, FromAddress: string): void {
    const Reply = ParseArtPollReply(Msg, FromAddress);
    if (!Reply) return;
    let Entry = this.PollReplies.get(Reply.Address);
    if (!Entry && this.PollReplies.size < MAX_POLL_REPLY_SOURCES) {
      Entry = new Map();
      this.PollReplies.set(Reply.Address, Entry);
    }
    if (Entry) Entry.set(Reply.BindIndex, Reply);
    // Copy first: a listener finishing its poll removes itself mid-iteration.
    for (const Listener of Array.from(this.ReplyListeners)) Listener(Reply);
  }

  private IngestTimecode(Msg: Buffer, FromAddress: string): void {
    const Now = Date.now();
    if (!this.TimecodeInterestAt || Now - this.TimecodeInterestAt > INTEREST_TTL_MS) return;
    const Packet = ParseArtTimeCode(Msg, FromAddress);
    if (!Packet) return;
    const Key = `${Packet.Address}#${Packet.StreamId}`;
    const Prev = this.Timecodes.get(Key);
    if (!Prev && this.Timecodes.size >= MAX_TIMECODE_SOURCES) return;
    const Changed =
      !Prev ||
      Prev.Hours !== Packet.Hours ||
      Prev.Minutes !== Packet.Minutes ||
      Prev.Seconds !== Packet.Seconds ||
      Prev.Frames !== Packet.Frames;
    this.Timecodes.set(Key, {
      ...Packet,
      LastSeenAt: Now,
      LastChangedAt: Prev && !Changed ? Prev.LastChangedAt : Now,
      FirstSeenAt: Prev ? Prev.FirstSeenAt : Now,
      PacketCount: (Prev ? Prev.PacketCount : 0) + 1,
    });
  }

  private EnsureStarted(): void {
    if (this.State === 'ready' || this.State === 'binding') return;
    if (this.State === 'failed' && Date.now() - this.LastFailAt < RETRY_COOLDOWN_MS) return;

    this.State = 'binding';
    this.LastError = null;

    const Opened = OpenReceiverSocket(ARTNET_PORT, {
      Adopt: (Sock) => {
        this.Socket = Sock;
      },
      Owns: (Sock) => this.Socket === Sock,
      OnMessage: (Msg: Buffer, RInfo: dgram.RemoteInfo) =>
        this.Ingest(Msg, RInfo && RInfo.address ? RInfo.address : ''),
      OnListening: () => {
        this.State = 'ready';
        Logger.log(`Art-Net receiver listening on udp/${ARTNET_PORT}`);
        this.FlushReadyWaiters(true);
      },
      OnFail: (Err) => this.Fail(Err),
    });
    if (!Opened) return;

    this.EnsureSweep();
  }

  private FlushReadyWaiters(Ready: boolean): void {
    const Waiters = this.ReadyWaiters;
    this.ReadyWaiters = [];
    for (const Waiter of Waiters) Waiter(Ready);
  }

  private Fail(Err: unknown): void {
    this.LastError = Err && (Err as Error).message ? (Err as Error).message : String(Err);
    this.LastFailAt = Date.now();
    this.State = 'failed';
    this.Socket = null;
    Logger.warn(`Art-Net receiver unavailable: ${this.LastError}`);
    this.FlushReadyWaiters(false);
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
        this.Universes.delete(Universe);
        continue;
      }
      for (const [Addr, Src] of Entry.Sources) {
        if (Now - Src.LastSeenAt > SOURCE_RETENTION_MS) Entry.Sources.delete(Addr);
      }
    }
    for (const [Addr, Binds] of this.PollReplies) {
      for (const [Index, Reply] of Binds) {
        if (Now - Reply.ReceivedAt > SOURCE_RETENTION_MS) Binds.delete(Index);
      }
      if (!Binds.size) this.PollReplies.delete(Addr);
    }
    for (const [Addr, Last] of this.RecentPolls) {
      if (Now - Last.At > POLL_MIN_GAP_MS) this.RecentPolls.delete(Addr);
    }
    if (Now - this.TimecodeInterestAt > INTEREST_TTL_MS) this.Timecodes.clear();
    for (const [Key, Src] of this.Timecodes) {
      if (Now - Src.LastSeenAt > SOURCE_RETENTION_MS) this.Timecodes.delete(Key);
    }
  }

  // Test-only teardown so a suite can bind/unbind deterministically.
  Stop(): void {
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
    this.PollReplies.clear();
    this.Timecodes.clear();
    this.TimecodeInterestAt = 0;
    this.InFlightPolls.clear();
    this.RecentPolls.clear();
    this.FlushReadyWaiters(false);
  }
}

export const ArtnetReceiver = new ArtnetReceiverImpl();
export type ArtnetReceiverType = ArtnetReceiverImpl;
