// Behringer WING transport and probe: one connected UDP socket per probe or
// action (OpenWingSession), and the query round Run uses (QueryWing).
import dgram from 'dgram';
import net from 'net';
import { EncodeOscMessage, ParseOscPacket, type OscArg, type OscMessage } from './_osc-shared';
import { ErrorMessage } from './_tcp-session';
import {
  ParseDb,
  ParseSampleRate,
  ParseSwitch,
  ParseText,
  ParseWingInfo,
  STRIP_KINDS,
  StripKey,
  StripPath,
  type Aes50Port,
  type StripKind,
  type StripRef,
  type WingConfig,
  type WingInfo,
} from './_behringer-wing-protocol';

// How often an unanswered query is sent again. A quarter of the budget gives a
// lost datagram three more chances without flooding a busy console.
const MIN_RESEND_MS = 250;

// --- Transport ----------------------------------------------------------------
//
// One connected UDP socket per probe or action. Read() sends each address with
// no arguments and re-sends the unanswered ones until all are answered or the
// deadline passes; it resolves with whatever came back. Only one Read is in
// flight at a time (callers await them in turn).

interface Reply {
  Msg: OscMessage;
  At: number;
}

export interface WingSession {
  Read(Paths: string[], Deadline: number): Promise<Map<string, Reply>>;
  Write(Address: string, Args: OscArg[]): void;
  Close(): void;
  // Set when the socket failed (ICMP unreachable surfaces as ECONNREFUSED).
  Failure(): { Error: string; Refused: boolean } | null;
  // Whether any datagram at all has come back.
  AnyReply(): boolean;
  // The last `/*` error string the console sent (e.g. NODE NOT FOUND).
  ConsoleError(): string | null;
}

export function OpenWingSession(
  Config: WingConfig
): Promise<{ Session: WingSession } | { Error: string; Refused: boolean }> {
  const ResendMs = Math.max(MIN_RESEND_MS, Math.floor(Math.max(500, Config.TimeoutMs) / 4));

  return new Promise((Resolve) => {
    let Socket: dgram.Socket;
    let Closed = false;
    let Failed: { Error: string; Refused: boolean } | null = null;
    let Any = false;
    let LastConsoleError: string | null = null;
    // The Read in flight, if any.
    let Current: {
      Pending: Set<string>;
      Replies: Map<string, Reply>;
      Done: () => void;
    } | null = null;

    try {
      Socket = dgram.createSocket(net.isIPv6(Config.Address) ? 'udp6' : 'udp4');
    } catch (Err) {
      Resolve({ Error: ErrorMessage(Err), Refused: false });
      return;
    }

    const SendRaw = (Buf: Buffer): void => {
      if (Closed || Failed) return;
      try {
        Socket.send(Buf);
      } catch {
        // A send on a socket that errored is reported by the 'error' handler.
      }
    };

    const Session: WingSession = {
      Read(Paths, Deadline) {
        return new Promise((Done) => {
          const Replies = new Map<string, Reply>();
          const Pending = new Set(Paths);
          let ResendTimer: ReturnType<typeof setInterval> | null = null;
          let DeadlineTimer: ReturnType<typeof setTimeout> | null = null;
          const Finish = (): void => {
            if (ResendTimer) clearInterval(ResendTimer);
            if (DeadlineTimer) clearTimeout(DeadlineTimer);
            if (Current && Current.Replies === Replies) Current = null;
            Done(Replies);
          };
          if (!Pending.size || Closed || Failed) {
            Finish();
            return;
          }
          Current = {
            Pending,
            Replies,
            Done: () => {
              if (!Pending.size || Failed) Finish();
            },
          };
          for (const Path of Pending) SendRaw(EncodeOscMessage(Path));
          ResendTimer = setInterval(() => {
            for (const Path of Pending) SendRaw(EncodeOscMessage(Path));
          }, ResendMs);
          DeadlineTimer = setTimeout(Finish, Math.max(0, Deadline - Date.now()));
        });
      },
      Write(Address, Args) {
        SendRaw(EncodeOscMessage(Address, Args));
      },
      Close() {
        if (Closed) return;
        Closed = true;
        try {
          Socket.close();
        } catch {
          // already closed
        }
      },
      Failure: () => Failed,
      AnyReply: () => Any,
      ConsoleError: () => LastConsoleError,
    };

    Socket.on('error', (Err: NodeJS.ErrnoException) => {
      if (!Failed) {
        Failed = { Error: ErrorMessage(Err), Refused: Err && Err.code === 'ECONNREFUSED' };
      }
      if (Current) Current.Done();
    });

    Socket.on('message', (Buf: Buffer) => {
      if (Closed) return;
      Any = true;
      const At = Date.now();
      for (const Msg of ParseOscPacket(Buf)) {
        if (Msg.Address === '/*' || Msg.Address.endsWith('*')) {
          const Text = typeof Msg.Args[0] === 'string' ? Msg.Args[0].trim() : '';
          if (Text && Text !== 'OK') LastConsoleError = Text;
          continue;
        }
        if (!Current || !Current.Pending.has(Msg.Address)) continue; // stale or unsolicited
        Current.Pending.delete(Msg.Address);
        Current.Replies.set(Msg.Address, { Msg, At });
      }
      if (Current) Current.Done();
    });

    try {
      // Connecting a UDP socket fixes the peer, so stray datagrams from other
      // hosts are dropped by the kernel and an ICMP unreachable is reported.
      Socket.connect(Config.Port, Config.Address, () => Resolve({ Session }));
    } catch (Err) {
      Session.Close();
      Resolve({ Error: ErrorMessage(Err), Refused: false });
    }
  });
}

// --- Probe ------------------------------------------------------------------

export interface WingStripState {
  Strip: string;
  Kind: StripKind;
  Number: number;
  Name: string | null;
  // true = muted (mute group engaged), false = not, null = not read.
  Muted: boolean | null;
  // dB, -144 = -oo. Null when not read or the strip has no fader.
  FaderDb: number | null;
}

export interface WingAes50State {
  Port: Aes50Port;
  // '-', 'OK', 'ERR', 'UPD' as reported; null = not read.
  State: string | null;
  Device: string | null;
}

export interface WingSnapshot {
  LatencyMs: number;
  IsConsole: boolean;
  Info: WingInfo | null;
  ClockLocked: boolean | null;
  ClockSource: string | null;
  SampleRate: number | null;
  ShowName: string | null;
  SceneName: string | null;
  StageConnect: string | null;
  Aes50: WingAes50State[];
  Strips: WingStripState[];
  ConsoleError: string | null;
}

export type WingProbeOutcome =
  | { Reachable: true; Snapshot: WingSnapshot }
  | { Reachable: false; Error: string; Refused: boolean };

export interface WingProbeWants {
  Aes50Ports: Aes50Port[];
  StageConnect: boolean;
  Strips: StripRef[];
  Faders: boolean;
}

export const STATUS_PATHS = {
  Lock: '/$stat/lock',
  ClockRate: '/$globals/clkrate',
  ClockSource: '/$globals/clksrc',
  Show: '/$ctl/lib/$actshow',
  Scene: '/$ctl/lib/$active',
  StageConnect: '/$stat/sc_stat',
};

// The follow-up reads for one probe, in send order.
export function FollowupPaths(Wants: WingProbeWants): string[] {
  const Paths = [
    STATUS_PATHS.Lock,
    STATUS_PATHS.ClockRate,
    STATUS_PATHS.ClockSource,
    STATUS_PATHS.Show,
    STATUS_PATHS.Scene,
  ];
  if (Wants.StageConnect) Paths.push(STATUS_PATHS.StageConnect);
  for (const Port of Wants.Aes50Ports) Paths.push(`/$stat/${Port}/stat`, `/$stat/${Port}/dev`);
  for (const Ref of Wants.Strips) {
    const Kind = STRIP_KINDS[Ref.Kind];
    Paths.push(StripPath(Ref, 'mute'), StripPath(Ref, Kind.NameLeaf));
    if (Wants.Faders && Kind.HasFader) Paths.push(StripPath(Ref, 'fdr'));
  }
  return Paths;
}

export async function QueryWing(
  Config: WingConfig,
  Wants: WingProbeWants
): Promise<WingProbeOutcome> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Opened = await OpenWingSession(Config);
  if (!('Session' in Opened)) return { Reachable: false, ...Opened };
  const Session = Opened.Session;
  try {
    const StartedAt = Date.now();
    const Deadline = StartedAt + BudgetMs;
    const Identity = await Session.Read(['/?'], Deadline);
    const IdReply = Identity.get('/?');
    const Info = IdReply ? ParseWingInfo(IdReply.Msg) : null;
    const Failure = Session.Failure();

    if (!Info) {
      if (Failure) return { Reachable: false, ...Failure };
      if (!IdReply && !Session.AnyReply()) {
        return { Reachable: false, Error: `No reply within ${BudgetMs}ms`, Refused: false };
      }
    }

    const Snap: WingSnapshot = {
      LatencyMs: (IdReply ? IdReply.At : Date.now()) - StartedAt,
      IsConsole: !!Info,
      Info,
      ClockLocked: null,
      ClockSource: null,
      SampleRate: null,
      ShowName: null,
      SceneName: null,
      StageConnect: null,
      Aes50: Wants.Aes50Ports.map((Port) => ({ Port, State: null, Device: null })),
      Strips: Wants.Strips.map((Ref) => ({
        Strip: StripKey(Ref),
        Kind: Ref.Kind,
        Number: Ref.Number,
        Name: null,
        Muted: null,
        FaderDb: null,
      })),
      ConsoleError: null,
    };
    // Something answered that is not a WING: report it without asking it for
    // anything else.
    if (!Info) return { Reachable: true, Snapshot: Snap };

    const Replies = await Session.Read(FollowupPaths(Wants), Deadline);
    const Get = (Path: string): OscMessage | undefined => Replies.get(Path)?.Msg;

    Snap.ClockLocked = ParseSwitch(Get(STATUS_PATHS.Lock));
    Snap.SampleRate = ParseSampleRate(Get(STATUS_PATHS.ClockRate));
    const Source = ParseText(Get(STATUS_PATHS.ClockSource));
    Snap.ClockSource = Source ? Source.toUpperCase() : null;
    Snap.ShowName = ParseText(Get(STATUS_PATHS.Show));
    Snap.SceneName = ParseText(Get(STATUS_PATHS.Scene));
    if (Wants.StageConnect) Snap.StageConnect = ParseText(Get(STATUS_PATHS.StageConnect));
    for (const Port of Snap.Aes50) {
      Port.State = ParseText(Get(`/$stat/${Port.Port}/stat`));
      Port.Device = ParseText(Get(`/$stat/${Port.Port}/dev`)) || null;
    }
    for (const State of Snap.Strips) {
      const Ref: StripRef = { Kind: State.Kind, Number: State.Number };
      const Kind = STRIP_KINDS[State.Kind];
      State.Muted = ParseSwitch(Get(StripPath(Ref, 'mute')));
      State.Name = ParseText(Get(StripPath(Ref, Kind.NameLeaf))) || null;
      if (Wants.Faders && Kind.HasFader) State.FaderDb = ParseDb(Get(StripPath(Ref, 'fdr')));
    }
    Snap.ConsoleError = Session.ConsoleError();
    return { Reachable: true, Snapshot: Snap };
  } finally {
    Session.Close();
  }
}
