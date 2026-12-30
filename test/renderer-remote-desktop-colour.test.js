const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/UI/js/app/lib/remote-desktop-colour.ts: the curve of sRGB, in place of the
// one of television, in what a key frame says about its colours.
const { MarkAsScreen } = require('../dist-test/UI/js/app/lib/remote-desktop-colour');

const Bytes = (Hex) => Uint8Array.from(Hex.trim().split(/\s+/), (Byte) => parseInt(Byte, 16));

/** Sequence parameters as an encoder writes them, bit by bit. */
function Parameters({ Profile = 100, Colours = [1, 1, 1], Order = 0, Zeros = false } = {}) {
  let Bits = '';
  const Fixed = (Value, Count) => (Bits += Value.toString(2).padStart(Count, '0'));
  const Number_ = (Value) => {
    const Text = (Value + 1).toString(2);
    Bits += '0'.repeat(Text.length - 1) + Text;
  };
  Fixed(Profile, 8);
  Fixed(0, 8);
  Fixed(31, 8);
  Number_(0);
  if (Profile === 100) {
    for (const Value of [1, 0, 0]) Number_(Value);
    Fixed(0, 2);
  }
  Number_(4);
  Number_(Order);
  if (Order === 0) Number_(4);
  if (Order === 1) {
    Fixed(0, 1);
    for (const Value of [1, 2, 2, 3, 4]) Number_(Value);
  }
  Number_(1);
  Fixed(0, 1);
  for (const Value of [119, 67]) Number_(Value);
  Fixed(0b11, 2);
  Fixed(1, 1);
  for (const Value of [0, 0, 0, 4]) Number_(Value);
  if (!Colours) Fixed(0, 1);
  else {
    Fixed(1, 1);
    Fixed(1, 1);
    // A shape of its own in 32 bits: zeros in there need bytes that keep them apart.
    if (Zeros)
      for (const [Value, Count] of [
        [255, 8],
        [0, 32],
      ])
        Fixed(Value, Count);
    else Fixed(1, 8);
    Fixed(0, 1);
    Fixed(1, 1);
    Fixed(5, 3);
    Fixed(0, 1);
    Fixed(1, 1);
    const At = Bits.length;
    for (const Value of Colours) Fixed(Value, 8);
    Bits += `1${'0'.repeat((8 - ((Bits.length + 1) % 8)) % 8)}`;
    return { Data: Framed(Bits), At };
  }
  Bits += `1${'0'.repeat((8 - ((Bits.length + 1) % 8)) % 8)}`;
  return { Data: Framed(Bits), At: -1 };
}

function Framed(Bits) {
  const Out = [0, 0, 0, 1, 0x67];
  let Zeros = 0;
  for (const Byte of Bits.match(/.{8}/g).map((Text) => parseInt(Text, 2))) {
    if (Zeros >= 2 && Byte <= 3) {
      Out.push(3);
      Zeros = 0;
    }
    Out.push(Byte);
    Zeros = Byte === 0 ? Zeros + 1 : 0;
  }
  return Uint8Array.from([...Out, 0, 0, 0, 1, 0x65, 0x88, 0x84]);
}

/** The three numbers about colour, read back from where they were written. */
function ColoursAt(Data, At) {
  const Plain = [];
  for (let i = 5, Zeros = 0; i < Data.length - 7; i++) {
    if (Zeros >= 2 && Data[i] === 3) {
      Zeros = 0;
      continue;
    }
    Plain.push(Data[i].toString(2).padStart(8, '0'));
    Zeros = Data[i] === 0 ? Zeros + 1 : 0;
  }
  const Bits = Plain.join('');
  return [0, 8, 16].map((From) => parseInt(Bits.slice(At + From, At + From + 8), 2));
}

for (const [What, Options] of [
  ['of the high profile', {}],
  ['of the baseline profile', { Profile: 66 }],
  ['with frames in an order of its own', { Order: 1 }],
  ['with bytes in between that keep start codes apart', { Zeros: true }],
]) {
  test(`only the curve is put right in a stream ${What}`, () => {
    const { Data, At } = Parameters(Options);
    const Before = Data.slice();
    assert.deepEqual(ColoursAt(Data, At), [1, 1, 1]);
    assert.equal(MarkAsScreen(Data), true);
    assert.deepEqual(ColoursAt(Data, At), [1, 13, 1]);
    const Changed = Data.filter((Byte, i) => Byte !== Before[i]).length;
    assert.ok(Changed >= 1 && Changed <= 2, `${Changed} bytes are different`);
    const Once = Data.slice();
    assert.equal(MarkAsScreen(Data), true);
    assert.deepEqual(Data, Once, 'and a second time changes nothing');
  });
}

test('a key frame as VideoToolbox writes it', () => {
  const Data = Bytes(`00 00 00 01 27 64 00 1f ac 13 14 28 0d 41 17 88 b9 a8 08 08 08 3c 20 10 8a 80
    00 00 00 01 28 ee 3c b0 00 00 00 01 25 b8 00 40`);
  const Before = Data.slice();
  assert.equal(MarkAsScreen(Data), true);
  assert.deepEqual(
    [...Data].flatMap((Byte, i) => (Byte === Before[i] ? [] : [[i, Before[i], Byte]])),
    [[19, 0x08, 0x68]]
  );
});

test('a stream that says nothing of its colours, or makes no sense, is left as it is', () => {
  const Whole = Parameters().Data;
  for (const Data of [
    Parameters({ Colours: null }).Data,
    Whole.slice(0, 12),
    Bytes('00 00 00 01 65 88 84 00 10'),
    Bytes('00 00 01 67'),
    new Uint8Array(4),
    new Uint8Array(0),
    new Uint8Array(400),
  ]) {
    const Before = Data.slice();
    assert.equal(MarkAsScreen(Data), false);
    assert.deepEqual(Data, Before);
  }
});
