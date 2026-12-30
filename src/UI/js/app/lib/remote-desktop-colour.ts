// Remote Desktop: what the stream says about its colours.
//
// The pictures are of a screen, so their values follow the curve of sRGB. The encoder
// writes down that of television (BT.709) all the same, and a video element takes it at
// its word: a middle grey of 128 comes out as 139. Drawn on a canvas it stays 128. A
// decoder believes the stream and not its own settings, so it is put right in there.

/** What H.264 calls the curve of sRGB (`transfer_characteristics`). */
const SRGB = 13;
const SEQUENCE_PARAMETERS = 7;
// These come at the very start of a key frame.
const LOOK_IN_BYTES = 256;
// The profiles that say more about their colours in between.
const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128]);

/** Reads bit by bit, past the bytes that are only there to keep start codes apart. */
class BitReader {
  private Bit = 0;
  private Zeros = 0;

  constructor(
    private readonly Data: Uint8Array,
    private At: number
  ) {}

  /** The next bit; and what to put in its place, if anything. */
  One(Put?: number): number {
    if (this.Bit === 0 && this.Zeros >= 2 && this.Data[this.At] === 3) {
      this.At += 1;
      this.Zeros = 0;
    }
    if (this.At >= this.Data.length) throw new RangeError('The stream ends too soon.');
    const Byte = this.Data[this.At]!;
    const Mask = 0x80 >> this.Bit;
    if (Put !== undefined) this.Data[this.At] = Put ? Byte | Mask : Byte & ~Mask;
    this.Bit += 1;
    if (this.Bit === 8) {
      this.Bit = 0;
      this.At += 1;
      this.Zeros = Byte === 0 ? this.Zeros + 1 : 0;
    }
    return Byte & Mask ? 1 : 0;
  }

  Bits(Count: number): number {
    let Value = 0;
    for (let i = 0; i < Count; i++) Value = Value * 2 + this.One();
    return Value;
  }

  /** A number of the stream's own kind: as many bits as it has zeros in front. */
  Number(): number {
    let Zeros = 0;
    while (!this.One()) {
      Zeros += 1;
      if (Zeros > 32) throw new RangeError('Not a number.');
    }
    return 2 ** Zeros - 1 + this.Bits(Zeros);
  }

  Numbers(Count: number): void {
    for (let i = 0; i < Count; i++) this.Number();
  }
}

/** Where the sequence parameters start, or -1. */
function FindParameters(Data: Uint8Array): number {
  const End = Math.min(Data.length - 4, LOOK_IN_BYTES);
  for (let At = 0; At < End; At++) {
    if (Data[At] || Data[At + 1] || Data[At + 2] !== 1) continue;
    if ((Data[At + 3]! & 0x1f) === SEQUENCE_PARAMETERS) return At + 4;
  }
  return -1;
}

/** On to what is said about the colours. False when nothing is. */
function SkipToColours(Read: BitReader): boolean {
  const Profile = Read.Bits(8);
  Read.Bits(16);
  Read.Number();
  if (HIGH_PROFILES.has(Profile)) {
    if (Read.Number() === 3) Read.One();
    Read.Numbers(2);
    Read.One();
    // Tables of its own, which no encoder of a screen has.
    if (Read.One()) return false;
  }
  Read.Number();
  const Order = Read.Number();
  if (Order === 0) Read.Number();
  else if (Order === 1) {
    Read.One();
    Read.Numbers(2);
    Read.Numbers(Read.Number());
  }
  Read.Number();
  Read.One();
  Read.Numbers(2);
  if (!Read.One()) Read.One();
  Read.One();
  if (Read.One()) Read.Numbers(4);
  if (!Read.One()) return false;
  if (Read.One() && Read.Bits(8) === 255) Read.Bits(32);
  if (Read.One()) Read.One();
  if (!Read.One()) return false;
  Read.Bits(4);
  return Read.One() === 1;
}

/** Put the curve right in a key frame, in place. Answers whether it was there to be. */
export function MarkAsScreen(Data: Uint8Array): boolean {
  const Start = FindParameters(Data);
  if (Start < 0) return false;
  try {
    const Read = new BitReader(Data, Start);
    if (!SkipToColours(Read)) return false;
    Read.Bits(8);
    for (let Bit = 7; Bit >= 0; Bit--) Read.One((SRGB >> Bit) & 1);
    return true;
  } catch {
    // Not a stream it understands: the picture is there all the same.
    return false;
  }
}
