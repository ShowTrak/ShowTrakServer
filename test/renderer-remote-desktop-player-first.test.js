const test = require('node:test');
const assert = require('node:assert/strict');

// Covers the first picture in the video element (remote-desktop-picture.ts). What is
// written before the element has taken up its track is lost, and a client's screen that
// stands still sends no other: it is written again until it is on the screen. Seen on
// Windows, where enlarging such a picture left it on the canvas for good.
const { Rig, Tick } = require('./helpers/remote-desktop-player-rig');

const CONFIG = { codec: 'avc1.42E01F', width: 1920, height: 1080, fps: 30 };

async function Begin(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const All = Rig(t, { Video: true });
  All.Come = async (Seq, Key) => {
    await All.Push(Seq, Key);
    All.Decoder().Out();
  };
  All.Player.Configure(CONFIG);
  await All.Come(1, true);
  return All;
}

test('the newest picture is written again until one is on the screen', async (t) => {
  const { Come, State, Log } = await Begin(t);
  const [Track] = State.Tracks;
  assert.deepEqual([Track.Written, State.Open.size], [[1], 1], 'one is kept');
  Tick(t, 100);
  Tick(t, 100);
  assert.deepEqual([Track.Written, State.Open.size], [[1, 1, 1], 1]);
  await Come(2);
  assert.equal(State.Open.size, 1, 'the newer one instead of the older');
  Tick(t, 100);
  assert.deepEqual(Track.Written, [1, 1, 1, 2, 2]);
  assert.deepEqual(Log.Acks, [1, 2], 'acknowledged once each');
  State.Shown();
  assert.equal(State.Open.size, 0);
  await Come(3);
  Tick(t, 5000);
  assert.deepEqual([Track.Written, State.Open.size], [[1, 1, 1, 2, 2, 3], 0]);
  assert.deepEqual([Log.First, Log.Errors], [1, 0]);
});

test('nothing is written again while it cannot be seen, and it goes on afterwards', async (t) => {
  const { State, Video, Log } = await Begin(t);
  const [Track] = State.Tracks;
  State.Hidden = true;
  Tick(t, 5000);
  State.Hidden = false;
  Video.clientWidth = 0;
  Tick(t, 5000);
  assert.deepEqual([Track.Written, State.Open.size], [[1], 1]);
  Video.clientWidth = 960;
  Tick(t, 100);
  assert.deepEqual([Track.Written, Log.Errors], [[1, 1], 0]);
});

test('closing lets go of the picture that was kept', async (t) => {
  const { Player, State } = await Begin(t);
  Player.Close();
  Tick(t, 5000);
  assert.deepEqual([State.Open.size, State.Tracks[0].Written], [0, [1]]);
});

test('so does a change to the canvas, which is no fault of the video element', async (t) => {
  const { Player, Come, Screen, State, Video, Log } = await Begin(t);
  Player.Resize({ Width: 480, Height: 270 });
  await Come(2, true);
  assert.deepEqual([State.Tracks[0].Written, State.Open.size], [[1], 1], 'the one to draw');
  Tick(t, 5000);
  Screen();
  assert.deepEqual([Video.hidden, Log.First, Log.Errors, Log.Acks], [true, 1, 0, [1, 2]]);
  Player.Resize({ Width: 960, Height: 600 });
  await Come(3, true);
  assert.equal(State.Tracks.length, 2, 'the video element is used again');
});

// Last: the page remembers it, and so does this file.
test('a video element that is no good gives way after a second and a half', async (t) => {
  const { State, Video, Canvas, Log } = await Begin(t);
  Tick(t, 1400);
  assert.deepEqual([Video.hidden, Log.Errors], [false, 0]);
  Tick(t, 100);
  assert.deepEqual([Video.hidden, Canvas.hidden, Log.Errors], [true, false, 1]);
  const { length } = State.Tracks[0].Written;
  Tick(t, 5000);
  assert.deepEqual([State.Tracks[0].Written.length, State.Open.size], [length, 0]);
});
