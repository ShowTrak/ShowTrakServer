// Shared plumbing for the monitoring methods that query a device over UDP from
// one ephemeral, connected socket per probe (x32-console, and powersoft-amp's
// probe and actions). The UDP counterpart of RunTcpSession in ./_tcp-session:
// settle exactly once; bound the whole exchange with one absolute deadline;
// clear that deadline and the resend timer and close the socket the moment it
// settles; and turn a synchronous createSocket() or connect() throw into a
// result, not an exception. A method supplies what to send once connected, how
// to read a datagram, and what each way of ending means for its result.
import dgram from 'dgram';
import net from 'net';
import { ErrorMessage } from './_tcp-session';

export interface UdpProbeSession<R> {
  readonly Socket: dgram.Socket;
  readonly Settled: boolean;
  /** Settle with Result. The first call wins; later calls are ignored. */
  Finish(Result: R): void;
  /** Send one datagram to the connected peer. Ignored once settled. */
  Send(Datagram: Buffer): void;
  /** Run Resend every IntervalMs until the exchange settles. */
  StartResending(Resend: () => void, IntervalMs: number): void;
}

export interface UdpProbeSpec<R> {
  Address: string;
  Port: number;
  /** Absolute cap on the whole exchange in ms. */
  DeadlineMs: number;
  /** The socket is connected: send the first requests. */
  OnConnect(Session: UdpProbeSession<R>): void;
  /** A datagram arrived before the exchange settled. */
  OnMessage(Datagram: Buffer, Session: UdpProbeSession<R>): void;
  /** The deadline passed before the exchange settled. */
  OnDeadline(): R;
  /** A socket error event, by whatever path it arrives. */
  OnSocketError(Err: NodeJS.ErrnoException): R;
  /** createSocket() or connect() threw synchronously. */
  OnThrow(Message: string): R;
}

export function RunUdpProbe<R>(Spec: UdpProbeSpec<R>): Promise<R> {
  return new Promise<R>((Resolve) => {
    let Settled = false;
    let Socket: dgram.Socket | null = null;
    let ResendTimer: ReturnType<typeof setInterval> | null = null;
    let DeadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const Finish = (Result: R): void => {
      if (Settled) return;
      Settled = true;
      if (ResendTimer) clearInterval(ResendTimer);
      if (DeadlineTimer) clearTimeout(DeadlineTimer);
      try {
        Socket?.close();
      } catch {
        // already closed
      }
      Resolve(Result);
    };

    try {
      Socket = dgram.createSocket(net.isIPv6(Spec.Address) ? 'udp6' : 'udp4');
    } catch (Err) {
      Finish(Spec.OnThrow(ErrorMessage(Err)));
      return;
    }
    const Sock = Socket;

    const Session: UdpProbeSession<R> = {
      Socket: Sock,
      get Settled() {
        return Settled;
      },
      Finish,
      Send(Datagram: Buffer): void {
        if (Settled) return;
        try {
          Sock.send(Datagram);
        } catch {
          // A send on a socket that errored is reported by the 'error' handler.
        }
      },
      StartResending(Resend: () => void, IntervalMs: number): void {
        ResendTimer = setInterval(Resend, IntervalMs);
      },
    };

    Sock.on('error', (Err: NodeJS.ErrnoException) => Finish(Spec.OnSocketError(Err)));

    Sock.on('message', (Buf: Buffer) => {
      if (Settled) return;
      Spec.OnMessage(Buf, Session);
    });

    DeadlineTimer = setTimeout(() => Finish(Spec.OnDeadline()), Spec.DeadlineMs);

    try {
      // Connecting a UDP socket fixes the peer, so stray datagrams from other
      // hosts are dropped by the kernel and an ICMP unreachable is reported.
      Sock.connect(Spec.Port, Spec.Address, () => Spec.OnConnect(Session));
    } catch (Err) {
      Finish(Spec.OnThrow(ErrorMessage(Err)));
    }
  });
}
