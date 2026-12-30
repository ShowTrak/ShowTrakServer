const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// The relay between a client's picture source and a window (RemoteDesktopManager/
// stream), on a clock of the test's own.

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { CONFIG, FakeConnection, silentLogger } = require('../test-support/remote-desktop-harness');

const { CreateStream } = loadWithMocks(
  path.join(__dirname, '..', 'dist', 'Modules', 'RemoteDesktopManager', 'stream.js'),
  { '../Logger': silentLogger([]) }
);
const { SessionReport } = require('../dist/Modules/RemoteDesktopManager/session-report.js');

function start(t, { Quality = 'balanced', Preset = 'balanced', configured = true } = {}) {
  let Now = 5000;
  t.mock.method(performance, 'now', () => Now);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const Connection = new FakeConnection();
  const Seen = { frames: [], events: [], control: [], ends: [] };
  const Report = new SessionReport(Now);
  const Stream = CreateStream(
    Connection,
    { Quality, Preset, Report },
    {
      Frame: (Frame) => Seen.frames.push(Frame),
      Event: (Event) => Seen.events.push(Event),
      Control: (...Args) => Seen.control.push(Args),
      End: (Info) => Seen.ends.push(Info),
    }
  );
  if (configured) Connection.say(CONFIG);
  const wait = (Ms) => {
    Now += Ms;
    t.mock.timers.tick(Ms);
  };
  const of = (Type) => Seen.events.filter((Event) => Event.Type === Type);
  return { Connection, Seen, Stream, Report, wait, of, now: () => Now };
}

test('one second of frames is counted, and the delay in them measured', (t) => {
  const H = start(t);
  H.Connection.emit('pong'); // an instant round trip
  for (let Seq = 1; Seq <= 30; Seq++) {
    H.Connection.show(Seq, { Size: 1000 - 16, Time: H.now() * 1000 });
    H.Stream.Ack(Seq);
    H.wait(33);
  }
  H.wait(10);
  const [Stats] = H.of('stats');
  assert.deepEqual(Stats, { Type: 'stats', Fps: 30, Kbps: 240, LatencyMs: 0 });
  assert.equal(H.Connection.of('ack').length, 30);
});

test('acknowledgements are passed on once, and none for what was never sent', (t) => {
  const H = start(t);
  H.Connection.show(1);
  H.Connection.show(2);
  H.Connection.show(3);
  for (const Seq of [7, NaN, Infinity, -1, 1.5]) H.Stream.Ack(Seq);
  assert.deepEqual(H.Connection.of('ack'), []);
  H.Stream.Ack(3); // all of them at once
  H.Stream.Ack(3);
  H.Stream.Ack(2);
  assert.deepEqual(H.Connection.of('ack'), [{ type: 'ack', seq: 3 }]);
});

test('what a source must not do ends the stream, and the window is not told the details', (t) => {
  const Ways = {
    'a frame before its config': [(C) => C.show(1), { configured: false }],
    'a frame twice': [(C) => (C.show(1), C.show(1))],
    'frames out of order': [(C) => (C.show(5), C.show(4))],
    'an empty frame': [(C) => C.emit('message', Buffer.from([1, 0, 0, 0]), true)],
    'text that is no message': [(C) => C.emit('message', Buffer.from('<html>'), false)],
    'a config for another decoder': [(C) => C.say({ ...CONFIG, codec: 'hvc1.1' })],
    'an endless message': [(C) => C.emit('message', Buffer.alloc(256 * 1024 + 1, 32), false)],
    'a flood of messages': [
      (C) => {
        for (let Index = 0; Index < 201; Index++) C.say({ type: 'later' });
      },
    ],
    'a flood of pings': [
      (C) => {
        for (let Index = 0; Index < 201; Index++) C.emit('ping');
      },
    ],
    'a flood of something unknown': [
      (C) => {
        for (let Index = 0; Index < 201; Index++) C.emit('message', Buffer.alloc(100, 9), true);
      },
    ],
    'frames nobody acknowledged': [
      (C) => {
        for (let Seq = 1; Seq <= 65; Seq++) C.show(Seq);
      },
    ],
    'a lot of very large ones': [
      (C) => {
        for (let Seq = 1; Seq <= 9; Seq++) C.show(Seq, { Size: 8 * 1024 * 1024 });
      },
    ],
  };
  for (const [Name, [act, Options]] of Object.entries(Ways)) {
    const H = start(t, Options);
    act(H.Connection);
    assert.deepEqual(
      H.Seen.ends,
      [{ Reason: 'failed', Error: 'The client sent something this server cannot use.' }],
      Name
    );
    assert.equal(H.Connection.closed, 1000, Name);
    const Frames = H.Seen.frames.length;
    H.Connection.show(1000);
    assert.equal(H.Seen.frames.length, Frames, `${Name}: nothing more is taken from it`);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('things a newer client may say are passed over', (t) => {
  const H = start(t);
  H.Connection.say({ type: 'cursor', shape: 'ibeam' });
  H.Connection.show(1, { Kind: 9 });
  H.Connection.show(1);
  assert.equal(H.Seen.frames.length, 1);
  assert.deepEqual(H.Seen.ends, []);
});

test('a bye carries its reason, and a cut connection has none', (t) => {
  const One = start(t);
  One.Connection.say({ type: 'bye', reason: 'permission', error: 'Not allowed' });
  assert.deepEqual(One.Seen.ends, [{ Reason: 'permission', Error: 'Not allowed' }]);
  t.mock.timers.reset();
  t.mock.restoreAll();
  const Two = start(t);
  Two.Connection.terminate();
  assert.deepEqual(Two.Seen.ends, [null]);
});

test('a connection that goes quiet is given up, one that answers pings is not', (t) => {
  const H = start(t);
  for (let Second = 0; Second < 60; Second++) {
    H.wait(1000);
    H.Connection.emit('pong');
  }
  assert.deepEqual(H.Seen.ends, [], 'a still picture is not a lost one');
  assert.ok(H.Connection.pings >= 12);
  H.wait(1000);
  for (let Second = 0; Second < 16; Second++) H.wait(1000);
  assert.deepEqual(H.Seen.ends, [null]);
  assert.equal(H.Connection.terminated, true);
});

test('stopped: the source is told, and the connection closed if it does not', (t) => {
  const H = start(t);
  H.Stream.Stop();
  H.Stream.Stop();
  assert.deepEqual(H.Connection.sent, [{ type: 'stop' }]);
  assert.equal(H.Connection.closed, 1000);
  H.wait(2000);
  assert.equal(H.Connection.terminated, true);
  assert.deepEqual(H.Seen.ends, [], 'whoever stopped it knows');
  const Events = H.Seen.events.length;
  H.wait(5000);
  assert.equal(H.Seen.events.length, Events, 'and its timer went with it');
  H.Stream.Input([{ t: 'x', s: 'a' }]);
  H.Stream.Control(true);
  assert.equal(H.Connection.sent.length, 1);
});

test('pointer moves are left out while the link is behind, keys never are', (t) => {
  const H = start(t);
  const Move = { t: 'm', x: 0, y: 0 };
  const Key = { t: 'k', c: 'KeyA', d: false };
  H.Connection.bufferedAmount = 100_000;
  H.Stream.Input([Move, Key]);
  H.Stream.Input([Move]);
  assert.deepEqual(H.Connection.of('input'), [{ type: 'input', events: [Key] }]);
  H.Connection.bufferedAmount = 0;
  H.Stream.Input([Move]);
  assert.equal(H.Connection.of('input').length, 2);
});

test('auto: a light first picture that was quick is followed by a better one at once', (t) => {
  const H = start(t, { Quality: 'auto', Preset: 'minimal' });
  H.wait(40);
  H.Connection.show(1, { Size: 60_000, Time: H.now() * 1000 });
  assert.deepEqual(H.Connection.of('preset'), [{ type: 'preset', preset: 'balanced' }]);
  const Floor = H.Stream.LinkKbps();
  assert.equal(Floor, ((60_000 + 16) * 8) / 40, 'at least that much, by one frame');
  H.wait(60);
  H.Connection.show(2, { Size: 100, Time: (H.now() - 1) * 1000 });
  H.Connection.show(3, { Size: 200_000, Time: (H.now() - 11) * 1000 });
  assert.ok(H.Stream.LinkKbps() > 2 * Floor);
});

test('auto: a link that falls behind gets a lighter preset, and the window is told', (t) => {
  const H = start(t, { Quality: 'auto', Preset: 'sharp' });
  assert.deepEqual(H.of('preset'), [{ Type: 'preset', Preset: 'sharp', Quality: 'auto' }]);
  let Seq = 0;
  for (let Second = 0; Second < 6; Second++) {
    H.Connection.show(++Seq, { Time: H.now() * 1000 });
    H.Stream.Ack(Seq);
    H.Connection.say({ type: 'stats', sent: 10, skipped: 10, encodeMs: 5 });
    H.wait(1000);
  }
  assert.deepEqual(H.Connection.of('preset')[0], { type: 'preset', preset: 'balanced' });
  assert.deepEqual(H.of('preset')[1], { Type: 'preset', Preset: 'balanced', Quality: 'auto' });
  // Picked by hand from there: the presets stop moving.
  H.Stream.SetQuality('sharp');
  const Count = H.Connection.of('preset').length;
  assert.deepEqual(H.of('preset').at(-1), { Type: 'preset', Preset: 'sharp', Quality: 'sharp' });
  for (let Second = 0; Second < 6; Second++) {
    H.Connection.say({ type: 'stats', sent: 1, skipped: 30, encodeMs: 5 });
    H.wait(1000);
    H.Connection.emit('pong');
  }
  assert.equal(H.Connection.of('preset').length, Count);
});

test('a window that is not watched closely gets fewer frames, and its quality is left alone', (t) => {
  const H = start(t, { Quality: 'auto', Preset: 'sharp' });
  for (const How of ['active', 'background', 'background', 'hidden']) H.Stream.SetAttention(How);
  assert.deepEqual(H.Connection.of('rate'), [
    { type: 'rate', fps: 5 },
    { type: 'rate', fps: 0.5 },
  ]);
  for (let Second = 0; Second < 6; Second++) {
    H.Connection.say({ type: 'stats', sent: 1, skipped: 10, encodeMs: 5 });
    H.wait(1000);
    H.Connection.emit('pong');
  }
  assert.deepEqual(H.Connection.of('preset'), []);
  H.Stream.SetAttention('active');
  assert.deepEqual(H.Connection.of('rate').at(-1), { type: 'rate', fps: null });
});

test('what the session was like is counted as it goes', (t) => {
  const H = start(t, { Quality: 'auto', Preset: 'minimal' });
  H.Connection.emit('pong'); // an instant round trip
  H.Connection.say({ type: 'stats', sent: 10, skipped: 4, encodeMs: 5 });
  H.wait(300);
  for (let Seq = 1; Seq <= 9; Seq++) {
    H.Connection.show(Seq, { Time: H.now() * 1000 });
    H.wait(Seq === 4 ? 60 : 20);
    if (Seq !== 5) H.Stream.Ack(Seq, Seq === 6 ? 1 : 0);
  }
  H.wait(1000);
  H.Stream.SetQuality('sharp');
  H.wait(2000);
  const Line = H.Report.Line(
    { UUID: 'client-1', ClientName: 'FOH', ScreenNumber: 2 },
    { SessionID: 's', Reason: 'closed', Error: null },
    H.now()
  );
  assert.match(Line, /^FOH \(client-1\), screen 2, lasted 4s, first picture after 320 ms, /);
  assert.match(Line, /quality Auto \(Very Low for \ds.*\), High for 2s, 9\.0 fps while it moved, /);
  assert.match(Line, /delay 25 ms median and 65 ms worst, /);
  assert.match(
    Line,
    /4 frames left out by the client and 1 by the window\. Ended by the operator$/
  );
});
