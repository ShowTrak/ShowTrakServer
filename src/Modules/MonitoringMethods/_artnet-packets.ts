// Art-Net packet codecs for the artnet-* monitoring methods, re-exported by
// ./_artnet-shared (which owns the socket): the header every packet shares, then
// ArtDmx, ArtPoll, ArtPollReply and ArtTimeCode. Pure functions over Buffers;
// nothing here touches the network or keeps state. Field offsets are from the
// Art-Net 4 specification (Artistic Licence, document revision 1.4dp,
// 23/10/2025).
import { NormalizeAddress } from './_udp-receiver-shared';

// --- Packet header -----------------------------------------------------------

export const ARTNET_PACKET_IDENTIFIER = Buffer.from([
  0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00,
]); // "Art-Net\0"
export const OP_POLL = 0x2000;
export const OP_POLL_REPLY = 0x2100;
export const OP_DMX = 0x5000; // OpOutput / OpDmx
export const OP_TIMECODE = 0x9700;
// Current Art-Net protocol revision; ArtDmx was introduced at 14 and the spec
// tells controllers to ignore nodes reporting anything lower.
export const PROTOCOL_VERSION = 14;

const OFFSET_ID = 0;
const OFFSET_OPCODE = 8; // uint16, transmitted low byte first
const OFFSET_PROTVER = 10; // uint16, big-endian (absent from ArtPollReply)
const HEADER_LENGTH = 10; // ID + OpCode: enough to dispatch

// Valid Port-Address range: Net (7 bits) << 8 | SubUni (8 bits) = 0..32767.
export const MIN_UNIVERSE = 0;
export const MAX_UNIVERSE = 32767;

// The OpCode of a datagram carrying the Art-Net identifier, or null for anything
// else (other protocols, runts).
export function ReadOpCode(Msg: unknown): number | null {
  if (!Buffer.isBuffer(Msg) || Msg.length < HEADER_LENGTH) return null;
  if (
    Msg.compare(
      ARTNET_PACKET_IDENTIFIER,
      0,
      ARTNET_PACKET_IDENTIFIER.length,
      OFFSET_ID,
      OFFSET_ID + ARTNET_PACKET_IDENTIFIER.length
    ) !== 0
  ) {
    return null;
  }
  return Msg.readUInt16LE(OFFSET_OPCODE);
}

// --- ArtDmx ------------------------------------------------------------------

const DMX_OFFSET_SEQUENCE = 12;
export const DMX_OFFSET_SUBUNI = 14; // low byte of the 15-bit Port-Address
export const DMX_OFFSET_NET = 15; // high 7 bits of the 15-bit Port-Address
// The 18-byte header is the minimum; the DMX slots that follow are optional to us.
export const DMX_MIN_LENGTH = 18;

export interface ArtnetSource {
  Address: string;
  Sequence: number;
  Universe: number;
  LastSeenAt: number;
}

// Parse an inbound datagram as an ArtDmx packet. Returns null for anything that
// is not a well-formed ArtDmx packet (ArtPoll, ArtPollReply, other protocols,
// runts).
export function ParseArtnetPacket(Msg: Buffer, SourceAddress: string): ArtnetSource | null {
  if (!Buffer.isBuffer(Msg) || Msg.length < DMX_MIN_LENGTH) return null;
  if (ReadOpCode(Msg) !== OP_DMX) return null;
  if (Msg.readUInt16BE(OFFSET_PROTVER) < PROTOCOL_VERSION) return null;

  const SubUni = Msg[DMX_OFFSET_SUBUNI]!; // in range: length checked >= DMX_MIN_LENGTH above
  const Net = Msg[DMX_OFFSET_NET]! & 0x7f; // in range: length checked >= DMX_MIN_LENGTH above
  const Universe = (Net << 8) | SubUni;

  return {
    Address: NormalizeAddress(SourceAddress),
    Sequence: Msg[DMX_OFFSET_SEQUENCE]!, // in range: length checked >= DMX_MIN_LENGTH above
    Universe,
    LastSeenAt: Date.now(),
  };
}

// --- ArtPoll -----------------------------------------------------------------

// Build the 22-byte Art-Net 4 ArtPoll. Every optional field is zero:
//   Flags = 0x00:   targeted mode off (we want the node whatever it is patched to),
//                   no diagnostics, and bit 1 clear: "only send ArtPollReply in
//                   response to an ArtPoll", so we never ask the node to start
//                   sending us unsolicited replies. ArtPoll is the discovery packet
//                   every controller sends every 2.5–3 s; it changes no
//                   configuration on the node.
//   DiagPriority, TargetPortAddress Top/Bottom, EstaMan, Oem = 0 (unknown).
export function BuildArtPoll(): Buffer {
  const Buf = Buffer.alloc(22);
  ARTNET_PACKET_IDENTIFIER.copy(Buf, 0);
  Buf.writeUInt16LE(OP_POLL, OFFSET_OPCODE);
  Buf.writeUInt16BE(PROTOCOL_VERSION, OFFSET_PROTVER);
  return Buf;
}

// --- ArtPollReply ------------------------------------------------------------
//
// Byte offsets of the ArtPollReply fields (Art-Net 4, fields 1–54; 239 bytes in
// full). The spec obliges consumers to accept replies of 207 bytes or more with
// missing fields read as zero, and older Art-Net II/3 nodes send shorter or
// zero-filled tails, so every read below is length-guarded.
const PR = {
  IpAddress: 10, // [4]
  VersInfoH: 16,
  VersInfoL: 17,
  NetSwitch: 18, // bits 14-8 of the Port-Address in the low 7 bits
  SubSwitch: 19, // bits 7-4 of the Port-Address in the low 4 bits
  OemHi: 20,
  OemLo: 21,
  UbeaVersion: 22,
  Status1: 23,
  EstaManLo: 24, // NB: Lo byte first in ArtPollReply
  EstaManHi: 25,
  ShortName: 26, // [18] null-terminated ("PortName" in the spec)
  LongName: 44, // [64]
  NodeReport: 108, // [64]
  NumPortsHi: 172,
  NumPortsLo: 173,
  PortTypes: 174, // [4]
  GoodInput: 178, // [4]
  GoodOutputA: 182, // [4]
  SwIn: 186, // [4] bits 3-0 of each input port's Port-Address
  SwOut: 190, // [4] bits 3-0 of each output port's Port-Address
  AcnPriority: 194,
  SwMacro: 195,
  SwRemote: 196,
  Style: 200,
  Mac: 201, // [6] Hi..Lo
  BindIp: 207, // [4]
  BindIndex: 211,
  Status2: 212,
  GoodOutputB: 213, // [4]
  Status3: 217,
} as const;
const SHORT_NAME_LENGTH = 18;
const LONG_NAME_LENGTH = 64;
const NODE_REPORT_LENGTH = 64;
const PORT_COUNT = 4; // the per-reply port arrays are fixed at four entries

// PortTypes bits 5-0.
const PORT_PROTOCOLS: Record<number, string> = {
  0: 'DMX512',
  1: 'MIDI',
  2: 'Avab',
  3: 'Colortran CMX',
  4: 'ADB 62.5',
  5: 'Art-Net',
  6: 'DALI',
};

// Table 4: Style codes.
export const STYLE_CODES: Record<number, string> = {
  0: 'Node',
  1: 'Controller',
  2: 'Media server',
  3: 'Network router',
  4: 'Backup device',
  5: 'Configuration tool',
  6: 'Visualiser',
};

export interface ArtPollReplyPort {
  // 0-3 within this reply (the spec's per-reply port arrays are four long).
  Slot: number;
  PortType: number;
  CanOutput: boolean; // PortTypes bit 7
  CanInput: boolean; // PortTypes bit 6
  Protocol: string;
  GoodInput: number;
  GoodOutputA: number;
  // Null when the reply is too short to carry GoodOutputB (pre-Art-Net 4).
  GoodOutputB: number | null;
  InputUniverse: number;
  OutputUniverse: number;
}

export interface ArtPollReply {
  // The datagram's source IP: what a check matches the target Address against.
  Address: string;
  // The IP the node reports in the packet (field 3). Usually equal to Address.
  ReportedIp: string;
  BindIndex: number;
  BindIp: string | null;
  VersInfoH: number;
  VersInfoL: number;
  NetSwitch: number;
  SubSwitch: number;
  Oem: number;
  EstaMan: number;
  UbeaVersion: number;
  Status1: number;
  Status2: number | null;
  Status3: number | null;
  ShortName: string;
  LongName: string;
  NodeReport: string;
  NumPorts: number;
  Ports: ArtPollReplyPort[];
  Style: number | null;
  Mac: string | null;
  Length: number;
  ReceivedAt: number;
}

function ByteAt(Msg: Buffer, Offset: number): number | null {
  return Offset < Msg.length ? Msg[Offset]! : null; // in range: bounds checked
}

// A fixed-length, null-terminated ASCII field, clamped to what the packet holds.
// Non-printable bytes are dropped so a corrupt field cannot inject control codes.
function ReadCString(Msg: Buffer, Offset: number, Size: number): string {
  if (Offset >= Msg.length) return '';
  const End = Math.min(Msg.length, Offset + Size);
  let Text = '';
  for (let I = Offset; I < End; I++) {
    const Byte = Msg[I]!; // in range: I < End <= Msg.length
    if (Byte === 0) break;
    if (Byte >= 0x20 && Byte !== 0x7f) Text += String.fromCharCode(Byte);
  }
  return Text.trim();
}

function ReadIp(Msg: Buffer, Offset: number): string | null {
  if (Offset + 4 > Msg.length) return null;
  return `${Msg[Offset]}.${Msg[Offset + 1]}.${Msg[Offset + 2]}.${Msg[Offset + 3]}`;
}

// Combine the Net/Sub-Net switches with a port's low nibble into the 15-bit
// Port-Address (Net bits 14-8, Sub-Net bits 7-4, Universe bits 3-0).
export function PortAddress(NetSwitch: number, SubSwitch: number, Sw: number): number {
  return ((NetSwitch & 0x7f) << 8) | ((SubSwitch & 0x0f) << 4) | (Sw & 0x0f);
}

// Parse an inbound datagram as an ArtPollReply. Returns null for anything that
// is not one. Fields beyond the end of a short reply are reported as absent
// (null / empty) rather than guessed.
export function ParseArtPollReply(
  Msg: Buffer,
  SourceAddress: string,
  Now: number = Date.now()
): ArtPollReply | null {
  if (ReadOpCode(Msg) !== OP_POLL_REPLY) return null;
  // Need at least the IP, port, firmware and switch fields to call it a reply.
  if (Msg.length < PR.SubSwitch + 1) return null;

  const Byte = (Offset: number): number => ByteAt(Msg, Offset) ?? 0;
  const NetSwitch = Byte(PR.NetSwitch);
  const SubSwitch = Byte(PR.SubSwitch);

  // Ports: only when every per-port array (up to SwOut) is present, and only the
  // slots whose PortTypes declare a direction. NumPorts is advisory (the spec
  // notes the information is implicit in PortTypes), and nodes commonly report
  // four slots with only some populated.
  const Ports: ArtPollReplyPort[] = [];
  const HasGoodOutputB = Msg.length >= PR.GoodOutputB + PORT_COUNT;
  if (Msg.length >= PR.SwOut + PORT_COUNT) {
    for (let Slot = 0; Slot < PORT_COUNT; Slot++) {
      const PortType = Byte(PR.PortTypes + Slot);
      const CanOutput = (PortType & 0x80) !== 0;
      const CanInput = (PortType & 0x40) !== 0;
      if (!CanOutput && !CanInput) continue;
      const ProtocolCode = PortType & 0x3f;
      Ports.push({
        Slot,
        PortType,
        CanOutput,
        CanInput,
        Protocol: PORT_PROTOCOLS[ProtocolCode] ?? `Protocol ${ProtocolCode}`,
        GoodInput: Byte(PR.GoodInput + Slot),
        GoodOutputA: Byte(PR.GoodOutputA + Slot),
        GoodOutputB: HasGoodOutputB ? Byte(PR.GoodOutputB + Slot) : null,
        InputUniverse: PortAddress(NetSwitch, SubSwitch, Byte(PR.SwIn + Slot)),
        OutputUniverse: PortAddress(NetSwitch, SubSwitch, Byte(PR.SwOut + Slot)),
      });
    }
  }

  let Mac: string | null = null;
  if (Msg.length >= PR.Mac + 6) {
    const Bytes = Array.from(Msg.subarray(PR.Mac, PR.Mac + 6));
    // "Set to zero if node cannot supply this information."
    if (Bytes.some((B) => B !== 0)) {
      Mac = Bytes.map((B) => B.toString(16).padStart(2, '0')).join(':');
    }
  }

  const BindIp = ReadIp(Msg, PR.BindIp);
  return {
    Address: NormalizeAddress(SourceAddress),
    ReportedIp: ReadIp(Msg, PR.IpAddress) ?? '',
    // 0 and 1 both mean "root device"; normalise so a merge keys them together.
    BindIndex: Math.max(1, Byte(PR.BindIndex)),
    BindIp: BindIp && BindIp !== '0.0.0.0' ? BindIp : null,
    VersInfoH: Byte(PR.VersInfoH),
    VersInfoL: Byte(PR.VersInfoL),
    NetSwitch: NetSwitch & 0x7f,
    SubSwitch: SubSwitch & 0x0f,
    Oem: (Byte(PR.OemHi) << 8) | Byte(PR.OemLo),
    EstaMan: (Byte(PR.EstaManHi) << 8) | Byte(PR.EstaManLo),
    UbeaVersion: Byte(PR.UbeaVersion),
    Status1: Byte(PR.Status1),
    Status2: ByteAt(Msg, PR.Status2),
    Status3: ByteAt(Msg, PR.Status3),
    ShortName: ReadCString(Msg, PR.ShortName, SHORT_NAME_LENGTH),
    LongName: ReadCString(Msg, PR.LongName, LONG_NAME_LENGTH),
    NodeReport: ReadCString(Msg, PR.NodeReport, NODE_REPORT_LENGTH),
    NumPorts: (Byte(PR.NumPortsHi) << 8) | Byte(PR.NumPortsLo),
    Ports,
    Style: ByteAt(Msg, PR.Style),
    Mac,
    Length: Msg.length,
    ReceivedAt: Now,
  };
}

// --- ArtTimeCode -------------------------------------------------------------
//
// 19 bytes: ID[8] OpCode ProtVerHi ProtVerLo Filler1 StreamId Frames Seconds
// Minutes Hours Type. StreamId (Art-Net 4; formerly a filler, so legacy senders
// send 0) distinguishes parallel streams, 0x00 being the master.
const TC = {
  StreamId: 13,
  Frames: 14,
  Seconds: 15,
  Minutes: 16,
  Hours: 17,
  Type: 18,
} as const;
const TIMECODE_LENGTH = 19;

export const TIMECODE_TYPES: Record<number, { Label: string; Fps: number; DropFrame: boolean }> = {
  0: { Label: 'Film 24 fps', Fps: 24, DropFrame: false },
  1: { Label: 'EBU 25 fps', Fps: 25, DropFrame: false },
  2: { Label: 'Drop-frame 29.97 fps', Fps: 29.97, DropFrame: true },
  3: { Label: 'SMPTE 30 fps', Fps: 30, DropFrame: false },
};

export interface ArtTimecodePacket {
  Address: string;
  StreamId: number;
  Hours: number;
  Minutes: number;
  Seconds: number;
  Frames: number;
  Type: number;
}

// Parse an inbound datagram as an ArtTimeCode packet. The protocol version is
// deliberately NOT enforced: the packet carries nothing version-dependent and
// rejecting a generator over a header detail would report running timecode as
// absent. Out-of-range fields are rejected as corrupt.
export function ParseArtTimeCode(Msg: Buffer, SourceAddress: string): ArtTimecodePacket | null {
  if (ReadOpCode(Msg) !== OP_TIMECODE) return null;
  if (Msg.length < TIMECODE_LENGTH) return null;
  const Hours = Msg[TC.Hours]!; // in range: length checked >= TIMECODE_LENGTH above
  const Minutes = Msg[TC.Minutes]!; // in range: as above
  const Seconds = Msg[TC.Seconds]!; // in range: as above
  const Frames = Msg[TC.Frames]!; // in range: as above
  const Type = Msg[TC.Type]!; // in range: as above
  if (Hours > 23 || Minutes > 59 || Seconds > 59 || Frames > 29) return null;
  return {
    Address: NormalizeAddress(SourceAddress),
    StreamId: Msg[TC.StreamId]!, // in range: as above
    Hours,
    Minutes,
    Seconds,
    Frames,
    Type,
  };
}

// HH:MM:SS:FF, with ';' before the frames for drop-frame (the SMPTE convention).
export function FormatTimecode(T: {
  Hours: number;
  Minutes: number;
  Seconds: number;
  Frames: number;
  Type: number;
}): string {
  const P = (N: number): string => String(N).padStart(2, '0');
  const Sep = TIMECODE_TYPES[T.Type]?.DropFrame ? ';' : ':';
  return `${P(T.Hours)}:${P(T.Minutes)}:${P(T.Seconds)}${Sep}${P(T.Frames)}`;
}
