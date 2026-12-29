const test = require('node:test');
const assert = require('node:assert/strict');

// What a client says about Remote Desktop, on its main connection and on the
// stream connection (Modules/SocketValidation/remote-desktop-payloads).

const { Manager } = require('../dist/Modules/SocketValidation');
const Payloads = require('../dist/Modules/SocketValidation/remote-desktop-payloads');
const Text = (Message) =>
  Payloads.RemoteDesktopSourceMessage(
    typeof Message === 'string' ? Message : JSON.stringify(Message)
  );

test('availability: what is not recognised reads as nothing offered', () => {
  const Read = Manager.RemoteDesktopAvailability;
  assert.deepEqual(Read({ Available: true, Control: true, SecureDesktop: 'available' }), {
    Available: true,
    Reason: null,
    Control: true,
    ControlReason: null,
    SecureDesktop: 'available',
  });
  const Nothing = {
    Available: false,
    Reason: 'unsupported',
    Control: false,
    ControlReason: null,
    SecureDesktop: null,
  };
  assert.deepEqual(Read({}), Nothing);
  assert.deepEqual(Read({ Available: 'true', Control: true, Reason: '<b>' }), Nothing);
  // Seen but not controlled always comes with a reason.
  assert.equal(Read({ Available: true, Control: 1 }).ControlReason, 'unsupported');
  for (const Bad of [null, 'yes', 1, []]) assert.throws(() => Read(Bad));
});

test('the end of a session: a plain reason, and a short line without control characters', () => {
  const Read = Manager.RemoteDesktopExit;
  assert.deepEqual(Read({ Reason: 'display-changed' }), { Reason: 'display-changed', Error: null });
  assert.deepEqual(Read({ Reason: 'failed', Error: ' a\u0000\u001b[31mb\r\nc ' }), {
    Reason: 'failed',
    Error: 'a [31mb c',
  });
  assert.equal(Read({ Error: 'x'.repeat(5000) }).Error.length, 300);
  for (const Bad of [
    null,
    'closed',
    { Reason: 'A B' },
    { Reason: 'x'.repeat(41) },
    { Reason: {} },
  ]) {
    assert.deepEqual(Read(Bad), { Reason: 'failed', Error: null });
  }
  for (const Bad of [null, '', '<img>', {}, 'x'.repeat(500)]) {
    assert.throws(() => Manager.RemoteDesktopSessionID(Bad));
  }
});

test('the answer to opening: an answer that is none is a refusal', () => {
  const Read = Manager.RemoteDesktopOpenResult;
  assert.deepEqual(Read({ Ok: true, Extra: 1 }), { Ok: true });
  assert.deepEqual(Read({ Ok: false, Error: 'Busy.' }), { Ok: false, Error: 'Busy.' });
  for (const Bad of [undefined, null, true, { Ok: 1 }, { Ok: false, Error: {} }]) {
    assert.deepEqual(Read(Bad), { Ok: false, Error: 'The client gave no usable answer.' });
  }
});

test('a still: a small JPEG in a buffer of its own, or nothing', () => {
  const Read = Manager.RemoteDesktopStillResult;
  // As Socket.IO hands it over: a view of a larger buffer.
  const Around = Buffer.from([9, 9, 0xff, 0xd8, 0xff, 0xe0, 1, 2, 9, 9]);
  const Image = Around.subarray(2, 8);
  const Good = { Ok: true, Hash: 'abc+/=', Image, Width: 320, Height: 180 };
  const Result = Read(Good);
  assert.deepEqual([...Result.Image], [0xff, 0xd8, 0xff, 0xe0, 1, 2]);
  assert.equal(Result.Image.buffer.byteLength, 6, 'and not the buffer around it');
  assert.deepEqual(Read({ Ok: true, Hash: 'h', Image: null }), {
    Ok: true,
    Hash: 'h',
    Image: null,
    Width: 0,
    Height: 0,
  });
  assert.deepEqual(Read({ Ok: false, Error: 'Asleep.' }), { Ok: false, Error: 'Asleep.' });
  const Large = Buffer.alloc(2 * 1024 * 1024 + 1);
  Large.set([0xff, 0xd8, 0xff]);
  for (const Bad of [
    null,
    'x',
    { ...Good, Hash: undefined },
    { ...Good, Hash: '<script>' },
    { ...Good, Hash: 'h'.repeat(129) },
    { ...Good, Image: 'data:image/png' },
    { ...Good, Image: Buffer.from('<svg onload=x>') },
    { ...Good, Image: Buffer.alloc(0) },
    { ...Good, Image: Large },
    { ...Good, Width: 0 },
    { ...Good, Width: 8193 },
    { ...Good, Height: 1.5 },
    { ...Good, Height: '180' },
  ]) {
    const Answer = Read(Bad);
    assert.equal(Answer.Ok, false);
    assert.equal(typeof Answer.Error, 'string');
  }
});

const CONFIG = {
  type: 'config',
  codec: 'avc1.42E01F',
  width: 1280,
  height: 720,
  screenWidth: 2560,
  screenHeight: 1440,
  encoder: 'OpenH264',
  hardware: false,
};

test('stream messages: the ones known, rebuilt field by field', () => {
  assert.deepEqual(Text({ ...CONFIG, extra: 1 }), CONFIG);
  assert.deepEqual(Text({ type: 'state', desktop: 'secure', visible: true }), {
    type: 'state',
    desktop: 'secure',
    visible: true,
  });
  const Normal = { type: 'state', desktop: 'normal', visible: true };
  assert.deepEqual(Text({ ...Normal, elevated: true }), { ...Normal, elevated: true });
  assert.deepEqual(Text({ ...Normal, elevated: false }), Normal);
  assert.deepEqual(Text({ type: 'control', on: true, reason: 'view-only' }), {
    type: 'control',
    on: true,
    reason: null,
  });
  assert.deepEqual(Text({ type: 'control', on: false, reason: 'nonsense' }), {
    type: 'control',
    on: false,
    reason: null,
  });
  assert.deepEqual(Text({ type: 'stats', sent: 30, skipped: 1e99, encodeMs: 4.5 }), {
    type: 'stats',
    sent: 30,
    skipped: 1_000_000,
    encodeMs: 4.5,
  });
  assert.deepEqual(Text({ type: 'bye', reason: 'display-changed' }), {
    type: 'bye',
    reason: 'display-changed',
    error: null,
  });
  // From a newer client: ignored, not a fault.
  assert.equal(Text({ type: 'cursor-shape', x: 1 }), null);
  assert.equal(Text({}), null);
  assert.equal(Text('{"type":"__proto__"}'), null);
});

test('stream messages that are not what they say end the session', () => {
  for (const Bad of [
    '',
    'hello',
    '{',
    'null',
    '[]',
    '"config"',
    { ...CONFIG, codec: 'vp9' },
    { ...CONFIG, codec: 'avc1.42E01F, evil' },
    { ...CONFIG, codec: undefined },
    { ...CONFIG, width: 0 },
    { ...CONFIG, width: 1e6 },
    { ...CONFIG, height: 720.5 },
    { ...CONFIG, screenWidth: '2560' },
    { ...CONFIG, screenHeight: null },
    { type: 'state', desktop: 'elsewhere' },
    { type: 'stats', sent: -1, skipped: 0, encodeMs: 0 },
    { type: 'stats', sent: 1, skipped: null, encodeMs: 0 },
    { type: 'stats' },
  ]) {
    assert.throws(() => Text(Bad), Error, JSON.stringify(Bad));
  }
});

function FrameMessage({ Kind = 1, Flags = 0, Seq = 1, Time = 5n, Data = [1, 2, 3] } = {}) {
  const Message = Buffer.alloc(16 + Data.length);
  Message[0] = Kind;
  Message[1] = Flags;
  Message.writeUInt32BE(Seq, 4);
  Message.writeBigUInt64BE(Time, 8);
  Message.set(Data, 16);
  return Message;
}

test('a frame is its header, and the picture in a buffer of its own', () => {
  const Read = Payloads.RemoteDesktopFrame;
  const Frame = Read(FrameMessage({ Flags: 1, Seq: 0xfffffffe, Time: 1_234_567n }));
  assert.deepEqual([Frame.Seq, Frame.Key, Frame.Timestamp], [0xfffffffe, true, 1_234_567]);
  assert.deepEqual([...Frame.Data], [1, 2, 3]);
  assert.equal(Frame.Data.buffer.byteLength, 3);
  assert.equal(Read(FrameMessage({ Flags: 0xfe })).Key, false, 'only the one flag says so');
  assert.equal(Read(FrameMessage({ Kind: 2 })), null, 'a kind from a newer client');
  for (const Bad of [
    Buffer.alloc(0),
    Buffer.from([1]),
    FrameMessage({ Data: [] }),
    FrameMessage({ Time: 0xffffffffffffffffn }),
    Buffer.alloc(8 * 1024 * 1024 + 17, 1),
  ]) {
    assert.throws(() => Read(Bad));
  }
});
