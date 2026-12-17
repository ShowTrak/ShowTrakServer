// d&b amplifier protocol (the notes are in ./dbaudio-amp): the object map and
// AES70 method IDs, the connection settings, the read-only conversation, and
// the runner that tries each candidate port in turn for the probe and the
// actions alike.
import {
  ONO_DEVICE_MANAGER,
  ReadBoolean,
  ReadModelDescription,
  ReadOcaString,
  ReadUint16,
  ReadUint8,
  RunOcp1Session,
  type GetReply,
  type Ocp1Call,
  type Ocp1Probe,
} from './_aes70-shared';
import type { MonitoringTargetLike } from './types';

export const DEFAULT_TIMEOUT_MS = 4000;
const PORT_DX = 30013;
const PORT_DY = 50014;
export const CHANNEL_LETTERS = ['A', 'B', 'C', 'D'];

export type Family = 'dxdy' | '5d';
export type ModelSetting = 'auto' | 'dx' | 'dy' | '5d';

interface FamilyObjects {
  PwrOn: number;
  Isp: number;
  Gr: number;
  Ovl: number;
}

export const OBJECTS: Record<Family, FamilyObjects> = {
  dxdy: { PwrOn: 0x100, Isp: 0x400, Gr: 0x401, Ovl: 0x402 },
  '5d': { PwrOn: 0x101, Isp: 0x401, Gr: 0x402, Ovl: 0x403 },
};
export const CONFIG_MUTE = 0x205;

// AES70 method IDs (DefLevel, MethodIndex), per AES70.js ControlClasses.
const DM_GET_SERIAL = [3, 3] as const;
const DM_GET_NAME = [3, 4] as const;
export const DM_GET_MODEL = [3, 6] as const;
const DM_GET_STATE = [3, 13] as const;
const SWITCH_GET_POSITION = [4, 1] as const;
export const SWITCH_SET_POSITION = [4, 2] as const;
const MUTE_GET_STATE = [4, 1] as const;
export const MUTE_SET_STATE = [4, 2] as const;
const BOOLEAN_SENSOR_GET_READING = [5, 1] as const;
// OcaMuteState.
export const MUTE_STATE_MUTED = 1;
export const MUTE_STATE_UNMUTED = 2;

// --- Config ------------------------------------------------------------------

export interface AmpConfig {
  Address: string;
  Model: ModelSetting;
  // 0 = the model's usual port (both, in order, for auto).
  Port: number;
  TimeoutMs: number;
}

const MODELS: ModelSetting[] = ['auto', 'dx', 'dy', '5d'];

export function ParseConfig(Target: MonitoringTargetLike): AmpConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number(Cfg.Port);
  const Timeout = Number(Cfg.Timeout);
  const Model = String(Cfg.Model == null ? 'auto' : Cfg.Model).toLowerCase() as ModelSetting;
  return {
    Address: Target && Target.Address ? String(Target.Address).trim() : '',
    Model: MODELS.includes(Model) ? Model : 'auto',
    Port: Number.isFinite(Port) && Port > 0 ? Port | 0 : 0,
    TimeoutMs: Number.isFinite(Timeout) && Timeout > 0 ? Timeout : DEFAULT_TIMEOUT_MS,
  };
}

// The ports to try, in order, for this configuration.
export function PortsFor(Config: AmpConfig): number[] {
  if (Config.Port) return [Config.Port];
  if (Config.Model === 'dx') return [PORT_DX];
  if (Config.Model === 'dy' || Config.Model === '5d') return [PORT_DY];
  return [PORT_DX, PORT_DY];
}

// --- Pure protocol helpers ---------------------------------------------------

export function AmpONo(Channel: number, BoxAndObject: number): number {
  return ((1 << 28) | ((Channel & 0x1f) << 15) | (BoxAndObject & 0x7fff)) >>> 0;
}

// The 5D has its own object layout; every other model shares one. Only a
// "5D" token in the model name selects it (inferred: the name format is not
// documented, so "5D" anywhere as a word is accepted).
export function DetectFamily(ModelName: string | null): Family {
  return ModelName && /(^|[^0-9a-z])5d($|[^0-9a-z])/i.test(ModelName) ? '5d' : 'dxdy';
}

export function FamilyFor(Model: ModelSetting, ModelName: string | null): Family {
  if (Model === '5d') return '5d';
  if (Model === 'dx' || Model === 'dy') return 'dxdy';
  return DetectFamily(ModelName);
}

// A read value, or the reason it is missing.
export interface Reading<T> {
  Value: T | null;
  Error?: string;
}

// The amplifier's refusal in plain words.
const NOT_FOUND = 'object not found on this amplifier';
export function ReplyError(Error: string): string {
  return Error === 'BadONo' ? NOT_FOUND : Error;
}

// A missing power object is what the wrong object layout produces (a 5D read
// as a D80, or the reverse), so that one points at the model setting.
export function PowerError(Error: string): string {
  return Error === NOT_FOUND ? `${NOT_FOUND}; check the amplifier model setting` : Error;
}

function FromReply<T>(Reply: GetReply, Parse: (Params: Buffer) => T | null): Reading<T> {
  if (!Reply.Ok) return { Value: null, Error: ReplyError(Reply.Error) };
  const Value = Parse(Reply.Params);
  return Value == null ? { Value: null, Error: 'Unreadable reply' } : { Value };
}

export interface ChannelReading {
  Channel: string;
  Muted: Reading<boolean>;
  SignalPresent: Reading<boolean>;
  GainReduction: Reading<boolean>;
  Overload: Reading<boolean>;
}

export interface AmpSnapshot {
  Manufacturer: string | null;
  Model: string | null;
  FirmwareVersion: string | null;
  DeviceName: string | null;
  SerialNumber: string | null;
  // OcaDeviceState bitset; null when the amplifier does not implement it.
  DeviceState: number | null;
  Family: Family | null;
  Power: Reading<boolean>;
  Channels: ChannelReading[];
}

function EmptySnapshot(): AmpSnapshot {
  return {
    Manufacturer: null,
    Model: null,
    FirmwareVersion: null,
    DeviceName: null,
    SerialNumber: null,
    DeviceState: null,
    Family: null,
    Power: { Value: null, Error: 'Not read' },
    Channels: [],
  };
}

// Mute enum: 1 = Muted, 2 = Unmuted (AES70 OcaMuteState). Anything else is unknown.
function ParseMute(Params: Buffer): boolean | null {
  const Value = ReadUint8(Params);
  return Value === 1 ? true : Value === 2 ? false : null;
}

function ParsePower(Params: Buffer): boolean | null {
  const Position = ReadUint16(Params);
  return Position == null ? null : Position > 0;
}

function StringOf(Reply: GetReply): string | null {
  if (!Reply.Ok) return null;
  const Parsed = ReadOcaString(Reply.Params);
  return Parsed ? Parsed.Value : null;
}

// The read-only conversation. Every Get of a stage goes out at once and is
// matched by handle; stage 2 waits for the model only to pick the layout.
async function ReadAmp(Call: Ocp1Call, Model: ModelSetting, Snapshot: AmpSnapshot): Promise<void> {
  const [Desc, Name, Serial, State] = await Promise.all([
    Call(ONO_DEVICE_MANAGER, ...DM_GET_MODEL),
    Call(ONO_DEVICE_MANAGER, ...DM_GET_NAME),
    Call(ONO_DEVICE_MANAGER, ...DM_GET_SERIAL),
    Call(ONO_DEVICE_MANAGER, ...DM_GET_STATE),
  ]);
  const Description = Desc.Ok ? ReadModelDescription(Desc.Params) : null;
  if (Description) {
    Snapshot.Manufacturer = Description.Manufacturer;
    Snapshot.Model = Description.Name;
    Snapshot.FirmwareVersion = Description.Version;
  }
  Snapshot.DeviceName = StringOf(Name);
  Snapshot.SerialNumber = StringOf(Serial);
  Snapshot.DeviceState = State.Ok ? ReadUint16(State.Params) : null;

  const Family = FamilyFor(Model, Snapshot.Model);
  Snapshot.Family = Family;
  const Objects = OBJECTS[Family];
  const ReadChannel = async (Ch: number, Letter: string): Promise<ChannelReading> => {
    const [Mute, Isp, Gr, Ovl] = await Promise.all([
      Call(AmpONo(Ch, CONFIG_MUTE), ...MUTE_GET_STATE),
      Call(AmpONo(Ch, Objects.Isp), ...BOOLEAN_SENSOR_GET_READING),
      Call(AmpONo(Ch, Objects.Gr), ...BOOLEAN_SENSOR_GET_READING),
      Call(AmpONo(Ch, Objects.Ovl), ...BOOLEAN_SENSOR_GET_READING),
    ]);
    return {
      Channel: Letter,
      Muted: FromReply(Mute, ParseMute),
      SignalPresent: FromReply(Isp, (P) => ReadBoolean(P)),
      GainReduction: FromReply(Gr, (P) => ReadBoolean(P)),
      Overload: FromReply(Ovl, (P) => ReadBoolean(P)),
    };
  };
  const [Power, Channels] = await Promise.all([
    Call(AmpONo(0, Objects.PwrOn), ...SWITCH_GET_POSITION),
    Promise.all(CHANNEL_LETTERS.map((Letter, I) => ReadChannel(I + 1, Letter))),
  ]);
  Snapshot.Power = FromReply(Power, ParsePower);
  Snapshot.Channels = Channels;
}

export type AmpProbe =
  | { Reachable: false; Error: string; Refused: boolean }
  | {
      Reachable: true;
      LatencyMs: number;
      Port: number;
      IsAes70: boolean;
      Incomplete: boolean;
      Snapshot: AmpSnapshot;
    };

// Run Script against the amplifier, trying each candidate port in turn and
// moving on only when the previous one was refused (nothing listening). The
// whole attempt shares one budget. Fresh is called before each attempt so a
// script that records state starts clean on every port.
export async function RunOnAmp(
  Config: AmpConfig,
  Fresh: () => (Call: Ocp1Call) => Promise<void>
): Promise<{ Port: number; Probe: Ocp1Probe }> {
  const Ports = PortsFor(Config);
  const Deadline = Date.now() + Math.max(500, Config.TimeoutMs | 0);
  let Last: { Port: number; Probe: Ocp1Probe } = {
    Port: Ports[0] ?? 0,
    Probe: { Reachable: false, Error: 'No port to try', Refused: false },
  };
  for (const Port of Ports) {
    const Remaining = Deadline - Date.now();
    if (Remaining <= 0) break;
    const Probe = await RunOcp1Session(Config.Address, Port, Remaining, Fresh());
    if (Probe.Reachable) return { Port, Probe };
    Last = {
      Port,
      Probe: Ports.length > 1 ? { ...Probe, Error: `Port ${Port}: ${Probe.Error}` } : Probe,
    };
    if (!Probe.Refused) break;
  }
  return Last;
}

export async function QueryAmp(Config: AmpConfig): Promise<AmpProbe> {
  let Snapshot = EmptySnapshot();
  const { Port, Probe } = await RunOnAmp(Config, () => {
    Snapshot = EmptySnapshot();
    return (Call) => ReadAmp(Call, Config.Model, Snapshot);
  });
  if (!Probe.Reachable) return Probe;
  return {
    Reachable: true,
    LatencyMs: Probe.LatencyMs,
    Port,
    IsAes70: Probe.IsAes70,
    Incomplete: Probe.Incomplete,
    Snapshot,
  };
}

// --- Labels ------------------------------------------------------------------

export function JoinLetters(Letters: string[]): string {
  return Letters.length === 1 ? `channel ${Letters[0]}` : `channels ${Letters.join(', ')}`;
}
