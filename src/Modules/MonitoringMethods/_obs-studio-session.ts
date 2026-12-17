// The obs-websocket 5 conversation for the OBS Studio check (see obs-studio.ts
// for the protocol): one short-lived WebSocket per probe, from the server's
// Hello through Identify to the one RequestBatch, settled exactly once.
import crypto from 'crypto';
import net from 'net';
import { ErrorMessage } from './_tcp-session';
import {
  Num,
  Obj,
  ParseBatchResults,
  PartialFromHello,
  Str,
  type Json,
  type ObsProbeOutcome,
} from './_obs-studio-snapshot';

const RPC_VERSION = 1;
const BATCH_ID = 'showtrak-status';

const CLOSE_AUTH_FAILED = 4009;
const CLOSE_UNSUPPORTED_RPC = 4010;
const CLOSE_SESSION_INVALIDATED = 4011;

export interface ObsConfig {
  Address: string;
  Port: number;
  TimeoutMs: number;
  Password: string;
}

// --- WebSocket plumbing -------------------------------------------------------

// The subset of the WHATWG WebSocket this probe uses, so the global and a test
// double (or the `ws` package) are interchangeable.
export interface WebSocketLike {
  readonly readyState: number;
  send(Data: string): void;
  close(Code?: number, Reason?: string): void;
  addEventListener(Type: string, Listener: (Event: unknown) => void): void;
}
export type WebSocketCtor = new (Url: string) => WebSocketLike;

function DefaultWebSocket(): WebSocketCtor | null {
  const Ctor = (globalThis as { WebSocket?: unknown }).WebSocket;
  return typeof Ctor === 'function' ? (Ctor as WebSocketCtor) : null;
}

let WebSocketImpl: WebSocketCtor | null = null;

// Test hook: swap the WebSocket constructor; null restores the global.
export function SetWebSocketImpl(Ctor: WebSocketCtor | null): void {
  WebSocketImpl = Ctor;
}

export function BuildUrl(Address: string, Port: number): string {
  const Host = net.isIPv6(Address) ? `[${Address}]` : Address;
  return `ws://${Host}:${Port}`;
}

// base64(sha256(base64(sha256(password + salt)) + challenge)), per the spec.
export function BuildAuthString(Password: string, Salt: string, Challenge: string): string {
  const Secret = crypto
    .createHash('sha256')
    .update(Password + Salt, 'utf8')
    .digest('base64');
  return crypto
    .createHash('sha256')
    .update(Secret + Challenge, 'utf8')
    .digest('base64');
}

// --- Probe --------------------------------------------------------------------

// One probe's connection. The socket's handlers share this state; Finish
// settles exactly once, clearing the deadline and closing the socket first.
class ObsProbe {
  private Settled = false;
  private Socket: WebSocketLike | null = null;
  private Opened = false;
  private Hello: Json | null = null;
  private Identified = false;
  private readonly StartedAt = Date.now();
  private HelloAt: number | null = null;
  private readonly Config: ObsConfig;
  private readonly BudgetMs: number;
  private readonly Resolve: (Outcome: ObsProbeOutcome) => void;
  private readonly Deadline: ReturnType<typeof setTimeout>;

  constructor(Config: ObsConfig, BudgetMs: number, Resolve: (Outcome: ObsProbeOutcome) => void) {
    this.Config = Config;
    this.BudgetMs = BudgetMs;
    this.Resolve = Resolve;
    this.Deadline = setTimeout(() => this.OnDeadline(), BudgetMs);
  }

  private Finish(Outcome: ObsProbeOutcome): void {
    if (this.Settled) return;
    this.Settled = true;
    clearTimeout(this.Deadline);
    try {
      // 1000 = normal closure. A socket still CONNECTING is closed too, so a
      // timed-out handshake does not linger.
      if (this.Socket && this.Socket.readyState < 2) this.Socket.close(1000);
    } catch {
      // already closing
    }
    this.Resolve(Outcome);
  }

  private Latency(): number {
    return (this.HelloAt ?? Date.now()) - this.StartedAt;
  }

  private OnDeadline(): void {
    if (this.Hello) {
      this.Finish({
        Kind: 'not-obs',
        Reason: this.Identified
          ? 'OBS did not answer the status requests in time'
          : 'OBS did not complete the handshake in time',
        LatencyMs: this.Latency(),
      });
    } else if (this.Opened) {
      // A WebSocket that never says Hello is not obs-websocket 5; most
      // likely the old 4.x plugin (port 4444), which waits for requests.
      this.Finish({
        Kind: 'not-obs',
        Reason: 'Connected, but no obs-websocket 5 Hello (is this obs-websocket 4?)',
        LatencyMs: this.Latency(),
      });
    } else {
      this.Finish({ Kind: 'offline', Error: `Connection timed out after ${this.BudgetMs}ms` });
    }
  }

  private SendJson(Message: Json): void {
    try {
      this.Socket?.send(JSON.stringify(Message));
    } catch (Err) {
      this.Finish({ Kind: 'offline', Error: ErrorMessage(Err) });
    }
  }

  private OnMessage(Raw: unknown): void {
    if (this.Settled) return;
    let Message: Json | null = null;
    if (typeof Raw === 'string') {
      try {
        Message = Obj(JSON.parse(Raw));
      } catch {
        Message = null;
      }
    }
    const Op = Message ? Num(Message.op) : null;
    const D = Message ? Obj(Message.d) : null;
    if (!Message || Op == null || !D) {
      if (!this.Hello) {
        this.Finish({
          Kind: 'not-obs',
          Reason: 'Responded, but does not look like obs-websocket 5',
          LatencyMs: Date.now() - this.StartedAt,
        });
      }
      return;
    }

    if (Op === 0 && !this.Hello) {
      this.OnHello(D);
      return;
    }

    if (Op === 2 && this.Hello && !this.Identified) {
      this.Identified = true;
      this.SendJson({
        op: 8,
        d: {
          requestId: BATCH_ID,
          haltOnFailure: false,
          requests: [
            { requestType: 'GetVersion', requestId: 'GetVersion' },
            { requestType: 'GetStreamStatus', requestId: 'GetStreamStatus' },
            { requestType: 'GetRecordStatus', requestId: 'GetRecordStatus' },
            { requestType: 'GetStats', requestId: 'GetStats' },
            { requestType: 'GetCurrentProgramScene', requestId: 'GetCurrentProgramScene' },
          ],
        },
      });
      return;
    }

    if (Op === 9 && this.Hello && D.requestId === BATCH_ID) {
      this.Finish({
        Kind: 'ok',
        Snapshot: ParseBatchResults(D.results, this.Hello, this.Latency()),
      });
    }
    // Anything else (an event despite subscriptions 0) is ignored.
  }

  // The server's Hello (op 0): answer with Identify, authenticated when asked.
  private OnHello(D: Json): void {
    if (Str(D.obsWebSocketVersion) == null || Num(D.rpcVersion) == null) {
      this.Finish({
        Kind: 'not-obs',
        Reason: 'Responded, but does not look like obs-websocket 5',
        LatencyMs: Date.now() - this.StartedAt,
      });
      return;
    }
    this.Hello = D;
    this.HelloAt = Date.now();
    const Auth = Obj(D.authentication);
    const Identify: Json = { rpcVersion: RPC_VERSION, eventSubscriptions: 0 };
    if (Auth) {
      if (!this.Config.Password) {
        this.Finish({
          Kind: 'auth-failed',
          Snapshot: PartialFromHello(D, this.Latency()),
          Reason: 'OBS requires a password; none is set',
        });
        return;
      }
      Identify.authentication = BuildAuthString(
        this.Config.Password,
        Str(Auth.salt) ?? '',
        Str(Auth.challenge) ?? ''
      );
    }
    this.SendJson({ op: 1, d: Identify });
  }

  private OnClose(Event: unknown): void {
    if (this.Settled) return;
    const E = Obj(Event) || {};
    const Code = Num(E.code) ?? 1006;
    const Reason = Str(E.reason) || '';
    if (Code === CLOSE_AUTH_FAILED && this.Hello) {
      this.Finish({
        Kind: 'auth-failed',
        Snapshot: PartialFromHello(this.Hello, this.Latency()),
        Reason: 'Password rejected by OBS',
      });
    } else if (Code === CLOSE_UNSUPPORTED_RPC) {
      this.Finish({
        Kind: 'not-obs',
        Reason: 'OBS refused the protocol version (obs-websocket too old?)',
        LatencyMs: this.Latency(),
      });
    } else if (Code === CLOSE_SESSION_INVALIDATED) {
      this.Finish({
        Kind: 'not-obs',
        Reason: 'OBS closed the session (kicked from the session list)',
        LatencyMs: this.Latency(),
      });
    } else if (this.Hello) {
      this.Finish({
        Kind: 'not-obs',
        Reason: `OBS closed the connection (${Code}${Reason ? ` ${Reason}` : ''})`,
        LatencyMs: this.Latency(),
      });
    } else {
      this.Finish({
        Kind: 'offline',
        Error: this.Opened
          ? `Connection closed before OBS said Hello (${Code})`
          : 'Failed to connect to the OBS WebSocket server',
      });
    }
  }

  // Open the socket and attach the handlers.
  Start(Ctor: WebSocketCtor): void {
    try {
      this.Socket = new Ctor(BuildUrl(this.Config.Address, this.Config.Port));
    } catch (Err) {
      this.Finish({ Kind: 'offline', Error: ErrorMessage(Err) });
      return;
    }
    const Socket = this.Socket;
    Socket.addEventListener('open', () => {
      this.Opened = true;
    });
    Socket.addEventListener('message', (Event) => {
      this.OnMessage(Obj(Event) ? (Event as { data?: unknown }).data : undefined);
    });
    // The WHATWG error event carries no detail; the close that always follows
    // carries the code, so the verdict is made there.
    Socket.addEventListener('error', () => {});
    Socket.addEventListener('close', (Event) => {
      this.OnClose(Event);
    });
  }
}

export function QueryObs(Config: ObsConfig): Promise<ObsProbeOutcome> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Ctor = WebSocketImpl || DefaultWebSocket();
  if (!Ctor) {
    return Promise.resolve({
      Kind: 'offline',
      Error: 'WebSocket is not available in this runtime',
    });
  }

  return new Promise<ObsProbeOutcome>((Resolve) => {
    new ObsProbe(Config, BudgetMs, Resolve).Start(Ctor);
  });
}
