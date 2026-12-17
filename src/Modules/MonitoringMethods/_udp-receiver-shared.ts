// Plumbing shared by the process-wide passive UDP receivers (Art-Net, sACN,
// Ableton Link, Millumin and Green-GO): matching a datagram's sender against a
// configured address, opening the shared listening socket, waiting for it to
// come up, keeping a multicast group joined on the right interfaces, sweeping
// per-port listeners, and judging a DMX universe from the sources heard on it.
//
// Nothing here logs or keeps module state; each receiver owns its socket, its
// state machine and its log lines, and hands this module only the moving parts.
import dgram from 'dgram';
import type { MonitoringResult } from './types';

// --- Addresses -----------------------------------------------------------------

// Strip the IPv4-mapped IPv6 prefix so comparisons against a user-entered IPv4
// address work regardless of how the OS surfaced the sender address.
export function NormalizeAddress(Address: unknown): string {
  return String(Address == null ? '' : Address)
    .trim()
    .replace(/^::ffff:/i, '')
    .toLowerCase();
}

export function AddressesEqual(A: unknown, B: unknown): boolean {
  const Na = NormalizeAddress(A);
  const Nb = NormalizeAddress(B);
  return Na !== '' && Na === Nb;
}

// --- The listening socket --------------------------------------------------------

// What a receiver does with the socket OpenReceiverSocket opens for it. Plain
// functions (arrows), not methods: OnMessage is registered on the socket as is,
// so a datagram costs no extra call.
export interface ReceiverSocketHooks {
  // Record the new socket as the receiver's own, before any event can fire.
  Adopt: (Sock: dgram.Socket) => void;
  // Whether the receiver still holds this socket. A socket it has since given
  // up on must not touch its state with a late error or listening event.
  Owns: (Sock: dgram.Socket) => boolean;
  OnMessage: (Msg: Buffer, RInfo: dgram.RemoteInfo) => void;
  // The socket is listening (and still the receiver's own).
  OnListening: () => void;
  OnFail: (Err: unknown) => void;
}

// Open a UDP socket bound to Port and shared with SO_REUSEADDR, so another
// application on this host (a lighting console, a Link app) can bind the port
// too. A failed bind is reported through OnFail and the socket closed. Returns
// false only when no socket could be created at all (OnFail has run), which
// callers treat as the end of their start-up.
export function OpenReceiverSocket(Port: number, Hooks: ReceiverSocketHooks): boolean {
  let Sock: dgram.Socket;
  try {
    Sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  } catch (Err) {
    Hooks.OnFail(Err);
    return false;
  }
  Hooks.Adopt(Sock);

  Sock.on('error', (Err: Error) => {
    if (Hooks.Owns(Sock)) Hooks.OnFail(Err);
    try {
      Sock.close();
    } catch {
      // already closing
    }
  });
  Sock.on('message', Hooks.OnMessage);
  Sock.on('listening', () => {
    if (!Hooks.Owns(Sock)) return;
    Hooks.OnListening();
  });

  try {
    Sock.bind(Port);
    // Don't keep the event loop (or a test process) alive on our account.
    Sock.unref();
  } catch (Err) {
    Hooks.OnFail(Err);
    try {
      Sock.close();
    } catch {
      // ignore
    }
  }
  return true;
}

// --- Waiting for the socket ----------------------------------------------------------

// Callers waiting for a receiver's socket to start listening. Each waiter
// settles once: true when the socket comes up, false on a bind failure or a
// Stop(), or when its own timer runs out first.
export class ReadyWaiterList {
  private Waiters: Array<(Ready: boolean) => void> = [];

  // DelayMs goes to setTimeout as given.
  Wait(DelayMs: number): Promise<boolean> {
    return new Promise((Resolve) => {
      let Settled = false;
      const Waiter = (Ready: boolean): void => {
        if (Settled) return;
        Settled = true;
        clearTimeout(Timer);
        Resolve(Ready);
      };
      const Timer = setTimeout(() => {
        this.Waiters = this.Waiters.filter((W) => W !== Waiter);
        Waiter(false);
      }, DelayMs);
      this.Waiters.push(Waiter);
    });
  }

  // Settle every waiter so far with Ready.
  Flush(Ready: boolean): void {
    const Waiters = this.Waiters;
    this.Waiters = [];
    for (const Waiter of Waiters) Waiter(Ready);
  }
}

// --- Multicast memberships ---------------------------------------------------------

// Bring one multicast group's memberships in line with the interfaces it should
// be joined on: join the group on any interface it isn't yet joined on, and
// drop it from interfaces that have gone away. Joined holds the interface
// addresses the group is currently joined on; '' is the sentinel for the
// default interface (addMembership with no IP), used only when the host has no
// external interfaces to target explicitly or every explicit join failed. Safe
// to call repeatedly; it only issues the deltas.
export function ReconcileMemberships(
  Ifaces: string[],
  Joined: Set<string>,
  Join: (Iface: string | undefined) => boolean,
  Leave: (Iface: string | undefined) => void
): void {
  const Desired = new Set<string>(Ifaces.length ? Ifaces : ['']);

  // Join everything desired we aren't already on.
  for (const Ip of Desired) {
    if (Joined.has(Ip)) continue;
    if (Join(Ip || undefined)) Joined.add(Ip);
  }

  // Fall back to the default interface if we wanted specific NICs but every
  // explicit join failed (e.g. a transient state during interface bring-up).
  if (Ifaces.length && Joined.size === 0) {
    Desired.add('');
    if (Join(undefined)) Joined.add('');
  }

  // Drop memberships on interfaces that are no longer desired.
  for (const Ip of Array.from(Joined)) {
    if (Desired.has(Ip)) continue;
    Leave(Ip || undefined);
    Joined.delete(Ip);
  }
}

// --- Per-port listeners -------------------------------------------------------------

// What SweepPortListeners and ClosePortListeners need of a receiver that keeps
// one listener per UDP port (Millumin, Green-GO).
export interface PortListenerLike {
  Socket: dgram.Socket | null;
  LastInterestAt: number;
  Sources: Map<string, { LastSeenAt: number }>;
}

function CloseListenerSocket(Listener: PortListenerLike): void {
  if (Listener.Socket) {
    try {
      Listener.Socket.close();
    } catch {
      // ignore
    }
  }
}

// Close and drop the listeners nothing has asked about for longer than
// InterestTtlMs, and forget the sources each remaining listener has not heard
// from for longer than RetentionMs.
export function SweepPortListeners<L extends PortListenerLike>(
  Ports: Map<number, L>,
  Now: number,
  InterestTtlMs: number,
  RetentionMs: number
): void {
  for (const [Port, Listener] of Ports) {
    if (Now - Listener.LastInterestAt > InterestTtlMs) {
      CloseListenerSocket(Listener);
      Ports.delete(Port);
      continue;
    }
    for (const [Addr, Src] of Listener.Sources) {
      if (Now - Src.LastSeenAt > RetentionMs) Listener.Sources.delete(Addr);
    }
  }
}

// Close every listener's socket and forget them all.
export function ClosePortListeners<L extends PortListenerLike>(Ports: Map<number, L>): void {
  for (const Listener of Ports.values()) CloseListenerSocket(Listener);
  Ports.clear();
}

// --- Judging a universe -------------------------------------------------------------

// A source a universe receiver (Art-Net, sACN) has heard.
export interface HeardSource {
  Address: string;
  LastSeenAt: number;
}

export interface UniverseEvaluation<S extends HeardSource> {
  // How the messages name the protocol: 'Art-Net' or 'sACN'.
  Protocol: string;
  Snapshot: { Ready: boolean; Error: string | null; Sources: S[] };
  // The fields every result starts with.
  Base: Record<string, unknown>;
  Address: string;
  Universe: number;
  GracePeriodMs: number;
  Now: number;
  // Why the target's own source is not right after all (sACN's priority), or
  // null when it is.
  MatchProblem: ((Src: S) => string | null) | null;
}

// The verdict on one universe from the sources heard within the grace period,
// newest first: online when the target's address is among them, Degraded when
// only another source is (or MatchProblem objects to the target's), offline
// when nobody is.
export function EvaluateUniverse<S extends HeardSource>(
  P: UniverseEvaluation<S>
): MonitoringResult {
  if (P.Snapshot.Error) {
    return {
      Success: false,
      Error: `${P.Protocol} listener error: ${P.Snapshot.Error}`,
      ...P.Base,
      Sources: [],
    };
  }

  const Fresh = P.Snapshot.Sources.filter((S) => P.Now - S.LastSeenAt <= P.GracePeriodMs).sort(
    (A, B) => B.LastSeenAt - A.LastSeenAt
  );
  const WithSources = { ...P.Base, Sources: Fresh };

  const FromTarget = Fresh.filter((S) => AddressesEqual(S.Address, P.Address));
  if (FromTarget.length) {
    const Src = FromTarget[0]!; // non-empty: length checked above
    const Problem = P.MatchProblem ? P.MatchProblem(Src) : null;
    if (Problem) {
      return {
        Success: false,
        Degraded: true,
        DegradedReason: Problem,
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
      ? `No ${P.Protocol} data for universe ${P.Universe} from ${P.Address}`
      : `${P.Protocol} listener starting...`,
    Matched: false,
    ...WithSources,
  };
}
