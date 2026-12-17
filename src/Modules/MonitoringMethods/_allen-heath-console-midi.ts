// Allen & Heath MIDI wire format (the protocol notes are in
// ./allen-heath-console): the console families and their input counts, the
// byte-stream parser and NRPN assembly for replies, and the encoders for every
// query and command this method sends.

export type AhFamily = 'dlive' | 'avantis' | 'sq';

// Input channel counts per family, from each protocol's channel table.
export const INPUT_COUNTS: Record<AhFamily, number> = { dlive: 128, avantis: 96, sq: 48 };

// A SysEx message longer than this is not a reply this probe asked for.
const MAX_SYSEX_BYTES = 512;

const SYSEX_HEADER = [0xf0, 0x00, 0x00, 0x1a, 0x50, 0x10, 0x01, 0x00];
// dLive/Avantis: mains are on MIDI channel N+4, Main 1 at note 0x30.
export const DLIVE_MAIN_OFFSET = 4;
export const DLIVE_MAIN_NOTE = 0x30;
// SQ: mute parameter numbers (MSB/LSB) from the Issue 5 mute table.
export const SQ_LR_MUTE = { Msb: 0x00, Lsb: 0x44 };

// --- MIDI stream parsing -------------------------------------------------------

export type MidiEvent =
  | { Type: 'note'; Channel: number; Note: number; Velocity: number }
  | { Type: 'cc'; Channel: number; Controller: number; Value: number }
  | { Type: 'sysex'; Data: number[] };

// Data byte count for a channel-voice status byte.
function DataLength(Status: number): number {
  const Kind = Status & 0xf0;
  return Kind === 0xc0 || Kind === 0xd0 ? 1 : 2;
}

// Data byte count for a system-common status byte (F1-F6).
function SystemCommonLength(Status: number): number {
  if (Status === 0xf2) return 2;
  if (Status === 0xf1 || Status === 0xf3) return 1;
  return 0;
}

/**
 * Incremental MIDI byte-stream parser with running status. Real-time bytes
 * (F8-FF) are dropped wherever they appear, as MIDI allows them mid-message.
 * Only the event types this probe reads are emitted; everything else is
 * consumed and dropped. Pure: no I/O, exported via _internal for tests.
 */
export class MidiStreamParser {
  private Running = 0;
  private Data: number[] = [];
  private Expect = 0;
  private SysEx: number[] | null = null;
  private SysExOverflow = false;
  private SkipCommon = 0;

  Feed(Chunk: Buffer | number[]): MidiEvent[] {
    const Events: MidiEvent[] = [];
    for (const Byte of Chunk) {
      if (Byte >= 0xf8) continue; // real-time: ignored, never breaks a message
      if (this.SysEx) {
        if (Byte === 0xf7) {
          if (!this.SysExOverflow) Events.push({ Type: 'sysex', Data: [...this.SysEx, 0xf7] });
          this.SysEx = null;
          continue;
        }
        if (Byte < 0x80) {
          if (this.SysEx.length < MAX_SYSEX_BYTES) this.SysEx.push(Byte);
          else this.SysExOverflow = true;
          continue;
        }
        // Any other status byte ends an unterminated SysEx; fall through.
        this.SysEx = null;
      }
      if (Byte === 0xf0) {
        this.SysEx = [0xf0];
        this.SysExOverflow = false;
        this.Running = 0;
        continue;
      }
      if (Byte >= 0xf1 && Byte <= 0xf7) {
        // System common clears running status.
        this.Running = 0;
        this.Data = [];
        this.SkipCommon = SystemCommonLength(Byte);
        continue;
      }
      if (Byte >= 0x80) {
        this.Running = Byte;
        this.Data = [];
        this.Expect = DataLength(Byte);
        this.SkipCommon = 0;
        continue;
      }
      // A data byte.
      if (this.SkipCommon > 0) {
        this.SkipCommon--;
        continue;
      }
      if (!this.Running) continue; // stray data byte with no status
      this.Data.push(Byte);
      if (this.Data.length < this.Expect) continue;
      const Status = this.Running;
      const [D1 = 0, D2 = 0] = this.Data;
      this.Data = [];
      const Kind = Status & 0xf0;
      const Channel = Status & 0x0f;
      if (Kind === 0x90) Events.push({ Type: 'note', Channel, Note: D1, Velocity: D2 });
      else if (Kind === 0xb0) Events.push({ Type: 'cc', Channel, Controller: D1, Value: D2 });
    }
    return Events;
  }
}

/**
 * Per-MIDI-channel NRPN assembly for the SQ: CC 63 (parameter MSB), CC 62
 * (parameter LSB), CC 06 (value coarse), then CC 26 (value fine) completes one
 * parameter report. Returns the completed report, or null.
 */
export class NrpnTracker {
  private State = new Map<number, { Msb: number; Lsb: number; Coarse: number }>();

  Feed(
    Event: MidiEvent
  ): { Channel: number; Msb: number; Lsb: number; Coarse: number; Fine: number } | null {
    if (Event.Type !== 'cc') return null;
    let S = this.State.get(Event.Channel);
    if (!S) {
      S = { Msb: -1, Lsb: -1, Coarse: 0 };
      this.State.set(Event.Channel, S);
    }
    if (Event.Controller === 0x63) S.Msb = Event.Value;
    else if (Event.Controller === 0x62) S.Lsb = Event.Value;
    else if (Event.Controller === 0x06) S.Coarse = Event.Value;
    else if (Event.Controller === 0x26 && S.Msb >= 0 && S.Lsb >= 0) {
      return {
        Channel: Event.Channel,
        Msb: S.Msb,
        Lsb: S.Lsb,
        Coarse: S.Coarse,
        Fine: Event.Value,
      };
    }
    return null;
  }
}

// --- Request encoding ------------------------------------------------------------

export function NameRequest(MidiChannel: number, Note: number): Buffer {
  return Buffer.from([...SYSEX_HEADER, MidiChannel & 0x0f, 0x01, Note & 0x7f, 0xf7]);
}

export function DliveMuteRequest(MidiChannel: number, Note: number): Buffer {
  return Buffer.from([...SYSEX_HEADER, MidiChannel & 0x0f, 0x05, 0x09, Note & 0x7f, 0xf7]);
}

export function SqGetRequest(MidiChannel: number, Msb: number, Lsb: number): Buffer {
  const Cc = 0xb0 | (MidiChannel & 0x0f);
  return Buffer.from([Cc, 0x63, Msb & 0x7f, Cc, 0x62, Lsb & 0x7f, Cc, 0x60, 0x7f]);
}

// SQ input N (1-based) mute parameter: MSB 00, LSB N-1 (Ip1 = 00/00 ... Ip48 = 00/2F).
export function SqInputMute(Channel: number): { Msb: number; Lsb: number } {
  return { Msb: 0x00, Lsb: (Channel - 1) & 0x7f };
}

// Decode a channel-name SysEx reply: header, 0N, 02, CH, name..., F7. The two
// version bytes after the A&H ID are not checked.
export function ParseNameReply(
  Data: number[]
): { MidiChannel: number; Note: number; Name: string } | null {
  if (Data.length < 12 || Data[Data.length - 1] !== 0xf7) return null;
  for (let I = 0; I < 6; I++) if (Data[I] !== SYSEX_HEADER[I]) return null;
  if (Data[9] !== 0x02) return null;
  const MidiChannel = Data[8];
  const Note = Data[10];
  if (MidiChannel == null || MidiChannel > 0x0f || Note == null) return null;
  const Name = Data.slice(11, -1)
    .filter((B) => B >= 0x20 && B <= 0x7e)
    .map((B) => String.fromCharCode(B))
    .join('')
    .trim();
  return { MidiChannel, Note, Name };
}

// --- Command encoding ----------------------------------------------------------

// Scene recall: bank select (CC 00) then program change, on the base channel.
// Scene 1-128 = bank 00, 129-256 = 01, 257-384 = 02, 385-500 = 03.
export function SceneRecallMessage(MidiChannel: number, Scene: number): Buffer {
  const Index = Scene - 1;
  const Bank = Math.floor(Index / 128) & 0x7f;
  const Program = Index % 128;
  const Ch = MidiChannel & 0x0f;
  return Buffer.from([0xb0 | Ch, 0x00, Bank, 0xc0 | Ch, Program]);
}

// Input mute set. dLive/Avantis: Note On velocity 7F (on) or 3F (off), then the
// Note Off (velocity 00) the protocol pairs with it. SQ: absolute NRPN mute.
export function MuteMessage(
  Family: AhFamily,
  MidiChannel: number,
  Channel: number,
  Mute: boolean
): Buffer {
  const Ch = MidiChannel & 0x0f;
  const Note = (Channel - 1) & 0x7f;
  if (Family === 'sq') {
    const P = SqInputMute(Channel);
    const Cc = 0xb0 | Ch;
    return Buffer.from([Cc, 0x63, P.Msb, Cc, 0x62, P.Lsb, Cc, 0x06, 0x00, Cc, 0x26, Mute ? 1 : 0]);
  }
  return Buffer.from([0x90 | Ch, Note, Mute ? 0x7f : 0x3f, 0x90 | Ch, Note, 0x00]);
}
