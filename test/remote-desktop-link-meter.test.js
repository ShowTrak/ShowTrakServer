const test = require('node:test');
const assert = require('node:assert/strict');

// What the frames of a session say about their link (RemoteDesktopManager/
// link-meter): a link is stood in for by its speed, and by two clocks that do not
// agree.

const { CreateLinkMeter } = require('../dist/Modules/RemoteDesktopManager/link-meter');

/** A link of so many kbit/s, `Way` milliseconds long, to a machine with its own time. */
function link({ Kbps, Way = 40, Offset = 9e6 }) {
  const Meter = CreateLinkMeter();
  let Free = 0;
  /** A frame taken at `At`. Answers its delay, and when it got here. */
  const send = (At, Bytes) => {
    Free = Math.max(Free, At) + (Bytes * 8) / Kbps;
    const Here = Free + Way;
    return { Delay: Meter.Arrived((At + Offset) * 1000, Here, Bytes), Here };
  };
  return { Meter, send };
}

const near = (Value, Wanted, Share = 0.1) =>
  assert.ok(Math.abs(Value - Wanted) <= Wanted * Share, `${Value}, not ${Wanted}`);

test('delay: over the least seen lately, whatever the two clocks say', () => {
  const Meter = CreateLinkMeter();
  const Delay = (TimestampUs, Now) => Meter.Arrived(TimestampUs, Now, 100);
  const Offset = 9e9; // microseconds between the clocks
  assert.equal(Delay(Offset, 100), 0);
  assert.equal(Delay(Offset + 1000 * 1000, 1100), 0);
  assert.equal(Delay(Offset + 2000 * 1000, 2350), 250);
  // Clocks that drift by 100 ms a minute do not pass for a slow link.
  let Last = 0;
  for (let Second = 3; Second < 1200; Second++) {
    Last = Delay(Offset + Second * 1e6, 100 + Second * 1000 + Second * (100 / 60));
  }
  assert.ok(Last < 250, `${Last} ms after twenty minutes`);
});

test('a large frame and a small one tell what the link carries', () => {
  for (const Kbps of [300, 1000, 20_000]) {
    const { Meter, send } = link({ Kbps });
    send(0, 80_000);
    assert.equal(Meter.Kbps(), null, 'one alone does not');
    send(5000, 200);
    near(Meter.Kbps(), Kbps);
  }
});

test('frames that waited behind others do not make the link look slower than it is', () => {
  const { Meter, send } = link({ Kbps: 2000 });
  send(0, 200);
  for (let Index = 0; Index < 12; Index++) send(1000 + Index * 50, 30_000);
  near(Meter.Kbps(), 2000);
});

test('a picture that hardly changes says nothing about the link', () => {
  const { Meter, send } = link({ Kbps: 300 });
  for (let Index = 0; Index < 50; Index++) send(Index * 1000, 500 + Index);
  assert.equal(Meter.Kbps(), null);
});

test('a link that got worse is seen to be, once enough has come over it', () => {
  const { Meter } = link({ Kbps: 1 });
  Meter.Arrived(0, 10, 100);
  Meter.Arrived(0, 20, 100_000);
  near(Meter.Kbps(), 80_000);
  for (let Index = 0; Index < 16; Index++) Meter.Arrived(0, 1010, 100_000);
  near(Meter.Kbps(), 800);
});

test('the first frame is a floor: it was compressed and sent since it was announced', () => {
  const { Meter, send } = link({ Kbps: 1000, Way: 0 });
  Meter.Announced(0);
  assert.equal(Meter.AtLeastKbps(), null);
  const { Here } = send(100, 50_000);
  near(Meter.AtLeastKbps(), (50_000 * 8) / Here);
  // A better answer takes its place.
  send(3000, 100);
  near(Meter.AtLeastKbps(), 1000);
  // A small first one says nothing.
  const Small = CreateLinkMeter();
  Small.Announced(0);
  Small.Arrived(0, 5, 300);
  assert.equal(Small.AtLeastKbps(), null);
});
