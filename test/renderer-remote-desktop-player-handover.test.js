const test = require('node:test');
const assert = require('node:assert/strict');

// Covers remote-desktop-picture.ts: the video element at rest;
// and on a computer without a graphics card: a picture that
// is still on its way to the canvas when the video element takes over is accounted for.
// Otherwise every later acknowledgement waits behind it, and the client stops sending.
// In a file of its own: the page remembers what it found out about the graphics card.
const { Rig, Turn } = require('./helpers/remote-desktop-player-rig');

const CONFIG = { codec: 'avc1.42E01F', width: 1920, height: 1080, fps: 30 };

for (const [Where, CopiedFirst] of [
  ['being copied', false],
  ['waiting to be drawn', true],
]) {
  test(`a picture ${Where} when the video element takes over holds nothing up`, async (t) => {
    const { Player, Decoder, Push, Screen, Log, State } = Rig(t, { Video: true });
    const Come = async (Seq, Key) => {
      await Push(Seq, Key);
      Decoder().Out();
    };
    const Copied = async () => {
      State.Copies.shift()?.Resolve();
      await Turn();
    };
    Player.Configure(CONFIG);
    await Come(1, true);
    State.Shown();
    Player.Resize({ Width: 480, Height: 270 });
    await Come(2, true);
    await Copied();
    Screen();
    State.Idle?.();
    await Come(3);
    Player.Resize({ Width: 1200, Height: 800 });
    await Come(4, true);
    if (CopiedFirst) await Copied();
    State.Shown();
    await Copied();
    for (const Seq of [5, 6, 7]) await Come(Seq);
    assert.equal(Log.Acks.at(-1), 7);
    assert.equal(State.Open.size, 0);
  });
}

test('the video element rests while no pictures come, and plays before the next', async (t) => {
  const { Player, Decoder, Push, Video, State } = Rig(t, { Video: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  Player.Configure(CONFIG);
  await Push(1, true);
  Decoder().Out();
  State.Shown();
  t.mock.timers.tick(900);
  await Push(2);
  Decoder().Out();
  t.mock.timers.tick(900);
  assert.equal(Video.paused, false, 'not while they come');
  t.mock.timers.tick(100);
  assert.equal(Video.paused, true);
  await Push(3);
  Decoder().Out();
  assert.equal(Video.paused, false);
  assert.deepEqual(State.Tracks[0].Written, [1, 2, 3]);
  Player.Close();
  Video.pause = () => assert.fail('nothing runs after it is closed');
  t.mock.timers.tick(5000);
});
