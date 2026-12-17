// The NatNet probe behind the OptiTrack Motive check (./motive, which describes
// the protocol and the design): one short-lived command session per run that
// reads the server info, asks Motive's read-only remote queries one at a time
// and, when rigid bodies are listed, samples frames. The wire encoding is in
// ./_natnet-shared, the multicast frame listener in ./_motive-frame-listener
// and what the probe returns in ./_motive-snapshot.
import dgram from 'dgram';
import net from 'net';
import {
  DEFAULT_DATA_PORT,
  DEFAULT_MULTICAST_GROUP,
  DecodeResponse,
  EncodeConnect,
  EncodeRequest,
  EncodeSimple,
  FormatVersion,
  NAT_DISCONNECT,
  NAT_FRAMEOFDATA,
  NAT_KEEPALIVE,
  NAT_MODELDEF,
  NAT_REQUEST_MODELDEF,
  NAT_RESPONSE,
  NAT_SERVERINFO,
  NAT_UNRECOGNIZED_REQUEST,
  ParseFrameRigidBodies,
  ParseModelDefs,
  ParsePacket,
  ParseServerInfo,
  type ResponseKind,
  type ServerInfo,
} from './_natnet-shared';
import { ErrorMessage } from './_tcp-session';
import { OpenFrameListener, type FrameListener } from './_motive-frame-listener';
import {
  ResolveRigidBodies,
  type FrameBodyStats,
  type MotiveConfig,
  type MotiveProbeOutcome,
  type MotiveProbeWants,
  type MotiveSnapshot,
} from './_motive-snapshot';

// Re-send cadence bounds for unanswered datagrams.
const MIN_RESEND_MS = 150;
const MAX_RESEND_MS = 500;
// A command Motive never answers (an old build that silently drops it) is
// given up on after this many sends so the rest of the probe still runs.
const MAX_QUERY_ATTEMPTS = 3;
// How long frames are sampled once the first one arrives, unless every listed
// rigid body has already been seen tracked.
const FRAME_WINDOW_MS = 500;

// --- Remote queries ---------------------------------------------------------

type QueryKey = 'Mode' | 'FrameRate' | 'UnitsToMillimeters' | 'SessionPath';

interface QueryDef {
  Command: string;
  Kind: ResponseKind;
  Key: QueryKey;
  // Plausibility test for an answer. Because responses are not tagged, this is
  // what stops a delayed duplicate of the previous answer being accepted.
  Accept(Value: number | string): boolean;
}

// A float response read back from an int 0/1 is zero or a denormal; a real
// rate or scale is neither.
const IsRealFloat = (V: number | string): boolean =>
  typeof V === 'number' && Number.isFinite(V) && Math.abs(V) >= 1e-6;

// Ordered so neighbours never share a reply shape (int, float, string,
// float): a late duplicate of one answer then fails the next command's shape
// or plausibility test instead of being taken for it.
export const QUERIES: QueryDef[] = [
  {
    Command: 'CurrentMode',
    Kind: 'int',
    Key: 'Mode',
    Accept: (V) => typeof V === 'number' && Number.isInteger(V) && V >= 0 && V <= 255,
  },
  {
    // An int 0 / 1 (a duplicate mode answer) reads as 0 or a denormal, so a
    // real rate must be positive.
    Command: 'FrameRate',
    Kind: 'float',
    Key: 'FrameRate',
    Accept: (V) => IsRealFloat(V) && (V as number) > 0 && (V as number) <= 100000,
  },
  {
    Command: 'CurrentSessionPath',
    Kind: 'string',
    Key: 'SessionPath',
    Accept: (V) => typeof V === 'string',
  },
  {
    Command: 'UnitsToMillimeters',
    Kind: 'float',
    Key: 'UnitsToMillimeters',
    Accept: (V) => IsRealFloat(V) && (V as number) > 0 && (V as number) <= 1e9,
  },
];

// --- Probe ------------------------------------------------------------------

function IsLoopback(Address: string): boolean {
  return Address === 'localhost' || /^127\./.test(Address);
}

// The timings and wants of one probe, worked out before it starts.
interface ProbePlan {
  BudgetMs: number;
  ResendMs: number;
  WantFrames: boolean;
}

// One NatNet probe of one Motive. It owns the command socket, the optional
// multicast frame listener and the timers until Finish settles the outcome.
class MotiveProbe {
  private readonly Config: MotiveConfig;
  private readonly Wants: MotiveProbeWants;
  private readonly BudgetMs: number;
  private readonly ResendMs: number;
  private readonly WantFrames: boolean;
  private readonly Resolve: (Outcome: MotiveProbeOutcome) => void;

  private Settled = false;
  private StartedAt = Date.now();
  private ServerInfoAt: number | null = null;
  private Info: ServerInfo | null = null;
  private AnyReply = false;
  private ConnectSentAt = 0;
  // Index into QUERIES of the command in flight; QUERIES.length = all done.
  private QueryIndex = -1;
  private QueryAttempts = 0;
  private QuerySentAt = 0;
  // NAT_UNRECOGNIZED_REQUEST replies still owed to commands already moved
  // past. They carry no command name, so without this count a slow Motive's
  // reply to a re-send would be pinned on the NEXT command (or the model
  // list) and mark a working command unsupported. Each one is swallowed
  // instead; should the next command's real reply be swallowed by mistake,
  // its own re-send recovers it.
  private StrayUnrecognised = 0;
  // Model list: 'idle' -> 'pending' -> 'done'.
  private ModelDefState: 'idle' | 'pending' | 'done' = 'idle';
  private ModelDefSentAt = 0;
  private FirstFrameAt: number | null = null;
  private readonly Stats = new Map<number, FrameBodyStats>();
  private Listener: FrameListener | null = null;
  private Socket: dgram.Socket | null = null;
  private ResendTimer: ReturnType<typeof setInterval> | null = null;
  private DeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private WindowTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly Snap: MotiveSnapshot = {
    LatencyMs: 0,
    IsNatNet: false,
    IsMotive: false,
    ServerIp: null,
    AppName: null,
    AppVersion: null,
    NatNetVersion: null,
    NatNetMajor: 0,
    NatNetMinor: 0,
    Streaming: null,
    Mode: null,
    FrameRate: null,
    UnitsToMillimeters: null,
    SessionPath: null,
    Unsupported: [],
    RigidBodyDefs: null,
    ModelDefComplete: false,
    FramesSampled: 0,
    FramesUndecodable: 0,
    FrameBodies: [],
    FrameError: null,
  };

  constructor(
    Config: MotiveConfig,
    Wants: MotiveProbeWants,
    Plan: ProbePlan,
    Resolve: (Outcome: MotiveProbeOutcome) => void
  ) {
    this.Config = Config;
    this.Wants = Wants;
    this.BudgetMs = Plan.BudgetMs;
    this.ResendMs = Plan.ResendMs;
    this.WantFrames = Plan.WantFrames;
    this.Resolve = Resolve;
  }

  // Open the command socket, arm the deadline and send the first NAT_CONNECT.
  Start(): void {
    if (net.isIPv6(this.Config.Address)) {
      this.Finish({ Reachable: false, Error: 'NatNet is IPv4 only; use Motive’s IPv4 address' });
      return;
    }

    let Socket: dgram.Socket;
    try {
      Socket = dgram.createSocket('udp4');
    } catch (Err) {
      this.Finish({ Reachable: false, Error: ErrorMessage(Err) });
      return;
    }
    this.Socket = Socket;

    Socket.on('error', (Err) => {
      if (this.Info) this.Finish(this.Reached());
      else this.Finish({ Reachable: false, Error: ErrorMessage(Err) });
    });

    Socket.on('message', (Buf: Buffer, Rinfo: dgram.RemoteInfo) => {
      if (this.Settled) return;
      try {
        this.OnCommandMessage(Buf, Rinfo.address);
        this.MaybeDone();
      } catch (Err) {
        this.Finish({
          Reachable: false,
          Error: `Failed to decode a NatNet reply: ${ErrorMessage(Err)}`,
        });
      }
    });

    this.DeadlineTimer = setTimeout(() => {
      if (this.Info || this.AnyReply) {
        // Report whatever was read; without server info the responder is not
        // a NatNet server.
        this.Finish(this.Reached());
        return;
      }
      this.Finish({ Reachable: false, Error: `No NatNet reply within ${this.BudgetMs}ms` });
    }, this.BudgetMs);

    this.StartedAt = Date.now();
    this.ConnectSentAt = this.StartedAt;
    // A send error before any reply (DNS failure, no route) is the answer.
    this.Send(EncodeConnect(), (Err) => {
      if (!this.Info) this.Finish({ Reachable: false, Error: ErrorMessage(Err) });
    });
    this.ResendTimer = setInterval(
      () => {
        if (this.Settled) return;
        try {
          this.OnTick();
        } catch (Err) {
          this.Finish({
            Reachable: false,
            Error: `Failed to run the NatNet probe: ${ErrorMessage(Err)}`,
          });
        }
      },
      Math.max(50, Math.floor(this.ResendMs / 2))
    );
  }

  private Unicast(): boolean {
    return !!(this.Info && this.Info.Connection && !this.Info.Connection.Multicast);
  }

  private Send(Buf: Buffer, OnError?: (Err: Error) => void): void {
    if (!this.Socket || this.Settled) return;
    try {
      this.Socket.send(Buf, this.Config.Port, this.Config.Address, (Err) => {
        if (Err && OnError) OnError(Err);
      });
    } catch (Err) {
      if (OnError) OnError(Err as Error);
    }
  }

  private CloseSocket(): void {
    const Sock = this.Socket;
    this.Socket = null;
    if (!Sock) return;
    const Close = (): void => {
      try {
        Sock.close();
      } catch {
        // already closed
      }
    };
    if (this.Info && this.Unicast()) {
      // Tell Motive this unicast client is gone, then close once it is sent.
      try {
        Sock.send(EncodeSimple(NAT_DISCONNECT), this.Config.Port, this.Config.Address, Close);
        return;
      } catch {
        // fall through to an immediate close
      }
    }
    Close();
  }

  private Finish(Outcome: MotiveProbeOutcome): void {
    if (this.Settled) return;
    this.Settled = true;
    if (this.ResendTimer) clearInterval(this.ResendTimer);
    if (this.DeadlineTimer) clearTimeout(this.DeadlineTimer);
    if (this.WindowTimer) clearTimeout(this.WindowTimer);
    if (this.Listener) this.Listener.Close();
    this.CloseSocket();
    this.Resolve(Outcome);
  }

  private Reached(): MotiveProbeOutcome {
    const Snap = this.Snap;
    Snap.LatencyMs = (this.ServerInfoAt ?? Date.now()) - this.StartedAt;
    Snap.FrameBodies = [...this.Stats.values()];
    if (this.WantFrames && Snap.IsMotive && !Snap.FrameError && Snap.FramesSampled === 0) {
      Snap.FrameError =
        Snap.FramesUndecodable > 0
          ? `frame data could not be decoded as NatNet ${Snap.NatNetVersion}`
          : 'no frame data received';
    }
    return { Reachable: true, Snapshot: Snap };
  }

  private SendQuery(): void {
    const Q = QUERIES[this.QueryIndex];
    if (!Q) return;
    this.QueryAttempts++;
    this.QuerySentAt = Date.now();
    this.Send(EncodeRequest(Q.Command));
  }

  private SendModelDef(): void {
    this.ModelDefSentAt = Date.now();
    this.Send(EncodeSimple(NAT_REQUEST_MODELDEF));
  }

  // Move to the next command (or, after the last, to the model list).
  private NextQuery(): void {
    this.QueryIndex++;
    this.QueryAttempts = 0;
    if (this.QueryIndex < QUERIES.length) {
      this.SendQuery();
      return;
    }
    if (this.WantFrames && !this.Snap.FrameError && this.ModelDefState === 'idle') {
      this.ModelDefState = 'pending';
      this.SendModelDef();
    }
  }

  private QueriesDone(): boolean {
    return this.QueryIndex >= QUERIES.length;
  }

  // True when every listed body that resolves to an id has been seen tracked.
  private AllWantedTracked(): boolean {
    if (this.ModelDefState !== 'done') return false;
    const Resolved = ResolveRigidBodies(this.Wants.RigidBodies, {
      RigidBodyDefs: this.Snap.RigidBodyDefs,
      ModelDefComplete: this.Snap.ModelDefComplete,
      FramesSampled: this.Snap.FramesSampled,
      FrameBodies: [...this.Stats.values()],
    });
    return Resolved.every((R) => R.State === 'tracked');
  }

  private FramesDone(): boolean {
    if (!this.WantFrames || this.Snap.FrameError) return true;
    if (this.FirstFrameAt == null) return false;
    if (Date.now() - this.FirstFrameAt >= FRAME_WINDOW_MS) return this.ModelDefState === 'done';
    return this.AllWantedTracked();
  }

  private MaybeDone(): void {
    if (this.Settled || !this.Info) return;
    if (!this.Snap.IsMotive) {
      this.Finish(this.Reached());
      return;
    }
    if (!this.QueriesDone()) return;
    if (this.WantFrames && !this.Snap.FrameError && this.ModelDefState !== 'done') return;
    if (this.FramesDone()) this.Finish(this.Reached());
  }

  private OnFrame(Payload: Buffer): void {
    const Snap = this.Snap;
    if (!this.WantFrames || !this.Info || Snap.FrameError) return;
    const Frame = ParseFrameRigidBodies(Payload, Snap.NatNetMajor, Snap.NatNetMinor);
    if (!Frame) {
      Snap.FramesUndecodable++;
      return;
    }
    Snap.FramesSampled++;
    if (this.FirstFrameAt == null) {
      this.FirstFrameAt = Date.now();
      this.WindowTimer = setTimeout(() => {
        try {
          this.MaybeDone();
        } catch (Err) {
          this.Finish({
            Reachable: false,
            Error: `Failed to evaluate NatNet frames: ${ErrorMessage(Err)}`,
          });
        }
      }, FRAME_WINDOW_MS);
    }
    for (const Body of Frame.Bodies) {
      let S = this.Stats.get(Body.Id);
      if (!S) {
        S = { Id: Body.Id, Frames: 0, TrackedFrames: 0 };
        this.Stats.set(Body.Id, S);
      }
      S.Frames++;
      if (Body.Tracked) S.TrackedFrames++;
    }
  }

  private StartFrames(): void {
    const Info = this.Info;
    const Snap = this.Snap;
    if (!this.WantFrames || !Info) return;
    if (Snap.NatNetMajor < 3) {
      Snap.FrameError = `NatNet ${Snap.NatNetVersion} is too old for rigid body tracking (needs NatNet 3.0, Motive 2.0 or later)`;
      return;
    }
    // Unicast frames arrive on the command socket (see OnCommandMessage).
    // Multicast (or a server that did not say) needs the group joined.
    if (Info.Connection && !Info.Connection.Multicast) return;
    const Group = Info.Connection ? Info.Connection.MulticastGroup : DEFAULT_MULTICAST_GROUP;
    const Port = Info.Connection ? Info.Connection.DataPort : DEFAULT_DATA_PORT;
    const AnySource = IsLoopback(this.Config.Address);
    try {
      this.Listener = OpenFrameListener(
        { Group, Port },
        (Buf, FromIp) => {
          if (this.Settled) return;
          try {
            // Several Motive PCs can share a group: only frames from this one.
            if (!AnySource && FromIp !== Snap.ServerIp) return;
            const Pkt = ParsePacket(Buf);
            if (Pkt && Pkt.MessageId === NAT_FRAMEOFDATA) this.OnFrame(Pkt.Payload);
            this.MaybeDone();
          } catch (Err) {
            this.Finish({
              Reachable: false,
              Error: `Failed to decode NatNet frame data: ${ErrorMessage(Err)}`,
            });
          }
        },
        (Err) => {
          if (this.Settled || Snap.FrameError) return;
          Snap.FrameError = `failed to listen for frame data on ${Group}:${Port} (${ErrorMessage(Err)})`;
          try {
            this.MaybeDone();
          } catch {
            // MaybeDone only reads state; nothing to recover.
          }
        }
      );
    } catch (Err) {
      Snap.FrameError = `failed to listen for frame data on ${Group}:${Port} (${ErrorMessage(Err)})`;
    }
  }

  private OnServerInfo(Parsed: ServerInfo, FromIp: string): void {
    if (this.Info) return; // a re-sent NAT_CONNECT answered twice
    this.Info = Parsed;
    this.ServerInfoAt = Date.now();
    const Snap = this.Snap;
    Snap.IsNatNet = true;
    Snap.ServerIp = FromIp;
    Snap.AppName = Parsed.AppName || null;
    Snap.AppVersion = FormatVersion(Parsed.AppVersion);
    Snap.NatNetVersion = FormatVersion(Parsed.NatNetVersion);
    Snap.NatNetMajor = Parsed.NatNetVersion[0];
    Snap.NatNetMinor = Parsed.NatNetVersion[1];
    Snap.IsMotive = /motive/i.test(Parsed.AppName);
    Snap.Streaming = Parsed.Connection
      ? {
          Multicast: Parsed.Connection.Multicast,
          Group: Parsed.Connection.MulticastGroup,
          DataPort: Parsed.Connection.DataPort,
        }
      : null;
    // Something else speaking NatNet: Motive's commands may mean nothing to it.
    if (!Snap.IsMotive) return;
    this.StartFrames();
    if (this.WantFrames && this.Unicast()) this.Send(EncodeSimple(NAT_KEEPALIVE));
    this.NextQuery();
  }

  private OnResponse(Payload: Buffer): void {
    const Q = QUERIES[this.QueryIndex];
    if (!Q) return;
    const Value = DecodeResponse(Payload, Q.Kind);
    if (Value == null || !Q.Accept(Value)) return; // not this command's answer
    (this.Snap as unknown as Record<QueryKey, unknown>)[Q.Key] =
      typeof Value === 'string' ? Value.trim() || null : Value;
    this.NextQuery();
  }

  private OnUnrecognised(): void {
    if (this.StrayUnrecognised > 0) {
      this.StrayUnrecognised--;
      return;
    }
    const Q = QUERIES[this.QueryIndex];
    if (Q) {
      this.Snap.Unsupported.push(Q.Command);
      // This reply answers one send; every other send may still be answered.
      this.StrayUnrecognised += this.QueryAttempts - 1;
      this.NextQuery();
    } else if (this.ModelDefState === 'pending') {
      this.ModelDefState = 'done';
      this.Snap.Unsupported.push('NAT_REQUEST_MODELDEF');
    }
  }

  private OnCommandMessage(Buf: Buffer, FromIp: string): void {
    this.AnyReply = true;
    const Pkt = ParsePacket(Buf);
    if (!Pkt) return;
    switch (Pkt.MessageId) {
      case NAT_SERVERINFO: {
        const Parsed = ParseServerInfo(Pkt.Payload);
        if (Parsed) this.OnServerInfo(Parsed, FromIp);
        break;
      }
      case NAT_RESPONSE:
        if (this.Info) this.OnResponse(Pkt.Payload);
        break;
      case NAT_UNRECOGNIZED_REQUEST:
        if (this.Info) this.OnUnrecognised();
        break;
      case NAT_MODELDEF:
        if (this.Info && this.ModelDefState === 'pending') {
          const Defs = ParseModelDefs(Pkt.Payload, this.Snap.NatNetMajor, this.Snap.NatNetMinor);
          this.Snap.RigidBodyDefs = Defs ? Defs.RigidBodies : null;
          this.Snap.ModelDefComplete = !!(Defs && Defs.Complete);
          this.ModelDefState = 'done';
        }
        break;
      case NAT_FRAMEOFDATA:
        this.OnFrame(Pkt.Payload);
        break;
      default:
        // NAT_MESSAGESTRING and anything newer: informational only.
        break;
    }
  }

  private OnTick(): void {
    const Now = Date.now();
    if (!this.Info) {
      if (Now - this.ConnectSentAt >= this.ResendMs) {
        this.ConnectSentAt = Now;
        this.Send(EncodeConnect());
      }
      return;
    }
    if (!this.Snap.IsMotive) return;
    if (this.WantFrames && this.Unicast() && !this.FramesDone()) {
      this.Send(EncodeSimple(NAT_KEEPALIVE));
    }
    if (!this.QueriesDone()) {
      if (Now - this.QuerySentAt < this.ResendMs) return;
      if (this.QueryAttempts >= MAX_QUERY_ATTEMPTS) {
        // Given up on, but a slow Motive may yet answer every send.
        this.StrayUnrecognised += this.QueryAttempts;
        this.NextQuery();
      } else this.SendQuery();
      return;
    }
    if (this.ModelDefState === 'pending' && Now - this.ModelDefSentAt >= this.ResendMs) {
      this.SendModelDef();
    }
    this.MaybeDone();
  }
}

export function QueryMotive(
  Config: MotiveConfig,
  Wants: MotiveProbeWants
): Promise<MotiveProbeOutcome> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const ResendMs = Math.min(MAX_RESEND_MS, Math.max(MIN_RESEND_MS, Math.floor(BudgetMs / 8)));
  const WantFrames = Wants.RigidBodies.length > 0;

  return new Promise<MotiveProbeOutcome>((Resolve) => {
    new MotiveProbe(Config, Wants, { BudgetMs, ResendMs, WantFrames }, Resolve).Start();
  });
}
