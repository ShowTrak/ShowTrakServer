const test = require('node:test');
const assert = require('node:assert/strict');

// `auto`: which preset a session uses on the link it has. Fed one sample a second,
// as the stream does; a link is stood in for by what it can carry.

const {
  CreateAutoQuality,
  PRESET_LADDER,
  StartPreset,
} = require('../dist/Modules/RemoteDesktopManager/auto-quality');

const GOOD = { Sent: 30, Skipped: 0, DelayMs: 10, Kbps: 50_000 };
const BAD = { Sent: 20, Skipped: 10, DelayMs: 400, Kbps: 5000 };
const AWFUL = { Sent: 5, Skipped: 25, DelayMs: 2000, Kbps: null };
const STILL = { Sent: 0, Skipped: 0, DelayMs: 0, Kbps: null };

/** Runs seconds through a controller; answers the preset after each. */
function run(Start = 'balanced') {
  const Auto = CreateAutoQuality(Start, 0);
  let At = 0;
  const feed = (Sample, Seconds = 1) => {
    const Seen = [];
    for (let Index = 0; Index < Seconds; Index++) {
      At += 1000;
      Seen.push(
        Auto.Sample({
          At,
          ReceivedKbps: 100,
          ...(typeof Sample === 'function' ? Sample(At) : Sample),
        })
      );
    }
    return Seen;
  };
  return { Auto, feed, seconds: () => At / 1000 };
}

test('it steps down within a few seconds of the link falling behind', () => {
  const { feed } = run('sharp');
  feed(GOOD, 5);
  assert.deepEqual(feed(BAD, 2), ['sharp', 'balanced'], 'two bad seconds, not one');
  // Then it gives the change time to work before it judges again.
  assert.deepEqual(feed(BAD, 3), ['balanced', 'balanced', 'low']);
});

test('one slow second changes nothing, and a hopeless one does at once', () => {
  const { feed } = run('sharp');
  feed(GOOD, 5);
  assert.deepEqual(feed(BAD).concat(feed(GOOD), feed(BAD), feed(GOOD)), Array(4).fill('sharp'));
  assert.deepEqual(feed(AWFUL), ['balanced']);
});

test('it never leaves the ladder', () => {
  const { feed } = run('minimal');
  assert.deepEqual(new Set(feed(AWFUL, 60)), new Set(['minimal']));
  const Top = run('sharp');
  assert.deepEqual(new Set(Top.feed(GOOD, 600)), new Set(['sharp']));
});

test('it steps up only after ten clear seconds, one step at a time', () => {
  const { feed } = run('minimal');
  const Seen = feed(GOOD, 60);
  const First = (Preset) => Seen.indexOf(Preset) + 1;
  assert.ok(First('low') >= 10 && First('low') <= 13, `low after ${First('low')}`);
  assert.ok(First('balanced') - First('low') >= 10);
  assert.ok(First('sharp') - First('balanced') >= 10);
});

test('a picture that stands still says nothing about the link', () => {
  const { feed } = run('low');
  assert.deepEqual(new Set(feed(STILL, 300)), new Set(['low']));
  // And a link that is only coping is not one with room to spare.
  assert.deepEqual(
    new Set(feed({ Sent: 28, Skipped: 3, DelayMs: 200, Kbps: 5000 }, 300)),
    new Set(['low'])
  );
});

test('on a link that carries one preset and not the next, it settles', () => {
  // An hour of a link that is fine with balanced and drowns in sharp.
  const { Auto, feed } = run('balanced');
  const Seen = feed(() => (Auto.Preset() === 'sharp' ? BAD : GOOD), 3600);
  let Changes = 0;
  for (let Index = 1; Index < Seen.length; Index++) if (Seen[Index] !== Seen[Index - 1]) Changes++;
  const Drowning = Seen.filter((Preset) => Preset === 'sharp').length;
  assert.ok(!Seen.includes('low') && !Seen.includes('minimal'), 'never lower than it need be');
  assert.ok(Changes <= 60, `${Changes} changes in an hour`);
  assert.ok(Drowning / Seen.length < 0.04, `${Drowning} seconds of 3600 behind`);
});

test('a link that got better is found out about, however often it failed before', () => {
  const { Auto, feed } = run('balanced');
  feed(() => (Auto.Preset() === 'sharp' ? BAD : GOOD), 1200);
  const Seen = feed(GOOD, 200);
  assert.equal(Seen.at(-1), 'sharp');
  // Once that has held, the next climb is as quick as the first.
  feed(AWFUL);
  assert.notEqual(Auto.Preset(), 'sharp');
  assert.equal(feed(GOOD, 15).at(-1), 'sharp');
});

test('it does not step up on a link nobody has seen carry a whole picture in time', () => {
  // The picture hardly changes, so nothing is late, on a slow link.
  const Calm = { Sent: 2, Skipped: 0, DelayMs: 5 };
  const Unknown = run('low');
  assert.deepEqual(new Set(Unknown.feed({ ...Calm, Kbps: null }, 300)), new Set(['low']));
  const Slow = run('low');
  assert.deepEqual(new Set(Slow.feed({ ...Calm, Kbps: 600 }, 300)), new Set(['low']));
  assert.equal(
    run('low')
      .feed({ ...Calm, Kbps: 1000 }, 60)
      .at(-1),
    'balanced'
  );
});

test('hopelessly behind, it goes straight to what the link carries', () => {
  const { feed } = run('sharp');
  feed(GOOD, 5);
  assert.deepEqual(feed({ ...AWFUL, Kbps: 900 }), ['low']);
  const Worse = run('balanced');
  Worse.feed(GOOD, 5);
  assert.deepEqual(Worse.feed({ ...AWFUL, Kbps: 250 }), ['minimal']);
});

test('frames left out to stay under the ceiling of the preset are not the fault of the link', () => {
  // A film on a local network: balanced sends its 3 Mbit/s, and half the frames.
  const Film = { Sent: 10, Skipped: 10, DelayMs: 20, ReceivedKbps: 2900 };
  const Lan = run('balanced');
  const Seen = Lan.feed(
    () => ({ ...Film, ReceivedKbps: Lan.Auto.Preset() === 'sharp' ? 7600 : 2900, Kbps: 200_000 }),
    60
  );
  assert.ok(!Seen.includes('low'));
  assert.equal(Seen.at(-1), 'sharp');
  // The same where the link has no more than that to give, or the client is slow.
  assert.ok(
    run('balanced')
      .feed({ ...Film, Kbps: 3500 }, 10)
      .includes('low')
  );
  const Weak = { ...Film, ReceivedKbps: 900, Kbps: 200_000 };
  assert.ok(run('balanced').feed(Weak, 10).includes('low'));
});

test('a session starts with what its link carried last time, and lightly when that is not known', () => {
  assert.deepEqual([null, 100, 600, 1500, 1e6].map(StartPreset), [
    'minimal',
    'minimal',
    'low',
    'balanced',
    'balanced',
  ]);
});

test('from a light start it moves on as soon as the first picture has shown the link', () => {
  const link = (Kbps, AtLeast) => ({ Kbps: () => Kbps, AtLeastKbps: () => Kbps ?? AtLeast });
  const begin = () => CreateAutoQuality('minimal', 0, { Starting: true });
  assert.equal(begin().Start(link(null, 5000), 100), 'balanced', 'quick beyond doubt');
  // Not beyond doubt: the next frame tells.
  const Auto = begin();
  assert.equal(Auto.Start(link(null, 500), 100), 'minimal');
  assert.equal(Auto.Start(link(600, 500), 500), 'low');
  // That one was small, and waited for the compressor to start: the first picture of the
  // next preset says more.
  assert.equal(Auto.Start(link(600, 500), 520), 'low');
  assert.equal(Auto.Start(link(90_000, 500), 700), 'balanced');
  assert.equal(Auto.Start(link(900_000, 500), 800), 'balanced', 'from here on it is Sample');
  // Not for ever: a link that is slow is not asked about with every frame.
  const Slow = begin();
  assert.equal(Slow.Start(link(600, 500), 500), 'low');
  assert.equal(Slow.Start(link(600, 500), 5000), 'low');
  assert.equal(Slow.Start(link(90_000, 500), 5100), 'low');
  // One that was picked, or remembered as good, is not touched.
  assert.equal(CreateAutoQuality('minimal', 0).Start(link(9000), 100), 'minimal');
  assert.equal(
    CreateAutoQuality('balanced', 0, { Starting: true }).Start(link(300), 100),
    'balanced'
  );
});

test('the ladder is every preset, lightest first', () => {
  assert.deepEqual([...PRESET_LADDER], ['minimal', 'low', 'balanced', 'sharp']);
});
