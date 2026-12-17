// The multicast side of the OptiTrack Motive check's frame sampling (see
// ./motive and ./_motive-natnet-session): a listener on the NatNet data port,
// joined to Motive's multicast group. The factory is swappable for tests.
import dgram from 'dgram';
import os from 'os';

export interface FrameListener {
  Close(): void;
}

export type FrameListenerFactory = (
  Options: { Group: string; Port: number },
  OnPacket: (Buf: Buffer, FromIp: string) => void,
  OnError: (Err: unknown) => void
) => FrameListener;

function LocalIPv4Addresses(): string[] {
  const Out: string[] = [];
  try {
    for (const List of Object.values(os.networkInterfaces())) {
      for (const Iface of List || []) {
        if (Iface.family === 'IPv4' && !Iface.internal) Out.push(Iface.address);
      }
    }
  } catch {
    // No interface list: fall back to the default membership below.
  }
  return Out;
}

// Bind the data port (shared, so another NatNet client on this machine keeps
// working) and join the group on every IPv4 interface, as the sACN receiver
// does: Motive's streaming interface may not be the default route.
const DefaultFrameListener: FrameListenerFactory = (Options, OnPacket, OnError) => {
  const Sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  let Closed = false;
  Sock.on('error', (Err) => {
    if (!Closed) OnError(Err);
  });
  Sock.on('message', (Buf, Rinfo) => {
    if (!Closed) OnPacket(Buf, Rinfo.address);
  });
  try {
    Sock.bind(Options.Port, () => {
      let Joined = 0;
      let LastErr: unknown = null;
      for (const Ip of LocalIPv4Addresses()) {
        try {
          Sock.addMembership(Options.Group, Ip);
          Joined++;
        } catch (Err) {
          LastErr = Err;
        }
      }
      if (!Joined) {
        try {
          Sock.addMembership(Options.Group);
          Joined++;
        } catch (Err) {
          LastErr = Err;
        }
      }
      if (!Joined && !Closed) OnError(LastErr || new Error('No interface could join the group'));
    });
  } catch (Err) {
    OnError(Err);
  }
  return {
    Close() {
      if (Closed) return;
      Closed = true;
      try {
        Sock.close();
      } catch {
        // already closed
      }
    },
  };
};

let FrameListenerImpl: FrameListenerFactory = DefaultFrameListener;

// Tests swap in a plain loopback socket: joining a multicast group depends on
// the host's routes, which a test must not.
export function SetFrameListenerFactory(Factory: FrameListenerFactory | null): void {
  FrameListenerImpl = Factory || DefaultFrameListener;
}

// Start listening for frames with the current factory.
export function OpenFrameListener(
  Options: { Group: string; Port: number },
  OnPacket: (Buf: Buffer, FromIp: string) => void,
  OnError: (Err: unknown) => void
): FrameListener {
  return FrameListenerImpl(Options, OnPacket, OnError);
}
