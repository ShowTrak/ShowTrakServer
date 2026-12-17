// Shared plumbing for the Blackmagic ATEM monitoring method (atem).
//
// PROTOCOL. ATEM switchers speak a proprietary, reliable-datagram protocol on
// UDP 9910. There is no vendor spec; every wire detail here is taken from the
// open-source atem-connection library (github.com/Sofie-Automation/
// sofie-atem-connection, src/lib/atemSocketChild.ts and src/commands/**) and
// checked against the real switcher state dumps that library keeps as test
// fixtures (src/__tests__/connection/*.data: 27 dumps from Mini through
// Constellation 8K). The `atem-connection` package itself is deliberately NOT a
// dependency: it pulls in a worker-thread wrapper and the whole command set for
// the sake of reading seven commands, and distributable size matters.
//
// Packet = 12-byte header + optional payload:
//   bytes 0-1   flags (top 5 bits) | total packet length (low 11 bits)
//   bytes 2-3   session id
//   bytes 4-5   ack id            (meaningful with the AckReply flag)
//   bytes 6-7   retransmit-from   (meaningful with RetransmitRequest)
//   bytes 8-9   unused here
//   bytes 10-11 the sender's packet id (15 bits, wraps at 32768)
// Flags: 0x01 AckRequest (reliable), 0x02 NewSessionId (SYN/hello),
// 0x04 IsRetransmit, 0x08 RetransmitRequest, 0x10 AckReply.
//
// Handshake: the client sends a 20-byte hello (SYN flag); the switcher answers
// with a SYN packet whose first payload byte is a status: 0x02 accepted, 0x03
// "no free client slots" (PyATEMMax), 0x04 seen when the switcher is trying to
// recover a dropped session. The client acks the answer's packet id, after which
// the switcher switches to its own session id (taken from every later packet)
// and dumps its full state as a run of reliable packets ending in `InCm`. From
// then on it keeps sending reliable packets (state changes, and empty keepalives
// when nothing changes); each must be acked or the switcher resends it and
// eventually drops the session. atem-connection treats 5 s of silence as a lost
// session, so this does too.
//
// Payload = concatenated commands: uint16 length (including this 8-byte
// header), 2 pad bytes, 4-char ASCII name, body. Bodies are routinely padded with
// junk bytes (visible in the real dumps), so parsers read fixed offsets only.
//
// DESIGN. A full state dump runs to ~100 KB on a Constellation 8K and ATEMs
// accept only a handful of control clients, so reconnecting per probe would be
// wasteful and could lock real operators out. Instead, like _qlab-connection's
// connection manager, one persistent session is held per address:port, every
// reliable packet is acked, a cached snapshot is updated from incoming commands,
// and a sweep reaps any session no check has asked about for a few minutes.
// There is no framework teardown hook for monitoring methods, so that interest
// TTL is how a deleted or repointed check lets go of the switcher.
//
// The client is strictly read-only: it never sends a command, only the hello
// and acks. Importing this module has no side effects; nothing opens until the
// first Observe().
import dgram from 'dgram';
import net from 'net';
import { performance } from 'perf_hooks';
import { CreateLogger } from '../Logger';
import { MONITORING_INTEREST_TTL_MS } from '../Config/constants';
import {
  ApplyCommand,
  BuildAck,
  BuildHello,
  BuildSnapshotFields,
  EmptyState,
  MAX_PACKET_ID,
  PacketFlag,
  ParseInputProperties,
  ParseMeSource,
  ParsePacket,
  ParsePower,
  ParseProductIdentifier,
  ParseRecordingStatus,
  ParseStreamingStatus,
  ParseVersion,
  PsuCountFor,
  SplitCommands,
  type AtemPacket,
  type AtemSnapshot,
  type AtemState,
} from './_atem-shared-protocol';

export type {
  AtemPacket,
  AtemCommand,
  StreamingState,
  StreamingError,
  RecordingState,
  RecordingError,
  AtemInputName,
  AtemState,
  AtemSource,
  AtemPsu,
  AtemSnapshot,
} from './_atem-shared-protocol';
export {
  PacketFlag,
  ParsePacket,
  BuildHello,
  BuildAck,
  SplitCommands,
  ParseVersion,
  ParseProductIdentifier,
  ParsePower,
  ParseMeSource,
  ParseInputProperties,
  ParseStreamingStatus,
  ParseRecordingStatus,
  PsuCountFor,
  EmptyState,
  ApplyCommand,
  BuildSnapshotFields,
};

const Logger = CreateLogger('ATEM');

export const DEFAULT_ATEM_PORT = 9910;

// Hello-answer status bytes (first payload byte of the switcher's SYN reply).
const HELLO_STATUS_CLIENT = 0x01; // what a CLIENT sends; seen back only from an echo
const HELLO_STATUS_FULL = 0x03;

// Timings. Mutable only through ConfigureTimings (tests).
const DEFAULT_TIMINGS = {
  LostAfterMs: 5000, // no packet for this long → session lost (atem-connection's figure)
  HelloTimeoutMs: 1000, // no answer to a hello by now → try again
  DumpTimeoutMs: 15000, // handshake done but no InCm by now → start over
  RetryBaseMs: 1000,
  RetryMaxMs: 10000,
  // Close a session no check has asked about for this long. It must outlast the
  // longest check interval, or a slow check would reap its own session (and its
  // power-supply memory) between runs.
  InterestTtlMs: MONITORING_INTEREST_TTL_MS,
  SweepIntervalMs: 30000,
  WatchdogIntervalMs: 500,
};
type Timings = typeof DEFAULT_TIMINGS;
let T: Timings = { ...DEFAULT_TIMINGS };

// --- Session manager --------------------------------------------------------

export interface SessionParams {
  Address: string;
  Port: number;
}

type Phase = 'idle' | 'handshake' | 'established' | 'waiting';

interface Session {
  Key: string;
  Params: SessionParams;
  Socket: dgram.Socket | null;
  Phase: Phase;
  ClientSessionId: number;
  SessionId: number;
  LastRemoteId: number;
  HelloAnswerId: number;
  HelloSentAt: number;
  EstablishedAt: number;
  LastReceivedAt: number;
  HandshakeMs: number | null;
  State: AtemState;
  // Per supply: ever reported OK. Lives on the per-address session record, so
  // it survives reconnects and switcher-initiated new sessions, and is only
  // forgotten when the address is reaped.
  PsuEverOk: [boolean, boolean];
  Full: boolean;
  NotAtem: boolean;
  Refused: boolean;
  JunkSinceHello: number;
  Error: string | null;
  LastInterestAt: number;
  RetryAttempts: number;
  RetryTimer: NodeJS.Timeout | null;
  Waiters: Array<() => void>;
}

function BuildKey(P: SessionParams): string {
  return `${P.Address.toLowerCase()}|${P.Port}`;
}

function RandomClientSessionId(): number {
  // Below 0x8000: the switcher's own session ids have the high bit set.
  return 1 + Math.floor(Math.random() * 0x7ffe);
}

class AtemSessionManagerImpl {
  private Sessions = new Map<string, Session>();
  private SweepTimer: NodeJS.Timeout | null = null;
  private WatchdogTimer: NodeJS.Timeout | null = null;

  // Register interest in a switcher, opening the session if needed.
  Observe(Params: SessionParams): string {
    const Key = BuildKey(Params);
    let S = this.Sessions.get(Key);
    if (!S) {
      S = {
        Key,
        Params: { ...Params },
        Socket: null,
        Phase: 'idle',
        ClientSessionId: 0,
        SessionId: 0,
        LastRemoteId: 0,
        HelloAnswerId: -1,
        HelloSentAt: 0,
        EstablishedAt: 0,
        LastReceivedAt: 0,
        HandshakeMs: null,
        State: EmptyState(),
        PsuEverOk: [false, false],
        Full: false,
        NotAtem: false,
        Refused: false,
        JunkSinceHello: 0,
        Error: null,
        LastInterestAt: Date.now(),
        RetryAttempts: 0,
        RetryTimer: null,
        Waiters: [],
      };
      this.Sessions.set(Key, S);
    }
    S.LastInterestAt = Date.now();
    if (S.Phase === 'idle') this.Start(S);
    this.EnsureTimers();
    return Key;
  }

  Snapshot(Key: string): AtemSnapshot {
    const S = this.Sessions.get(Key);
    const State = S ? S.State : EmptyState();
    const Connected = !!S && S.Phase === 'established';
    return {
      Connected,
      Ready: Connected && State.DumpComplete,
      Full: !!S && S.Full,
      NotAtem: !!S && (S.NotAtem || (S.Phase !== 'established' && S.JunkSinceHello > 0)),
      Refused: !!S && S.Refused,
      Error: S ? S.Error : null,
      HandshakeMs: S ? S.HandshakeMs : null,
      ...BuildSnapshotFields(State, S ? S.PsuEverOk : [false, false]),
    };
  }

  // Resolve once the session is usable (or has a definite answer: full, refused,
  // not an ATEM), or after TimeoutMs, whichever is first.
  WaitReady(Key: string, TimeoutMs: number): Promise<AtemSnapshot> {
    const Settled = (): boolean => {
      const Snap = this.Snapshot(Key);
      return Snap.Ready || Snap.Full || Snap.Refused || (this.Sessions.get(Key)?.NotAtem ?? false);
    };
    if (Settled()) return Promise.resolve(this.Snapshot(Key));
    const S = this.Sessions.get(Key);
    if (!S) return Promise.resolve(this.Snapshot(Key));
    return new Promise((resolve) => {
      let Done = false;
      const Finish = (): void => {
        if (Done) return;
        Done = true;
        clearTimeout(Timer);
        const Index = S.Waiters.indexOf(Check);
        if (Index !== -1) S.Waiters.splice(Index, 1);
        resolve(this.Snapshot(Key));
      };
      const Check = (): void => {
        if (Settled()) Finish();
      };
      const Timer = setTimeout(Finish, Math.max(0, TimeoutMs));
      if (typeof Timer.unref === 'function') Timer.unref();
      S.Waiters.push(Check);
    });
  }

  private Notify(S: Session): void {
    for (const Waiter of S.Waiters.slice()) Waiter();
  }

  // Open a fresh socket and send a hello. A new socket per attempt means a new
  // local port, so the switcher never mistakes a retry for the old session.
  private Start(S: Session): void {
    this.CloseSocket(S);
    S.Phase = 'handshake';
    S.ClientSessionId = RandomClientSessionId();
    S.SessionId = S.ClientSessionId;
    S.JunkSinceHello = 0;
    S.NotAtem = false;
    S.Refused = false;
    // A switcher that was full may since have gone away; it re-asserts Full
    // within a round trip if it is still turning us away.
    S.Full = false;
    S.HelloSentAt = performance.now();

    const Family = net.isIPv6(S.Params.Address) ? 'udp6' : 'udp4';
    const Socket = dgram.createSocket(Family);
    S.Socket = Socket;
    Socket.unref(); // a forgotten session must never hold the process open
    Socket.on('message', (Msg: Buffer) => {
      if (S.Socket === Socket) this.OnPacket(S, Msg);
    });
    Socket.on('error', (Err: Error) => {
      if (S.Socket !== Socket) return;
      const Code = (Err as NodeJS.ErrnoException).code;
      if (Code === 'ECONNREFUSED') S.Refused = true;
      this.Lost(S, Err && Err.message ? Err.message : String(Err));
    });
    try {
      // connect() resolves a hostname and filters datagrams to that peer.
      // With a callback, Node hands a lookup failure to it rather than 'error'.
      const OnConnect = (Err?: Error | null): void => {
        if (S.Socket !== Socket) return;
        if (Err) {
          this.Lost(S, Err.message || String(Err));
          return;
        }
        S.HelloSentAt = performance.now();
        this.Send(S, BuildHello(S.ClientSessionId));
      };
      Socket.connect(S.Params.Port, S.Params.Address, OnConnect as () => void);
    } catch (Err) {
      this.Lost(S, Err && (Err as Error).message ? (Err as Error).message : String(Err));
    }
  }

  private Send(S: Session, Buf: Buffer): void {
    const Socket = S.Socket;
    if (!Socket) return;
    try {
      Socket.send(Buf);
    } catch {
      // A failed send surfaces through the socket's 'error' handler.
    }
  }

  private OnPacket(S: Session, Raw: Buffer): void {
    const Packet = ParsePacket(Raw);
    if (!Packet) {
      // Junk only says "not an ATEM" while we wait for a hello answer; inside a
      // live session a stray datagram is just dropped.
      if (S.Phase === 'handshake') S.JunkSinceHello += 1;
      return;
    }
    S.LastReceivedAt = performance.now();

    if (Packet.Flags & PacketFlag.NewSessionId) {
      this.OnHelloAnswer(S, Packet);
      return;
    }
    if (S.Phase !== 'established') {
      // Traffic before any hello answer: not something an ATEM does.
      S.JunkSinceHello += 1;
      return;
    }

    // The switcher moves to its own session id after the handshake; ack with
    // whichever it is using now (atem-connection does the same).
    S.SessionId = Packet.SessionId;

    if (Packet.Flags & PacketFlag.AckRequest && Packet.RemotePacketId < MAX_PACKET_ID) {
      const Distance = (Packet.RemotePacketId - S.LastRemoteId + MAX_PACKET_ID) % MAX_PACKET_ID;
      if (Distance === 1) {
        S.LastRemoteId = Packet.RemotePacketId;
        this.Send(S, BuildAck(S.SessionId, S.LastRemoteId));
        this.ApplyPayload(S, Packet.Payload);
      } else if (Distance === 0 || Distance > MAX_PACKET_ID / 2) {
        // A resend of something already taken: re-ack so the switcher stops.
        this.Send(S, BuildAck(S.SessionId, S.LastRemoteId));
      }
      // Ahead of sequence: drop it. Our ack still names the last in-order id,
      // so the switcher resends the gap and everything after it.
    }
    // RetransmitRequest asks US to resend; we never send reliable packets, so
    // there is nothing to resend and it is ignored.
  }

  private OnHelloAnswer(S: Session, Packet: AtemPacket): void {
    const Status = Packet.Payload.length ? Packet.Payload.readUInt8(0) : -1;
    if (Status === HELLO_STATUS_CLIENT) {
      // Our own hello came straight back: an echo service, not a switcher.
      S.NotAtem = true;
      S.Error = 'The device answered but is not an ATEM switcher';
      this.Notify(S);
      return;
    }
    if (Status === HELLO_STATUS_FULL) {
      S.Full = true;
      this.Lost(S, 'The switcher has no free connections (too many control clients)');
      return;
    }
    // Any other status (0x02 accepted, or a 0x04 recovery answer) starts a
    // fresh session: ack it and expect a new full dump. A hello answer arriving
    // mid-session (the switcher restarted or reset our session) lands here too.
    const WasEstablished = S.Phase === 'established';
    if (
      WasEstablished &&
      Packet.SessionId === S.ClientSessionId &&
      Packet.RemotePacketId === S.HelloAnswerId
    ) {
      // A duplicate of the answer we already took (our ack crossed it on the
      // wire): re-ack it rather than throwing away a dump in progress.
      this.Send(S, BuildAck(Packet.SessionId, Packet.RemotePacketId));
      return;
    }
    if (S.Phase === 'handshake') S.HandshakeMs = Math.max(0, performance.now() - S.HelloSentAt);
    S.Phase = 'established';
    S.EstablishedAt = performance.now();
    S.SessionId = Packet.SessionId;
    S.LastRemoteId = Packet.RemotePacketId;
    S.HelloAnswerId = Packet.RemotePacketId;
    S.State = EmptyState();
    S.Full = false;
    S.NotAtem = false;
    S.JunkSinceHello = 0;
    S.Error = null;
    this.Send(S, BuildAck(S.SessionId, Packet.RemotePacketId));
    if (WasEstablished) Logger.warn(`ATEM ${S.Key} started a new session`);
    this.Notify(S);
  }

  private ApplyPayload(S: Session, Payload: Buffer): void {
    if (!Payload.length) return; // keepalive
    const WasComplete = S.State.DumpComplete;
    for (const Cmd of SplitCommands(Payload)) ApplyCommand(S.State, Cmd);
    const Bits = S.State.PowerBits;
    if (Bits) S.PsuEverOk = [S.PsuEverOk[0] || Bits[0], S.PsuEverOk[1] || Bits[1]];
    if (!WasComplete && S.State.DumpComplete) {
      S.RetryAttempts = 0;
      this.Notify(S);
    }
  }

  // Tear the session down and schedule a fresh hello (with backoff) while a
  // check still cares about this switcher.
  private Lost(S: Session, Reason: string): void {
    const WasReady = S.Phase === 'established' && S.State.DumpComplete;
    this.CloseSocket(S);
    S.Phase = 'waiting';
    S.Error = Reason;
    if (WasReady) Logger.warn(`ATEM ${S.Params.Address}:${S.Params.Port} lost: ${Reason}`);
    this.Notify(S);
    if (S.RetryTimer) return;
    const Delay = Math.min(T.RetryMaxMs, T.RetryBaseMs * 2 ** Math.min(4, S.RetryAttempts));
    S.RetryAttempts += 1;
    S.RetryTimer = setTimeout(() => {
      S.RetryTimer = null;
      if (Date.now() - S.LastInterestAt > T.InterestTtlMs) {
        S.Phase = 'idle';
        return;
      }
      this.Start(S);
    }, Delay);
    if (typeof S.RetryTimer.unref === 'function') S.RetryTimer.unref();
  }

  private CloseSocket(S: Session): void {
    const Socket = S.Socket;
    S.Socket = null;
    if (!Socket) return;
    try {
      Socket.close();
    } catch {
      // already closed
    }
  }

  // Liveness: silence after the handshake, an unanswered hello, or a dump that
  // never finishes all mean start again.
  private Watchdog(): void {
    const Now = performance.now();
    for (const S of this.Sessions.values()) {
      if (S.Phase === 'handshake' && Now - S.HelloSentAt > T.HelloTimeoutMs) {
        this.Lost(S, 'No reply from the switcher');
      } else if (S.Phase === 'established') {
        if (Now - S.LastReceivedAt > T.LostAfterMs) {
          this.Lost(S, `No traffic from the switcher for ${Math.round(T.LostAfterMs / 1000)}s`);
        } else if (!S.State.DumpComplete && Now - S.EstablishedAt > T.DumpTimeoutMs) {
          this.Lost(S, 'The switcher did not finish sending its state');
        }
      }
    }
  }

  private Sweep(): void {
    const Now = Date.now();
    for (const [Key, S] of this.Sessions) {
      if (Now - S.LastInterestAt <= T.InterestTtlMs) continue;
      this.Dispose(S);
      this.Sessions.delete(Key);
    }
    if (!this.Sessions.size) this.ClearManagerTimers();
  }

  private Dispose(S: Session): void {
    if (S.RetryTimer) {
      clearTimeout(S.RetryTimer);
      S.RetryTimer = null;
    }
    this.CloseSocket(S);
    S.Phase = 'idle';
    this.Notify(S);
  }

  private EnsureTimers(): void {
    if (!this.SweepTimer) {
      this.SweepTimer = setInterval(() => this.Sweep(), T.SweepIntervalMs);
      if (typeof this.SweepTimer.unref === 'function') this.SweepTimer.unref();
    }
    if (!this.WatchdogTimer) {
      this.WatchdogTimer = setInterval(() => this.Watchdog(), T.WatchdogIntervalMs);
      if (typeof this.WatchdogTimer.unref === 'function') this.WatchdogTimer.unref();
    }
  }

  private ClearManagerTimers(): void {
    if (this.SweepTimer) {
      clearInterval(this.SweepTimer);
      this.SweepTimer = null;
    }
    if (this.WatchdogTimer) {
      clearInterval(this.WatchdogTimer);
      this.WatchdogTimer = null;
    }
  }

  // Number of live sessions (tests).
  Count(): number {
    return this.Sessions.size;
  }

  // Test-only teardown so a suite can connect/disconnect deterministically.
  Stop(): void {
    this.ClearManagerTimers();
    for (const S of this.Sessions.values()) this.Dispose(S);
    this.Sessions.clear();
  }
}

export const AtemSessionManager = new AtemSessionManagerImpl();

// Test hook: shrink the timings so loss, retry and reaping run in milliseconds.
// Call AtemSessionManager.Stop() first so the manager timers pick up new values.
export function ConfigureTimings(Overrides: Partial<Timings> | null): void {
  T = { ...DEFAULT_TIMINGS, ...(Overrides || {}) };
}

export function IsValidPort(Port: number): boolean {
  return Number.isInteger(Port) && Port >= 1 && Port <= 65535;
}

export const _internal = {
  ParsePacket,
  BuildHello,
  BuildAck,
  SplitCommands,
  ParseVersion,
  ParseProductIdentifier,
  ParsePower,
  ParseMeSource,
  ParseInputProperties,
  ParseStreamingStatus,
  ParseRecordingStatus,
  PsuCountFor,
  ApplyCommand,
  EmptyState,
  BuildSnapshotFields,
  AtemSessionManager,
  ConfigureTimings,
  DEFAULT_TIMINGS,
  PacketFlag,
};
