// The process-wide UDP listener for the OSC methods whose device sends its
// replies to a FIXED port on this computer rather than to the port a query came
// from (digico-console: the DiGiCo Pad interface; dbaudio-ds100: the DS100's
// reply port). Each method keeps one receiver: one socket per listen port,
// shared by every check of that method, with queries sent from that same
// socket and replies handed to the probes subscribed to the sender's IP. Only
// a probe keeps a port alive: a sweep closes a port nobody has probed within
// MONITORING_INTEREST_TTL_MS. Also here: the IPv4 lookup that receiver needs,
// the settle-once probe skeleton both methods run on it, and the one-shot send
// their actions use.
import dgram from 'dgram';
import dns from 'dns';
import net from 'net';
import { ParseOscPacket, type OscMessage } from './_osc-shared';
import { ErrorMessage } from './_tcp-session';
import { MONITORING_INTEREST_TTL_MS } from '../Config/constants';
import { ElapsedSince } from './_elapsed';

const SWEEP_INTERVAL_MS = 30000;
const RETRY_COOLDOWN_MS = 5000;

export function NormalizeAddress(Address: unknown): string {
  return String(Address == null ? '' : Address)
    .trim()
    .replace(/^::ffff:/i, '')
    .toLowerCase();
}

// The device's address as the receiver will see it as a source. The shared
// listener is udp4, so an IPv6 device could never be reached or answered:
// Ipv6Error is the reason given for one.
export async function ResolveIpv4(
  Address: string,
  BudgetMs: number,
  Ipv6Error: string
): Promise<string> {
  if (net.isIP(Address) === 6) throw new Error(Ipv6Error);
  if (net.isIP(Address)) return NormalizeAddress(Address);
  const Lookup = dns.promises.lookup(Address, { family: 4 }).then((R) => R.address);
  const Timer = new Promise<never>((_, Reject) =>
    setTimeout(
      () => Reject(new Error(`DNS lookup timed out after ${BudgetMs}ms`)),
      BudgetMs
    ).unref()
  );
  return NormalizeAddress(await Promise.race([Lookup, Timer]));
}

// --- Receiver ---------------------------------------------------------------------

type Handler = (Msg: OscMessage) => void;

interface PortListener {
  Port: number;
  Socket: dgram.Socket | null;
  State: 'binding' | 'ready' | 'failed';
  LastError: string | null;
  LastFailAt: number;
  LastInterestAt: number;
  // Waiters for the bind to finish.
  Ready: Array<(Error: string | null) => void>;
  // Probe handlers keyed by the device's source IP.
  Handlers: Map<string, Set<Handler>>;
}

export interface OscReplyReceiverOptions {
  // Whether the listen socket is created with reuseAddr.
  ReuseAddr: boolean;
  // The reason recorded when the socket errors; the error's own message when
  // omitted.
  DescribeError?(Err: NodeJS.ErrnoException, Port: number): string;
}

export class OscReplyReceiver {
  private Ports = new Map<number, PortListener>();
  private SweepTimer: NodeJS.Timeout | null = null;

  constructor(private readonly Options: OscReplyReceiverOptions) {}

  /**
   * Register interest in a reply port and wait for its socket. Resolves to the
   * socket, or to the reason it cannot listen.
   */
  Acquire(Port: number): Promise<{ Socket: dgram.Socket } | { Error: string }> {
    let Listener = this.Ports.get(Port);
    if (!Listener) {
      Listener = {
        Port,
        Socket: null,
        State: 'failed',
        LastError: null,
        LastFailAt: 0,
        LastInterestAt: Date.now(),
        Ready: [],
        Handlers: new Map(),
      };
      this.Ports.set(Port, Listener);
    }
    Listener.LastInterestAt = Date.now();
    this.EnsureSweep();
    const L = Listener;
    if (L.State === 'ready' && L.Socket) return Promise.resolve({ Socket: L.Socket });
    if (L.State === 'failed' && L.LastFailAt && ElapsedSince(L.LastFailAt) < RETRY_COOLDOWN_MS) {
      return Promise.resolve({ Error: L.LastError || 'listen failed' });
    }
    return new Promise((Resolve) => {
      L.Ready.push((Err) =>
        Resolve(Err || !L.Socket ? { Error: Err || 'listen failed' } : { Socket: L.Socket })
      );
      if (L.State !== 'binding') this.Bind(L);
    });
  }

  /** Acquire, settling as 'timed out' once Remaining() (read after) has passed. */
  AcquireWithin(
    Port: number,
    Remaining: () => number
  ): Promise<{ Socket: dgram.Socket } | { Error: string }> {
    return Promise.race([
      this.Acquire(Port),
      new Promise<{ Error: string }>((Resolve) =>
        setTimeout(() => Resolve({ Error: 'timed out' }), Remaining()).unref()
      ),
    ]);
  }

  Subscribe(Port: number, Source: string, H: Handler): () => void {
    const Listener = this.Ports.get(Port);
    if (!Listener) return () => {};
    let Set_ = Listener.Handlers.get(Source);
    if (!Set_) {
      Set_ = new Set();
      Listener.Handlers.set(Source, Set_);
    }
    Set_.add(H);
    return () => {
      const Current = Listener.Handlers.get(Source);
      if (!Current) return;
      Current.delete(H);
      if (!Current.size) Listener.Handlers.delete(Source);
    };
  }

  private Bind(Listener: PortListener): void {
    Listener.State = 'binding';
    Listener.LastError = null;
    const Settle = (Err: string | null): void => {
      const Waiters = Listener.Ready;
      Listener.Ready = [];
      for (const W of Waiters) W(Err);
    };
    let Sock: dgram.Socket;
    try {
      Sock = dgram.createSocket({ type: 'udp4', reuseAddr: this.Options.ReuseAddr });
    } catch (Err) {
      this.Fail(Listener, ErrorMessage(Err));
      Settle(Listener.LastError);
      return;
    }
    Listener.Socket = Sock;
    Sock.on('error', (Err: NodeJS.ErrnoException) => {
      if (Listener.Socket === Sock) {
        this.Fail(
          Listener,
          this.Options.DescribeError
            ? this.Options.DescribeError(Err, Listener.Port)
            : ErrorMessage(Err)
        );
        Settle(Listener.LastError);
      }
      try {
        Sock.close();
      } catch {
        // already closing
      }
    });
    Sock.on('message', (Buf: Buffer, RInfo: dgram.RemoteInfo) => {
      const Handlers = Listener.Handlers.get(NormalizeAddress(RInfo && RInfo.address));
      if (!Handlers || !Handlers.size) return;
      for (const Msg of ParseOscPacket(Buf)) for (const H of Handlers) H(Msg);
    });
    Sock.on('listening', () => {
      if (Listener.Socket !== Sock) return;
      Listener.State = 'ready';
      Settle(null);
    });
    try {
      Sock.bind(Listener.Port);
      Sock.unref();
    } catch (Err) {
      this.Fail(Listener, ErrorMessage(Err));
      Settle(Listener.LastError);
    }
  }

  private Fail(Listener: PortListener, Message: string): void {
    Listener.LastError = Message;
    Listener.LastFailAt = Date.now();
    Listener.State = 'failed';
    Listener.Socket = null;
  }

  private EnsureSweep(): void {
    if (this.SweepTimer) return;
    this.SweepTimer = setInterval(() => this.Sweep(), SWEEP_INTERVAL_MS);
    if (typeof this.SweepTimer.unref === 'function') this.SweepTimer.unref();
  }

  // Close any port no probe has used within the interest TTL.
  Sweep(Now = Date.now()): void {
    for (const [Port, Listener] of this.Ports) {
      if (Now - Listener.LastInterestAt <= MONITORING_INTEREST_TTL_MS) continue;
      if (Listener.Socket) {
        try {
          Listener.Socket.close();
        } catch {
          // ignore
        }
      }
      this.Ports.delete(Port);
    }
    if (!this.Ports.size && this.SweepTimer) {
      clearInterval(this.SweepTimer);
      this.SweepTimer = null;
    }
  }

  OpenPorts(): number[] {
    return Array.from(this.Ports.keys());
  }

  // Test-only teardown.
  Stop(): void {
    if (this.SweepTimer) {
      clearInterval(this.SweepTimer);
      this.SweepTimer = null;
    }
    for (const Listener of this.Ports.values()) {
      if (Listener.Socket) {
        try {
          Listener.Socket.close();
        } catch {
          // ignore
        }
      }
    }
    this.Ports.clear();
  }
}

// --- Probe skeleton -----------------------------------------------------------------

export interface ReplyPortProbe<R> {
  readonly Settled: boolean;
  /** Settle with Outcome. The first call wins; later calls are ignored. */
  Finish(Outcome: R): void;
}

export interface ReplyPortProbeSpec<R> {
  Receiver: OscReplyReceiver;
  Port: number;
  // The device's address as ResolveIpv4 returned it.
  Source: string;
  ResendMs: number;
  // What is left of the whole-probe budget; read as the deadline is armed.
  Remaining(): number;
  // Send every query still unanswered: once at the start, then every ResendMs
  // until the probe settles.
  SendPending(): void;
  OnMessage(Msg: OscMessage, Probe: ReplyPortProbe<R>): void;
  OnDeadline(): R;
  // Runs once as the probe settles, after its own timers are cleared and
  // before it unsubscribes.
  OnSettle?(): void;
}

// One probe on an acquired reply port: subscribe to the device's replies, arm
// the deadline, send the queries and re-send them until the probe settles.
export function RunReplyPortProbe<R>(Spec: ReplyPortProbeSpec<R>): Promise<R> {
  return new Promise<R>((Resolve) => {
    let Settled = false;
    let ResendTimer: ReturnType<typeof setInterval> | null = null;
    let DeadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let Unsubscribe: () => void = () => {};

    const Probe: ReplyPortProbe<R> = {
      get Settled() {
        return Settled;
      },
      Finish(Outcome: R): void {
        if (Settled) return;
        Settled = true;
        if (ResendTimer) clearInterval(ResendTimer);
        if (DeadlineTimer) clearTimeout(DeadlineTimer);
        if (Spec.OnSettle) Spec.OnSettle();
        Unsubscribe();
        Resolve(Outcome);
      },
    };

    Unsubscribe = Spec.Receiver.Subscribe(Spec.Port, Spec.Source, (Msg) =>
      Spec.OnMessage(Msg, Probe)
    );

    DeadlineTimer = setTimeout(
      () => Probe.Finish(Spec.OnDeadline()),
      Math.max(1, Spec.Remaining())
    );

    const SendPending = (): void => {
      if (!Settled) Spec.SendPending();
    };
    SendPending();
    ResendTimer = setInterval(SendPending, Spec.ResendMs);
  });
}

// Send one packet to Port on Destination from an acquired reply-port socket,
// resolving to the send error or null. Exactly one datagram: never re-sent.
export function SendFromReplyPort(
  Socket: dgram.Socket,
  Packet: Buffer,
  Port: number,
  Destination: string
): Promise<string | null> {
  return new Promise<string | null>((Resolve) => {
    try {
      Socket.send(Packet, Port, Destination, (Err) => Resolve(Err ? ErrorMessage(Err) : null));
    } catch (Err) {
      Resolve(ErrorMessage(Err));
    }
  });
}
