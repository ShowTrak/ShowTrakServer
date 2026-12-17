// Powersoft amplifier protocol (the document and the design notes are in
// ./powersoft-amp): frame encoding and decoding, the answer decoders, and the
// two UDP exchanges built on them, the read-only probe that Run uses and the
// request exchange behind the operator's actions.
import { ErrorMessage } from './_tcp-session';
import { RunUdpProbe } from './_connected-udp-probe';
import type { MonitoringTargetLike } from './types';

export const DEFAULT_POWERSOFT_PORT = 1234;
export const DEFAULT_TIMEOUT_MS = 3000;
const MIN_RESEND_MS = 250;
// The protocol carries eight channel slots in READGM and READALLALARMS2.
export const MAX_CHANNELS = 8;

const STX = 0x02;
const ETX = 0x03;
export const CMD = {
  READGM: 1,
  WRITEOUTMUTE: 3,
  INFO: 11,
  STANDBY: 14,
  READALLALARMS2: 25,
} as const;

// READALLALARMS2 global_alarms bits, as named in the PDF.
const GLOBAL_ALARM_BITS: Array<[number, string]> = [
  [0, 'Mains phase error'],
  [1, 'AD converter configuration fault'],
  [2, 'DA converter configuration fault'],
  [3, 'AUX voltage fault'],
  [4, 'Digital board over-temperature'],
  [5, 'Power supply over-temperature'],
  [6, 'Fan fault'],
  [7, 'Moderate over-temperature'],
  [8, 'High over-temperature'],
];

// READALLALARMS2 channel alarm bits. Bit 0 (input clip) is kept apart: it is a
// signal condition, not a fault, and has its own toggle.
const CLIP_BIT = 0;
const CHANNEL_FAULT_BITS: Array<[number, string]> = [
  [1, 'thermal SOA active'],
  [3, 'over-temperature'],
  [4, 'rail voltage fault'],
  [5, 'AUX current fault'],
  [6, 'other fault'],
  [7, 'low load protection'],
];

// --- Config -----------------------------------------------------------------

export interface PowersoftConfig {
  Address: string;
  Port: number;
  TimeoutMs: number;
}

export function ParseConfig(Target: MonitoringTargetLike): PowersoftConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number(Cfg.Port);
  const Timeout = Number(Cfg.Timeout);
  return {
    Address: String((Target && Target.Address) || '').trim(),
    Port: Number.isFinite(Port) && Port > 0 ? Math.floor(Port) : DEFAULT_POWERSOFT_PORT,
    TimeoutMs: Number.isFinite(Timeout) && Timeout > 0 ? Math.floor(Timeout) : DEFAULT_TIMEOUT_MS,
  };
}

// --- Framing ----------------------------------------------------------------

// CRC-16/ARC: reflected polynomial 0xA001 (x^16+x^15+x^2+1), init 0. Matches the
// PDF's check value CRC("123456789") = 0xBB3D, and is 0 for empty data.
export function Crc16(Data: Buffer): number {
  let Crc = 0;
  for (const Byte of Data) {
    Crc ^= Byte;
    for (let Bit = 0; Bit < 8; Bit++) {
      Crc = Crc & 1 ? (Crc >>> 1) ^ 0xa001 : Crc >>> 1;
    }
  }
  return Crc & 0xffff;
}

export function BuildFrame(Cmd: number, Cookie: number, AnswerPort: number, Data: Buffer): Buffer {
  const Out = Buffer.alloc(12 + Data.length);
  Out[0] = STX;
  Out[1] = Cmd & 0xff;
  Out.writeUInt16LE(Cookie & 0xffff, 2);
  Out.writeUInt16LE(Data.length, 4);
  Out.writeUInt16LE(AnswerPort & 0xffff, 6);
  Data.copy(Out, 8);
  Out.writeUInt16LE(Crc16(Data), 8 + Data.length);
  Out[10 + Data.length] = ~Cmd & 0xff;
  Out[11 + Data.length] = ETX;
  return Out;
}

export interface PowersoftFrame {
  Cmd: number;
  Cookie: number;
  Data: Buffer;
}

// Decode one datagram. Null unless it is exactly one well-formed frame.
export function ParseFrame(Buf: Buffer): PowersoftFrame | null {
  if (!Buf || Buf.length < 12 || Buf[0] !== STX || Buf[Buf.length - 1] !== ETX) return null;
  const Count = Buf.readUInt16LE(4);
  if (Buf.length !== 12 + Count) return null;
  const Cmd = Buf.readUInt8(1);
  if (Buf[10 + Count] !== (~Cmd & 0xff)) return null;
  return { Cmd, Cookie: Buf.readUInt16LE(2), Data: Buf.subarray(8, 8 + Count) };
}

// --- Answer decoders ----------------------------------------------------------

function CString(Data: Buffer, Offset: number, Size: number): string {
  const Slice = Data.subarray(Offset, Offset + Size);
  const End = Slice.indexOf(0);
  return Slice.subarray(0, End < 0 ? Slice.length : End)
    .toString('latin1')
    .trim();
}

export interface PowersoftInfo {
  Manufacturer: string;
  Family: string;
  Model: string;
  Serial: string;
}

export function ParseInfo(Data: Buffer): PowersoftInfo | null {
  if (Data.length < 128) return null;
  return {
    Manufacturer: CString(Data, 0, 32),
    Family: CString(Data, 32, 32),
    Model: CString(Data, 64, 32),
    Serial: CString(Data, 96, 32),
  };
}

// STANDBY answer -> true = in standby, false = operative, null = invalid.
export function ParseStandby(Data: Buffer): boolean | null {
  if (Data.length < 2 || Data[0] !== 1) return null;
  if (Data[1] === 1) return true;
  if (Data[1] === 2) return false;
  return null;
}

export interface PowersoftGainsMutes {
  NumChannels: number;
  OutGainDb: number[];
  OutMuted: boolean[];
}

export function ParseReadGm(Data: Buffer): PowersoftGainsMutes | null {
  if (Data.length < 52 || Data[0] !== 1) return null;
  const NumChannels = Math.min(Data.readUInt8(1), MAX_CHANNELS);
  const OutGainDb: number[] = [];
  const OutMuted: boolean[] = [];
  for (let I = 0; I < NumChannels; I++) {
    OutGainDb.push(Data.readInt16LE(20 + I * 2) / 100);
    OutMuted.push(Data[44 + I] !== 0);
  }
  return { NumChannels, OutGainDb, OutMuted };
}

export interface PowersoftAlarms {
  Gpio: number;
  Global: number;
  ChannelWords: number[];
}

export function ParseAlarms2(Data: Buffer): PowersoftAlarms | null {
  if (Data.length < 8 || Data[0] !== 1) return null;
  const ChannelWords: number[] = [];
  for (let I = 0; I < MAX_CHANNELS && 8 + I * 4 + 4 <= Data.length; I++) {
    ChannelWords.push(Data.readUInt32LE(8 + I * 4));
  }
  return { Gpio: Data.readUInt8(1), Global: Data.readUInt32LE(4), ChannelWords };
}

export function GlobalAlarmNames(Word: number): string[] {
  return GLOBAL_ALARM_BITS.filter(([Bit]) => (Word >>> Bit) & 1).map(([, Label]) => Label);
}

export function ChannelFaultNames(Word: number): string[] {
  return CHANNEL_FAULT_BITS.filter(([Bit]) => (Word >>> Bit) & 1).map(([, Label]) => Label);
}

// --- Requests ---------------------------------------------------------------

export interface PowersoftRequest {
  Cmd: number;
  Data: Buffer;
}

// A request framed under its cookie, kept until it is answered: its index in
// the list it came from and the frame every resend repeats.
interface OutstandingRequest {
  Index: number;
  Cmd: number;
  Frame: Buffer;
}

// Frame each request into Pending, keyed by consecutive cookies from a random
// start. A resend repeats the frame, so it carries the SAME cookie.
function QueueRequests(
  Pending: Map<number, OutstandingRequest>,
  Requests: PowersoftRequest[],
  AnswerPort: number
): void {
  let Cookie = Math.floor(Math.random() * 0x10000);
  Requests.forEach((Request, Index) => {
    Cookie = (Cookie + 1) & 0xffff;
    Pending.set(Cookie, {
      Index,
      Cmd: Request.Cmd,
      Frame: BuildFrame(Request.Cmd, Cookie, AnswerPort, Request.Data),
    });
  });
}

// The outstanding request a frame answers (its cookie, and the complement of
// its cmd), taken out of Pending; null for a stale or unsolicited frame.
function TakeAnswered(
  Pending: Map<number, OutstandingRequest>,
  Frame: PowersoftFrame
): OutstandingRequest | null {
  const Request = Pending.get(Frame.Cookie);
  if (!Request || Frame.Cmd !== (~Request.Cmd & 0xff)) return null;
  Pending.delete(Frame.Cookie);
  return Request;
}

// --- Probe ------------------------------------------------------------------

export interface PowersoftChannel {
  Channel: number;
  Muted: boolean | null;
  GainDb: number | null;
  Clip: boolean | null;
  Faults: string[];
}

export interface PowersoftSnapshot {
  LatencyMs: number;
  // INFO answered with the 128-byte identity block.
  IsAmplifier: boolean;
  Manufacturer: string | null;
  Family: string | null;
  Model: string | null;
  Serial: string | null;
  // true = standby (not operative), false = operative, null = not read.
  Standby: boolean | null;
  NumChannels: number | null;
  AlarmsRead: boolean;
  GlobalAlarms: string[];
  GpioAlarms: number | null;
  Channels: PowersoftChannel[];
}

export type PowersoftProbeOutcome =
  | { Reachable: true; Snapshot: PowersoftSnapshot }
  | { Reachable: false; Error: string; Refused: boolean };

export interface PowersoftProbeWants {
  Alarms: boolean;
}

// One probe's progress, shared by the handlers below.
interface PowersoftProbeState {
  StartedAt: number;
  InfoAt: number | null;
  AnyReply: boolean;
  Gm: PowersoftGainsMutes | null;
  Alarms: PowersoftAlarms | null;
  Snap: PowersoftSnapshot;
  // Outstanding requests keyed by cookie; each is re-sent until answered.
  Pending: Map<number, OutstandingRequest>;
}

// The probe's reads, in send order.
function ProbeRequests(Wants: PowersoftProbeWants): PowersoftRequest[] {
  const Requests: PowersoftRequest[] = [
    { Cmd: CMD.INFO, Data: Buffer.alloc(0) },
    // ON_OFF_READ = 0: read the standby state WITHOUT changing it.
    { Cmd: CMD.STANDBY, Data: Buffer.from([0, 0, 0, 0]) },
    { Cmd: CMD.READGM, Data: Buffer.alloc(0) },
  ];
  if (Wants.Alarms) Requests.push({ Cmd: CMD.READALLALARMS2, Data: Buffer.alloc(0) });
  return Requests;
}

function BuildChannels(State: PowersoftProbeState): void {
  const { Gm, Alarms, Snap } = State;
  const Count = Gm ? Gm.NumChannels : Alarms ? Alarms.ChannelWords.length : 0;
  Snap.NumChannels = Gm ? Gm.NumChannels : null;
  Snap.Channels = [];
  for (let I = 0; I < Count; I++) {
    const Word = Alarms && I < Alarms.ChannelWords.length ? Alarms.ChannelWords[I] : null;
    Snap.Channels.push({
      Channel: I + 1,
      Muted: Gm ? (Gm.OutMuted[I] ?? null) : null,
      GainDb: Gm ? (Gm.OutGainDb[I] ?? null) : null,
      Clip: Word == null ? null : ((Word >>> CLIP_BIT) & 1) === 1,
      Faults: Word == null ? [] : ChannelFaultNames(Word),
    });
  }
  if (Alarms) {
    Snap.AlarmsRead = true;
    Snap.GlobalAlarms = GlobalAlarmNames(Alarms.Global);
    Snap.GpioAlarms = Alarms.Gpio;
  }
}

function Reached(State: PowersoftProbeState): PowersoftProbeOutcome {
  BuildChannels(State);
  State.Snap.LatencyMs = (State.InfoAt ?? Date.now()) - State.StartedAt;
  return { Reachable: true, Snapshot: State.Snap };
}

function OnFrame(State: PowersoftProbeState, Frame: PowersoftFrame): void {
  const Request = TakeAnswered(State.Pending, Frame);
  if (!Request) return; // stale or unsolicited
  // A request the amplifier answered with answer_ok != 1 is still answered:
  // waiting for a better reply would only burn the budget.
  const Snap = State.Snap;
  if (Request.Cmd === CMD.INFO) {
    const Info = ParseInfo(Frame.Data);
    if (Info) {
      State.InfoAt = Date.now();
      Snap.IsAmplifier = true;
      Snap.Manufacturer = Info.Manufacturer || null;
      Snap.Family = Info.Family || null;
      Snap.Model = Info.Model || null;
      Snap.Serial = Info.Serial || null;
    }
  } else if (Request.Cmd === CMD.STANDBY) {
    Snap.Standby = ParseStandby(Frame.Data);
  } else if (Request.Cmd === CMD.READGM) {
    State.Gm = ParseReadGm(Frame.Data);
  } else if (Request.Cmd === CMD.READALLALARMS2) {
    State.Alarms = ParseAlarms2(Frame.Data);
  }
}

export function QueryPowersoft(
  Config: PowersoftConfig,
  Wants: PowersoftProbeWants
): Promise<PowersoftProbeOutcome> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const ResendMs = Math.max(MIN_RESEND_MS, Math.floor(BudgetMs / 4));
  const State: PowersoftProbeState = {
    StartedAt: Date.now(),
    InfoAt: null,
    AnyReply: false,
    Gm: null,
    Alarms: null,
    Snap: {
      LatencyMs: 0,
      IsAmplifier: false,
      Manufacturer: null,
      Family: null,
      Model: null,
      Serial: null,
      Standby: null,
      NumChannels: null,
      AlarmsRead: false,
      GlobalAlarms: [],
      GpioAlarms: null,
      Channels: [],
    },
    Pending: new Map(),
  };

  return RunUdpProbe<PowersoftProbeOutcome>({
    Address: Config.Address,
    Port: Config.Port,
    DeadlineMs: BudgetMs,
    OnConnect: (Session) => {
      if (Session.Settled) return;
      State.StartedAt = Date.now();
      QueueRequests(State.Pending, ProbeRequests(Wants), Session.Socket.address().port);
      const SendPending = (): void => {
        for (const Request of State.Pending.values()) Session.Send(Request.Frame);
      };
      SendPending();
      Session.StartResending(SendPending, ResendMs);
    },
    OnMessage: (Buf, Session) => {
      State.AnyReply = true;
      const Frame = ParseFrame(Buf);
      if (Frame) OnFrame(State, Frame);
      if (!State.Pending.size) Session.Finish(Reached(State));
    },
    // ICMP port-unreachable surfaces as ECONNREFUSED on a connected UDP socket:
    // the host is up, nothing is listening. Once the fingerprint is in, a late
    // error cannot unmake it.
    OnSocketError: (Err) =>
      State.InfoAt != null
        ? Reached(State)
        : {
            Reachable: false,
            Error: ErrorMessage(Err),
            Refused: (Err && Err.code) === 'ECONNREFUSED',
          },
    // Something answered: report what was read. Without a valid INFO answer
    // the responder is not a Powersoft amplifier, which EvaluateHealth says.
    OnDeadline: () =>
      State.InfoAt != null || State.AnyReply
        ? Reached(State)
        : { Reachable: false, Error: `No reply within ${BudgetMs}ms`, Refused: false },
    OnThrow: (Message) => ({ Reachable: false, Error: Message, Refused: false }),
  });
}

// --- Action exchange ---------------------------------------------------------

export type PowersoftExchange =
  { Ok: true; Answers: Array<Buffer | null> } | { Ok: false; Error: string };

// Send every request at once and collect each answer's data (null when that
// one was never answered). Resolves when all are answered or the budget ends.
export function ExchangePowersoft(
  Config: PowersoftConfig,
  Requests: PowersoftRequest[],
  BudgetMs: number
): Promise<PowersoftExchange> {
  const Budget = Math.max(200, BudgetMs | 0);
  const ResendMs = Math.max(MIN_RESEND_MS, Math.floor(Budget / 4));
  const Answers: Array<Buffer | null> = Requests.map(() => null);
  // Outstanding requests keyed by cookie: its index in Requests and its frame.
  const Pending = new Map<number, OutstandingRequest>();

  return RunUdpProbe<PowersoftExchange>({
    Address: Config.Address,
    Port: Config.Port,
    DeadlineMs: Budget,
    OnConnect: (Session) => {
      if (Session.Settled) return;
      QueueRequests(Pending, Requests, Session.Socket.address().port);
      if (!Pending.size) {
        Session.Finish({ Ok: true, Answers });
        return;
      }
      const SendAll = (): void => {
        for (const Request of Pending.values()) Session.Send(Request.Frame);
      };
      SendAll();
      Session.StartResending(SendAll, ResendMs);
    },
    OnMessage: (Buf, Session) => {
      const Frame = ParseFrame(Buf);
      if (!Frame) return;
      const Request = TakeAnswered(Pending, Frame);
      if (!Request) return;
      Answers[Request.Index] = Frame.Data;
      if (!Pending.size) Session.Finish({ Ok: true, Answers });
    },
    OnSocketError: (Err) => ({
      Ok: false,
      Error:
        (Err && Err.code) === 'ECONNREFUSED'
          ? `Nothing is listening on UDP ${Config.Port}`
          : ErrorMessage(Err),
    }),
    OnDeadline: () =>
      Answers.some((Answer) => Answer != null)
        ? { Ok: true, Answers }
        : { Ok: false, Error: `No reply within ${Budget}ms` },
    OnThrow: (Message) => ({ Ok: false, Error: Message }),
  });
}
