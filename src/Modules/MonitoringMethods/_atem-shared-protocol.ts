// The ATEM wire protocol behind _atem-shared.ts (see there for the packet and
// command formats and their sources): the packet codec, the command parsers,
// the switcher state they fold into and the snapshot fields built from it.
// Pure: no sockets, no timers.

const HEADER_LENGTH = 12;
export const MAX_PACKET_ID = 1 << 15; // ATEM packet ids are 15 bits
const LENGTH_MASK = 0x07ff;
const MAX_INPUTS = 1024; // bound the input-name map against a misbehaving peer

export const PacketFlag = {
  AckRequest: 0x01,
  NewSessionId: 0x02,
  IsRetransmit: 0x04,
  RetransmitRequest: 0x08,
  AckReply: 0x10,
} as const;

// --- Packet codec (pure) ----------------------------------------------------

export interface AtemPacket {
  Flags: number;
  Length: number;
  SessionId: number;
  AckId: number;
  RemotePacketId: number;
  Payload: Buffer;
}

// Decode one datagram. Null for anything shorter than a header or whose length
// field disagrees with the datagram size; atem-connection drops those too.
export function ParsePacket(Packet: Buffer): AtemPacket | null {
  if (!Buffer.isBuffer(Packet) || Packet.length < HEADER_LENGTH) return null;
  const Word = Packet.readUInt16BE(0);
  const Length = Word & LENGTH_MASK;
  if (Length !== Packet.length) return null;
  return {
    Flags: Word >> 11,
    Length,
    SessionId: Packet.readUInt16BE(2),
    AckId: Packet.readUInt16BE(4),
    RemotePacketId: Packet.readUInt16BE(10),
    Payload: Packet.subarray(HEADER_LENGTH),
  };
}

// The 20-byte hello. Byte-for-byte atem-connection's COMMAND_CONNECT_HELLO
// (including the unexplained 0x3a at byte 9 and the 0x01 payload marker), except
// that the client session id is random, as openswitcher's protocol notes advise.
export function BuildHello(ClientSessionId: number): Buffer {
  const Buf = Buffer.from([
    0x10, 0x14, 0x53, 0xab, 0x00, 0x00, 0x00, 0x00, 0x00, 0x3a, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
  Buf.writeUInt16BE(ClientSessionId & 0xffff, 2);
  return Buf;
}

// A 12-byte ack: AckReply flag, the current session id, and the id being acked.
export function BuildAck(SessionId: number, AckId: number): Buffer {
  const Buf = Buffer.alloc(HEADER_LENGTH, 0);
  Buf.writeUInt16BE((PacketFlag.AckReply << 11) | HEADER_LENGTH, 0);
  Buf.writeUInt16BE(SessionId & 0xffff, 2);
  Buf.writeUInt16BE(AckId & 0xffff, 4);
  return Buf;
}

export interface AtemCommand {
  Name: string;
  Body: Buffer;
}

// Split a payload into commands. Stops at a length below the 8-byte header or
// running past the end (a truncated command is dropped rather than parsed short).
export function SplitCommands(Payload: Buffer): AtemCommand[] {
  const Out: AtemCommand[] = [];
  let Offset = 0;
  while (Payload.length - Offset >= 8) {
    const Length = Payload.readUInt16BE(Offset);
    if (Length < 8 || Offset + Length > Payload.length) break;
    Out.push({
      Name: Payload.toString('latin1', Offset + 4, Offset + 8),
      Body: Payload.subarray(Offset + 8, Offset + Length),
    });
    Offset += Length;
  }
  return Out;
}

// --- Command parsers (pure) -------------------------------------------------

function NullTerminated(Buf: Buffer, Start: number, Length: number): string {
  const Slice = Buf.subarray(Start, Start + Length);
  const Nul = Slice.indexOf(0);
  return Slice.toString('utf8', 0, Nul < 0 ? Slice.length : Nul);
}

// `_ver`: uint32 at 0 = major << 16 | minor (e.g. 0x0002001e = 2.30).
export function ParseVersion(Body: Buffer): { Major: number; Minor: number } | null {
  if (Body.length < 4) return null;
  const Raw = Body.readUInt32BE(0);
  return { Major: Raw >>> 16, Minor: Raw & 0xffff };
}

// `_pin`: product name, NUL-terminated in 40 bytes, then a model id byte at 40.
export function ParseProductIdentifier(
  Body: Buffer
): { Name: string; Model: number | null } | null {
  if (Body.length < 1) return null;
  return {
    Name: NullTerminated(Body, 0, 40),
    Model: Body.length > 40 ? Body.readUInt8(40) : null,
  };
}

// `Powr`: byte 0 is a bitmask, bit n set = power supply n+1 OK. The protocol
// does not say how many supplies a model has; see PsuCountFor.
export function ParsePower(Body: Buffer): [boolean, boolean] | null {
  if (Body.length < 1) return null;
  const Bits = Body.readUInt8(0);
  return [(Bits & 0x01) !== 0, (Bits & 0x02) !== 0];
}

// `PrgI` / `PrvI`: ME index (0 = ME 1) at byte 0, source id uint16 at byte 2.
export function ParseMeSource(Body: Buffer): { MixEffect: number; Source: number } | null {
  if (Body.length < 4) return null;
  return { MixEffect: Body.readUInt8(0), Source: Body.readUInt16BE(2) };
}

// `InPr`: source id uint16 at 0, long name in 20 bytes at 2, short name in 4
// bytes at 22. (The port-type and availability fields that follow are unused.)
export function ParseInputProperties(
  Body: Buffer
): { Id: number; LongName: string; ShortName: string } | null {
  if (Body.length < 26) return null;
  return {
    Id: Body.readUInt16BE(0),
    LongName: NullTerminated(Body, 2, 20),
    ShortName: NullTerminated(Body, 22, 4),
  };
}

export type StreamingState = 'Idle' | 'Connecting' | 'Streaming' | 'Stopping';
export type StreamingError = 'None' | 'InvalidState' | 'Unknown';

// `StRS` (protocol 2.30+, streaming models): uint16 bitmask at 0. Decoded exactly
// as atem-connection's StreamingStatusUpdateCommand: status bits Idle 0x01,
// Connecting 0x02, Streaming 0x04, Stopping 0x20 (only ever alongside
// Streaming), first match wins except Streaming yields to Stopping; error bits
// InvalidState 0x10, Unknown 0x8000.
export function ParseStreamingStatus(
  Body: Buffer
): { State: StreamingState; Error: StreamingError; Raw: number } | null {
  if (Body.length < 2) return null;
  const Raw = Body.readUInt16BE(0);
  let Error: StreamingError = 'None';
  if ((Raw & 0x10) === 0x10) Error = 'InvalidState';
  else if ((Raw & 0x8000) === 0x8000) Error = 'Unknown';
  let State: StreamingState = 'Idle';
  if (Raw & 0x01) State = 'Idle';
  else if (Raw & 0x02) State = 'Connecting';
  else if (Raw & 0x04) State = Raw & 0x20 ? 'Stopping' : 'Streaming';
  else if (Raw & 0x20) State = 'Stopping';
  return { State, Error, Raw };
}

export type RecordingState = 'Idle' | 'Recording' | 'Stopping';
export type RecordingError =
  | 'None'
  | 'NoMedia'
  | 'MediaFull'
  | 'MediaError'
  | 'MediaUnformatted'
  | 'DroppingFrames'
  | 'Unknown';

const RECORDING_ERROR_BITS: Array<[number, RecordingError]> = [
  [0x04, 'MediaFull'],
  [0x08, 'MediaError'],
  [0x10, 'MediaUnformatted'],
  [0x20, 'DroppingFrames'],
  [0x8000, 'Unknown'],
];

// `RTMS` (protocol 2.30+, recording models): uint16 bitmask at 0. Decoded as
// atem-connection's RecordingStatusUpdateCommand: Recording 0x01, else
// Stopping 0x80, else Idle. Bit 0x02 means "no error"; with neither it nor an
// error bit set the switcher has no media (the real dumps show 0x0002 with a
// disk in, 0x0000 without). A specific error bit wins over 0x02.
export function ParseRecordingStatus(
  Body: Buffer
): { State: RecordingState; Error: RecordingError; Raw: number } | null {
  if (Body.length < 2) return null;
  const Raw = Body.readUInt16BE(0);
  let Error: RecordingError = Raw & 0x02 ? 'None' : 'NoMedia';
  for (const [Bit, Name] of RECORDING_ERROR_BITS) {
    if ((Raw & Bit) === Bit) {
      Error = Name;
      break;
    }
  }
  const State: RecordingState = Raw & 0x01 ? 'Recording' : Raw & 0x80 ? 'Stopping' : 'Idle';
  return { State, Error, Raw };
}

// Models atem-connection treats as having two power supplies
// (productIdentifierCommand.ts): 2 M/E, 2 M/E 4K, 2 M/E Broadcast 4K,
// Constellation, Constellation 8K, Constellation HD 4 M/E, Constellation 4K 4 M/E.
const DUAL_PSU_MODELS = new Set([0x03, 0x06, 0x07, 0x0b, 0x0c, 0x14, 0x1e]);

export function PsuCountFor(Model: number | null, SecondEverSeen: boolean): number {
  // The model list is atem-connection's and is not exhaustive (the real dump of
  // a Television Studio HD8 reports a second supply), so a model that has ever
  // reported supply 2 OK is treated as dual from then on.
  return (Model != null && DUAL_PSU_MODELS.has(Model)) || SecondEverSeen ? 2 : 1;
}

// --- State ------------------------------------------------------------------

export interface AtemInputName {
  LongName: string;
  ShortName: string;
}

export interface AtemState {
  ProtocolVersion: { Major: number; Minor: number } | null;
  ProductName: string | null;
  Model: number | null;
  PowerBits: [boolean, boolean] | null;
  Program: number | null; // ME 1 source id
  Preview: number | null;
  Inputs: Map<number, AtemInputName>;
  Streaming: { State: StreamingState; Error: StreamingError } | null;
  Recording: { State: RecordingState; Error: RecordingError } | null;
  DumpComplete: boolean;
}

export function EmptyState(): AtemState {
  return {
    ProtocolVersion: null,
    ProductName: null,
    Model: null,
    PowerBits: null,
    Program: null,
    Preview: null,
    Inputs: new Map(),
    Streaming: null,
    Recording: null,
    DumpComplete: false,
  };
}

// Fold one command into the state. Unknown commands and short bodies are ignored.
export function ApplyCommand(State: AtemState, Cmd: AtemCommand): void {
  switch (Cmd.Name) {
    case '_ver': {
      const V = ParseVersion(Cmd.Body);
      if (V) State.ProtocolVersion = V;
      return;
    }
    case '_pin': {
      const P = ParseProductIdentifier(Cmd.Body);
      if (P) {
        State.ProductName = P.Name;
        State.Model = P.Model;
      }
      return;
    }
    case 'Powr': {
      const P = ParsePower(Cmd.Body);
      if (P) State.PowerBits = P;
      return;
    }
    case 'PrgI':
    case 'PrvI': {
      const S = ParseMeSource(Cmd.Body);
      if (!S || S.MixEffect !== 0) return; // only ME 1 is reported
      if (Cmd.Name === 'PrgI') State.Program = S.Source;
      else State.Preview = S.Source;
      return;
    }
    case 'InPr': {
      const I = ParseInputProperties(Cmd.Body);
      if (!I) return;
      if (!State.Inputs.has(I.Id) && State.Inputs.size >= MAX_INPUTS) return;
      State.Inputs.set(I.Id, { LongName: I.LongName, ShortName: I.ShortName });
      return;
    }
    case 'StRS': {
      const S = ParseStreamingStatus(Cmd.Body);
      if (S) State.Streaming = { State: S.State, Error: S.Error };
      return;
    }
    case 'RTMS': {
      const R = ParseRecordingStatus(Cmd.Body);
      if (R) State.Recording = { State: R.State, Error: R.Error };
      return;
    }
    case 'InCm':
      State.DumpComplete = true;
      return;
    default:
      return;
  }
}

// --- Snapshot ---------------------------------------------------------------

export interface AtemSource {
  Id: number;
  Name: string | null;
  ShortName: string | null;
}

export interface AtemPsu {
  Index: number; // 1-based
  Ok: boolean; // reporting OK right now
  // Has reported OK at some point while this address has been watched. A
  // supply that is down and never was up is simply not connected (common on
  // dual-supply models run from one supply) and is not a failure.
  SeenOk: boolean;
}

export interface AtemSnapshot {
  Connected: boolean; // session established and heard from recently
  Ready: boolean; // Connected and the initial state dump finished
  Full: boolean; // the switcher refused the session: no free client slots
  NotAtem: boolean; // something answered, but not with the ATEM protocol
  Refused: boolean; // ICMP port unreachable (ECONNREFUSED)
  Error: string | null;
  HandshakeMs: number | null;
  ProductName: string | null;
  Model: number | null;
  ProtocolVersion: string | null;
  PowerSupplies: AtemPsu[] | null; // null until Powr arrives
  Program: AtemSource | null;
  Preview: AtemSource | null;
  Streaming: { State: StreamingState; Error: StreamingError } | null;
  Recording: { State: RecordingState; Error: RecordingError } | null;
}

function SourceOf(State: AtemState, Id: number | null): AtemSource | null {
  if (Id == null) return null;
  const Name = State.Inputs.get(Id);
  return {
    Id,
    Name: Name && Name.LongName ? Name.LongName : null,
    ShortName: Name && Name.ShortName ? Name.ShortName : null,
  };
}

export function BuildSnapshotFields(
  State: AtemState,
  PsuEverOk: readonly [boolean, boolean]
): Pick<
  AtemSnapshot,
  | 'ProductName'
  | 'Model'
  | 'ProtocolVersion'
  | 'PowerSupplies'
  | 'Program'
  | 'Preview'
  | 'Streaming'
  | 'Recording'
> {
  const Count = PsuCountFor(State.Model, PsuEverOk[1]);
  return {
    ProductName: State.ProductName,
    Model: State.Model,
    ProtocolVersion: State.ProtocolVersion
      ? `${State.ProtocolVersion.Major}.${State.ProtocolVersion.Minor}`
      : null,
    PowerSupplies: State.PowerBits
      ? State.PowerBits.slice(0, Count).map((Ok, I) => ({
          Index: I + 1,
          Ok,
          SeenOk: Ok || !!PsuEverOk[I],
        }))
      : null,
    Program: SourceOf(State, State.Program),
    Preview: SourceOf(State, State.Preview),
    Streaming: State.Streaming ? { ...State.Streaming } : null,
    Recording: State.Recording ? { ...State.Recording } : null,
  };
}
