// Sennheiser Sound Control (SSC v1) transport for the Sennheiser wireless check
// (./sennheiser-wireless, which describes the protocol and the probe): the
// queries for each receiver family, merging the JSON replies into one state
// tree, and the UDP probe that asks them.
import dgram from 'dgram';
import dns from 'dns';
import { IsRecord } from '@showtrak/protocol/common';
import type { ReceiverConfig } from './_wireless-receiver-shared';

export const QUIET_MS = 700;
export const MAX_CHANNEL = 4;

// --- Queries ----------------------------------------------------------------

export type Json = Record<string, unknown>;

export type SscProfile = 'Digital 6000' | 'EW-DX';

const IDENTITY_QUERIES: Json[] = [
  { device: { identity: { product: null, version: null } } },
  { device: { name: null } },
];

function Digital6000Queries(): Json[] {
  const Out: Json[] = [];
  for (let N = 1; N <= 2; N++) {
    Out.push({
      [`rx${N}`]: { name: null, carrier: null, audio_mute: null, active_warnings: null },
    });
    Out.push({ [`rx${N}`]: { skx: { type: null, name: null, battery: null } } });
  }
  Out.push({ mm: null });
  return Out;
}

function EwdxQueries(): Json[] {
  const Out: Json[] = [];
  for (let N = 1; N <= MAX_CHANNEL; N++) {
    Out.push({ [`rx${N}`]: { name: null, frequency: null, mute: null, warnings: null } });
    Out.push({
      mates: {
        [`tx${N}`]: {
          type: null,
          name: null,
          mute: null,
          battery: { gauge: null, type: null, lifetime: null },
        },
      },
    });
    Out.push({ m: { [`rx${N}`]: { rsqi: null, divi: null } } });
  }
  return Out;
}

// Which family a product label belongs to (null when unrecognised).
export function DetectProfile(Product: string | null): SscProfile | null {
  const P = (Product || '').toUpperCase().replace(/\s+/g, '');
  if (!P) return null;
  if (P.includes('EM6000') || P.includes('DIGITAL6000')) return 'Digital 6000';
  if (P.includes('EW-DX') || P.includes('EWDX') || /^EM[24](DANTE)?$/.test(P)) return 'EW-DX';
  return null;
}

export function QueriesFor(Profile: SscProfile | null): Json[] {
  if (Profile === 'Digital 6000') return Digital6000Queries();
  if (Profile === 'EW-DX') return EwdxQueries();
  return [...Digital6000Queries(), ...EwdxQueries()];
}

// --- Reply handling ---------------------------------------------------------

// Merge a reply into the accumulated state. The `osc` subtree (errors, xid) is
// protocol bookkeeping, not device state, and is dropped. Arrays and leaves
// replace; objects merge.
// SSC address trees are a handful of levels deep; anything deeper is not a
// receiver talking, and recursing into it would let one datagram blow the stack.
export const MAX_MERGE_DEPTH = 16;

export function MergeReply(State: Json, Reply: Json, Depth = 0): void {
  if (Depth >= MAX_MERGE_DEPTH) return;
  for (const [Key, Value] of Object.entries(Reply)) {
    if (Key === 'osc' || Key === '__proto__' || Key === 'constructor' || Key === 'prototype')
      continue;
    const Existing = State[Key];
    if (IsRecord(Value) && IsRecord(Existing)) MergeReply(Existing, Value, Depth + 1);
    else if (IsRecord(Value)) {
      if (Depth + 1 >= MAX_MERGE_DEPTH) continue;
      const Fresh: Json = {};
      MergeReply(Fresh, Value, Depth + 1);
      State[Key] = Fresh;
    } else State[Key] = Value;
  }
}

// Parse one datagram. Null when it is not a JSON object (i.e. not SSC).
export function ParseDatagram(Data: Buffer | string): Json | null {
  try {
    const Parsed: unknown = JSON.parse(typeof Data === 'string' ? Data : Data.toString('utf8'));
    return IsRecord(Parsed) ? Parsed : null;
  } catch {
    return null;
  }
}

// --- State tree ---------------------------------------------------------------

export function Str(Value: unknown): string {
  return typeof Value === 'string' ? Value.trim() : '';
}

export function Path(State: Json, ...Keys: string[]): unknown {
  let Cur: unknown = State;
  for (const K of Keys) {
    if (!IsRecord(Cur)) return undefined;
    Cur = Cur[K];
  }
  return Cur;
}

// --- Probe ------------------------------------------------------------------

export type ProbeOutcome =
  | {
      Ok: true;
      State: Json;
      JsonReplies: number;
      OtherReplies: number;
      LatencyMs: number | null;
      Partial: boolean;
    }
  | { Ok: false; Error: string; Refused: boolean };

async function ResolveAddress(Address: string): Promise<{ Address: string; Family: 4 | 6 }> {
  const Found = await dns.promises.lookup(Address);
  return { Address: Found.address, Family: Found.family === 6 ? 6 : 4 };
}

// One SSC probe of one receiver: resolve the address, then read the identity
// and the family's channels over one connected UDP socket, all inside the
// Timeout budget.
class SscProbe {
  private readonly Config: ReceiverConfig;
  private readonly Resolve: (Outcome: ProbeOutcome) => void;
  private readonly StartedAt = Date.now();
  private readonly DeadlineAt: number;
  private readonly State: Json = {};
  private JsonReplies = 0;
  private OtherReplies = 0;
  private FirstReplyAt: number | null = null;
  private Settled = false;
  private Socket: dgram.Socket | null = null;
  private readonly Timers = new Set<ReturnType<typeof setTimeout>>();
  // Wakes the phase currently waiting for replies.
  private OnReply: ((Reply: Json | null) => void) | null = null;

  constructor(Config: ReceiverConfig, Resolve: (Outcome: ProbeOutcome) => void) {
    this.Config = Config;
    this.Resolve = Resolve;
    this.DeadlineAt = this.StartedAt + Config.TimeoutMs;
  }

  Start(): void {
    void this.Run().catch((Err: unknown) =>
      this.Finish({
        Ok: false,
        Error: Err instanceof Error ? Err.message : String(Err),
        Refused: false,
      })
    );
  }

  private Later(Fn: () => void, Ms: number): void {
    const T = setTimeout(
      () => {
        this.Timers.delete(T);
        Fn();
      },
      Math.max(0, Ms)
    );
    this.Timers.add(T);
  }

  private Finish(Outcome: ProbeOutcome): void {
    if (this.Settled) return;
    this.Settled = true;
    for (const T of this.Timers) clearTimeout(T);
    this.Timers.clear();
    this.OnReply = null;
    try {
      this.Socket?.close();
    } catch {
      // already closed
    }
    this.Resolve(Outcome);
  }

  private Total(): number {
    return this.JsonReplies + this.OtherReplies;
  }

  private Send(Messages: Json[]): void {
    for (const Message of Messages) {
      try {
        this.Socket?.send(JSON.stringify(Message));
      } catch {
        // A send that throws (socket closing) is answered by the deadline.
      }
    }
  }

  // Send a batch and wait until it is fully answered, quiet after at least one
  // answer, or the deadline. Unanswered queries are re-sent once, halfway.
  private Exchange(Messages: Json[]): Promise<{ Answered: number }> {
    return new Promise((Done) => {
      // A late or repeated answer to the previous batch is not one to this batch:
      // counted, it would end the wait with a query still unanswered.
      const Asked = new Set(Messages.flatMap((Message) => Object.keys(Message)));
      let Answered = 0;
      let Finished = false;
      let QuietTimer: ReturnType<typeof setTimeout> | null = null;
      const End = (): void => {
        if (Finished) return;
        Finished = true;
        if (QuietTimer) {
          clearTimeout(QuietTimer);
          this.Timers.delete(QuietTimer);
        }
        this.OnReply = null;
        Done({ Answered });
      };
      this.OnReply = (Reply) => {
        if (Reply && !Object.keys(Reply).some((Key) => Key === 'osc' || Asked.has(Key))) return;
        Answered++;
        if (Answered >= Messages.length) return End();
        if (QuietTimer) {
          clearTimeout(QuietTimer);
          this.Timers.delete(QuietTimer);
        }
        QuietTimer = setTimeout(() => {
          if (QuietTimer) this.Timers.delete(QuietTimer);
          End();
        }, QUIET_MS);
        this.Timers.add(QuietTimer);
      };
      const Remaining = this.DeadlineAt - Date.now();
      this.Later(() => {
        if (!Finished && Answered < Messages.length) this.Send(Messages);
      }, Remaining / 2);
      this.Later(End, Remaining);
      this.Send(Messages);
    });
  }

  private Outcome(Partial: boolean): ProbeOutcome {
    return this.Total() > 0
      ? {
          Ok: true,
          State: this.State,
          JsonReplies: this.JsonReplies,
          OtherReplies: this.OtherReplies,
          LatencyMs: this.FirstReplyAt != null ? this.FirstReplyAt - this.StartedAt : null,
          Partial,
        }
      : { Ok: false, Error: `No SSC reply after ${this.Config.TimeoutMs}ms`, Refused: false };
  }

  // The UDP socket for the resolved address family, with its error and reply
  // handlers.
  private OpenSocket(Family: 4 | 6): dgram.Socket {
    const Sock = dgram.createSocket(Family === 6 ? 'udp6' : 'udp4');
    this.Socket = Sock;
    Sock.on('error', (Err: Error) => {
      const Message = Err && Err.message ? Err.message : String(Err);
      // A connected UDP socket surfaces ICMP port-unreachable as ECONNREFUSED:
      // the host answered but nothing listens on the SSC port.
      if (this.Total() > 0) return; // late error after real replies: keep the data
      this.Finish({ Ok: false, Error: Message, Refused: Message.includes('ECONNREFUSED') });
    });
    Sock.on('message', (Data: Buffer) => {
      if (this.Settled) return;
      // Device-supplied input: whatever it does to the parser must end this
      // probe with a result, never escape as an uncaught exception.
      try {
        if (this.FirstReplyAt == null) this.FirstReplyAt = Date.now();
        const Reply = ParseDatagram(Data);
        if (Reply) {
          this.JsonReplies++;
          MergeReply(this.State, Reply);
        } else this.OtherReplies++;
        this.OnReply?.(Reply);
      } catch (Err) {
        this.Finish({
          Ok: false,
          Error: `Failed to process an SSC reply: ${Err instanceof Error ? Err.message : String(Err)}`,
          Refused: false,
        });
      }
    });
    return Sock;
  }

  private async Run(): Promise<void> {
    const Config = this.Config;
    // The whole probe's budget, whatever phase it is in, name resolution
    // included, so a slow resolver cannot stretch the probe past Timeout.
    let Resolving = true;
    this.Later(
      () =>
        this.Finish(
          Resolving
            ? {
                Ok: false,
                Error: `Failed to resolve ${Config.Address}: timed out after ${Config.TimeoutMs}ms`,
                Refused: false,
              }
            : this.Outcome(true)
        ),
      this.DeadlineAt - Date.now() + 50
    );

    let Target: { Address: string; Family: 4 | 6 };
    try {
      Target = await ResolveAddress(Config.Address);
    } catch (Err) {
      return this.Finish({
        Ok: false,
        Error: `Failed to resolve ${Config.Address}: ${Err instanceof Error ? Err.message : String(Err)}`,
        Refused: false,
      });
    }
    Resolving = false;
    if (this.Settled) return;

    const Sock = this.OpenSocket(Target.Family);
    await new Promise<void>((Ready) => {
      try {
        Sock.connect(Config.Port, Target.Address, () => Ready());
      } catch (Err) {
        this.Finish({
          Ok: false,
          Error: Err instanceof Error ? Err.message : String(Err),
          Refused: false,
        });
        Ready();
      }
    });
    if (this.Settled) return;

    const Identity = await this.Exchange(IDENTITY_QUERIES);
    if (this.Settled) return;
    if (Identity.Answered === 0) {
      return this.Finish({
        Ok: false,
        Error: `No SSC reply after ${Config.TimeoutMs}ms`,
        Refused: false,
      });
    }
    if (this.JsonReplies === 0) return this.Finish(this.Outcome(false));

    const Product = Str(Path(this.State, 'device', 'identity', 'product')) || null;
    const Queries = QueriesFor(DetectProfile(Product));
    const Channels = await this.Exchange(Queries);
    if (this.Settled) return;
    this.Finish(this.Outcome(Channels.Answered < Queries.length));
  }
}

export function ProbeSsc(Config: ReceiverConfig): Promise<ProbeOutcome> {
  return new Promise<ProbeOutcome>((Resolve) => {
    new SscProbe(Config, Resolve).Start();
  });
}
