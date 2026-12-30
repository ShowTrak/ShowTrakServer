const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/UI/js/app/lib/remote-desktop-player.ts, remote-desktop-picture.ts and
// remote-desktop-frames.ts: every frame is acknowledged once, whatever became of it,
// nothing runs while no frame comes, and nothing is left when the player closes. The
// decoder, the video element, the canvas and the screen's frames are stand-ins the test
// moves by hand; the real ones are run by the end-to-end checks.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const { DecoderChoice, FrameLedger } = require('../dist-test/UI/js/app/lib/remote-desktop-frames');
const { RemoteDesktopPlayer } = require('../dist-test/UI/js/app/lib/remote-desktop-player');

const CONFIG = { codec: 'avc1.42E01F', width: 1920, height: 1080, fps: 30 };
const Turn = () => new Promise((Resolve) => setImmediate(Resolve));

/** What takes frames and shows them in a video element. */
const FakeTrack = (State) =>
  class {
    constructor() {
      Object.assign(this, { Written: [], Stopped: false });
      State.Tracks.push(this);
      const write = async (Frame) => {
        // It is the track's from here on, whatever becomes of it.
        Frame.close();
        this.Written.push(Frame.timestamp / 1000);
      };
      this.writable = { getWriter: () => ({ write }) };
    }
    stop() {
      this.Stopped = true;
    }
  };

/** For a page without a graphics card, which takes the pixels out of its frames. */
const Copying = (State) => ({
  requestIdleCallback: (Run) => {
    State.Idle = Run;
    return 1;
  },
  ImageData: class {
    constructor(Width, Height) {
      Object.assign(this, { width: Width, height: Height, data: {} });
    }
  },
  OffscreenCanvas: class {
    constructor() {
      this.getContext = () => ({ canvas: this, putImageData: () => undefined });
    }
  },
});

/** A player with stand-ins for what the browser gives it. */
function Rig(Test, { Supports = () => true, Video: WithVideo = false } = {}) {
  const Saved = {};
  const State = {
    Decoders: [],
    Raf: null,
    Open: new Set(),
    Hidden: false,
    Tracks: [],
    Shown: null,
    Copies: [],
    Idle: null,
  };
  class FakeDecoder {
    static async isConfigSupported(Config) {
      return { supported: Supports(Config) };
    }
    constructor(Init) {
      this.Init = Init;
      this.state = 'unconfigured';
      this.Chunks = [];
      State.Decoders.push(this);
    }
    configure(Config) {
      this.Config = Config;
      this.state = 'configured';
    }
    decode(Chunk) {
      if (this.Broken) throw new Error('broken');
      this.Chunks.push(Chunk);
    }
    close() {
      this.state = 'closed';
    }
    /** Hand out the picture of the oldest frame that is still in here. */
    Out() {
      const Chunk = this.Chunks.shift();
      const Frame = {
        timestamp: Chunk.timestamp,
        displayWidth: 1920,
        displayHeight: 1080,
        copyTo: () => new Promise((Resolve, Reject) => State.Copies.push({ Resolve, Reject })),
        close: () => State.Open.delete(Frame),
      };
      State.Open.add(Frame);
      this.Init.output(Frame);
    }
    Fail() {
      this.state = 'closed';
      this.Init.error(new Error('decoding failed'));
    }
  }
  const Globals = {
    ...Copying(State),
    MediaStreamTrackGenerator: WithVideo ? FakeTrack(State) : undefined,
    MediaStream: class {
      constructor(Tracks) {
        this.Tracks = Tracks;
      }
    },
    VideoDecoder: FakeDecoder,
    EncodedVideoChunk: class {
      constructor(Init) {
        Object.assign(this, Init);
      }
    },
    requestAnimationFrame: (Run) => {
      assert.equal(State.Raf, null, 'one frame of the screen at a time');
      State.Raf = Run;
      return 1;
    },
    cancelAnimationFrame: () => {
      State.Raf = null;
    },
    document: {
      // No graphics card, for the test that looks for one.
      createElement: () => ({ getContext: () => null }),
      get hidden() {
        return State.Hidden;
      },
    },
  };
  for (const [Name, Value] of Object.entries(Globals)) {
    Saved[Name] = Object.getOwnPropertyDescriptor(globalThis, Name);
    Object.defineProperty(globalThis, Name, { value: Value, configurable: true, writable: true });
  }
  const Log = { Acks: [], Keys: 0, First: 0, Failed: 0, Placed: [], Draws: 0, Errors: 0 };
  const Canvas = {
    width: 1,
    height: 1,
    getContext: () => ({
      drawImage: (Image) => {
        Log.Draws += 1;
        Log.Image = Image;
      },
    }),
  };
  const Video = {
    srcObject: null,
    clientWidth: 960,
    play: async () => undefined,
    requestVideoFrameCallback: (Run) => {
      State.Shown = Run;
      return 7;
    },
    cancelVideoFrameCallback: () => {
      State.Shown = null;
    },
  };
  const Player = new RemoteDesktopPlayer(
    { Video, Canvas },
    {
      Acknowledge: (Seq) => Log.Acks.push(Seq),
      RequestKeyFrame: () => (Log.Keys += 1),
      OnFirstPicture: () => (Log.First += 1),
      OnPlaced: (Picture) => Log.Placed.push(Picture),
      OnFailed: () => (Log.Failed += 1),
      OnError: () => (Log.Errors += 1),
    }
  );
  Player.Resize({ Width: 960, Height: 600 });
  Test.after(() => {
    Player.Close();
    for (const [Name, Descriptor] of Object.entries(Saved)) {
      if (Descriptor) Object.defineProperty(globalThis, Name, Descriptor);
      else delete globalThis[Name];
    }
  });
  return {
    Player,
    Canvas,
    Video,
    Log,
    State,
    Decoder: () => State.Decoders.at(-1),
    Push: async (Seq, Key = false) => {
      Player.Push({ Seq, Key, Data: new Uint8Array(4) });
      await Turn();
    },
    /** The screen shows its next frame. */
    Screen: () => {
      const Run = State.Raf;
      State.Raf = null;
      Run?.();
    },
  };
}

test('the ledger answers with the last frame that everything up to is done with', () => {
  const Ledger = new FrameLedger();
  for (const Seq of [1, 2, 3, 4]) Ledger.Arrived(Seq);
  assert.equal(Ledger.Settled(2, false), null);
  assert.deepEqual(Ledger.Settled(1, true), { Seq: 2, Dropped: 1 });
  assert.equal(Ledger.Settled(1, true), null, 'once each');
  assert.deepEqual(Ledger.Unsettled(), [3, 4]);
  assert.deepEqual(Ledger.Settled(3, true), { Seq: 3, Dropped: 0 });
  assert.equal(Ledger.Settled(9, true), null, 'one that never came');
  assert.deepEqual(Ledger.Settled(4, false), { Seq: 4, Dropped: 1 });
});

test('a decoder that never worked gives way to the next, one that did is given a second go', () => {
  const Choice = new DecoderChoice();
  assert.equal(Choice.Kind, 'prefer-hardware');
  Choice.Failed(true, 0);
  Choice.Failed(true, 1000);
  assert.equal(Choice.Kind, 'prefer-hardware');
  Choice.Failed(true, 2000);
  assert.equal(Choice.Kind, 'no-preference', 'three times in 20 seconds is enough');
  Choice.Failed(false, 3000);
  assert.equal(Choice.Kind, 'prefer-software');
  // Now and then over an evening is not a decoder that does not work.
  for (let Minute = 1; Minute < 20; Minute++) Choice.Failed(true, Minute * 60_000);
  assert.equal(Choice.Kind, 'prefer-software');
  Choice.Failed(false, 2_000_000);
  assert.equal(Choice.Kind, null);
});

test('a frame is decoded, drawn once and acknowledged when it is drawn', async (t) => {
  const { Player, Push, Decoder, Screen, Log, Canvas, State } = Rig(t);
  Player.Configure(CONFIG);
  await Push(1, true);
  const { codec, optimizeForLatency, hardwareAcceleration, description } = Decoder().Config;
  assert.deepEqual(
    [codec, optimizeForLatency, hardwareAcceleration, description],
    [CONFIG.codec, true, 'prefer-hardware', undefined]
  );
  assert.equal(Decoder().Chunks[0].type, 'key');
  Decoder().Out();
  assert.deepEqual(Log.Acks, [], 'not before it is on the screen');
  Screen();
  assert.deepEqual([Log.Acks, Log.Draws, Log.First], [[1], 1, 1]);
  assert.deepEqual([Canvas.width, Canvas.height], [960, 540]);
  assert.deepEqual(Log.Placed, [{ X: 0, Y: 30, Width: 960, Height: 540 }]);
  assert.equal(State.Raf, null, 'nothing runs until the next frame comes');
});

test('frames that come faster than the screen draws are acknowledged and not drawn', async (t) => {
  const { Player, Push, Decoder, Screen, Log, State } = Rig(t);
  Player.Configure(CONFIG);
  await Push(1, true);
  await Push(2);
  await Push(3);
  Decoder().Out();
  Decoder().Out();
  Decoder().Out();
  assert.deepEqual(Log.Acks, [1, 2]);
  assert.equal(State.Open.size, 1, 'the pictures not shown are let go of');
  Screen();
  assert.deepEqual([Log.Acks, Log.Draws], [[1, 2, 3], 1]);
});

test('frames before the first that decoding can start from are thrown away', async (t) => {
  const { Player, Push, Decoder, Log } = Rig(t);
  Player.Configure(CONFIG);
  await Push(5);
  await Push(6);
  assert.deepEqual(Log.Acks, [5, 6]);
  assert.equal(Log.Keys, 1, 'one request, not one for each');
  await Push(7, true);
  assert.equal(Decoder().Chunks.length, 1);
});

test('after an error there is a new decoder, and every frame is accounted for', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Player, Push, Decoder, Screen, Log, State } = Rig(t);
  Player.Configure(CONFIG);
  await Push(1, true);
  Decoder().Out();
  Screen();
  await Push(2);
  await Push(3);
  const First = Decoder();
  First.Fail();
  assert.deepEqual(Log.Acks, [1, 2, 3]);
  assert.equal(Log.Keys, 1);
  await Push(4);
  await Push(5, true);
  assert.notEqual(Decoder(), First);
  assert.equal(Decoder().Config.hardwareAcceleration, 'prefer-hardware');
  Decoder().Out();
  Screen();
  assert.deepEqual(Log.Acks, [1, 2, 3, 4, 5]);
  assert.equal(Log.Failed, 0);
  assert.equal(State.Decoders.length, 2);
});

test('a request for a new start that comes too soon is made later, not forgotten', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Player, Push, Decoder, Screen, Log } = Rig(t);
  Player.Configure(CONFIG);
  await Push(1, true);
  Decoder().Out();
  Screen();
  Decoder().Fail();
  await Push(2, true);
  Decoder().Out();
  Screen();
  // The client's picture is still: no other frame comes to ask because of.
  Decoder().Fail();
  assert.equal(Log.Keys, 1);
  t.mock.timers.tick(1000);
  assert.equal(Log.Keys, 2);
});

test('when no kind of decoder manages the stream, the viewer is told once', async (t) => {
  const Tried = [];
  const { Player, Push, Log } = Rig(t, {
    Supports: (Config) => {
      Tried.push(Config.hardwareAcceleration);
      return false;
    },
  });
  Player.Configure(CONFIG);
  await Push(1, true);
  await Push(2);
  assert.deepEqual(Tried, ['prefer-hardware', 'no-preference', 'prefer-software']);
  assert.equal(Log.Failed, 1);
  assert.deepEqual(Log.Acks, [1, 2]);
  assert.equal(Log.Keys, 0);
});

test('a decoder that sits on a frame does not hold the client up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Player, Push, Decoder, Screen, Log } = Rig(t);
  Player.Configure(CONFIG);
  await Push(1, true);
  t.mock.timers.tick(400);
  assert.deepEqual(Log.Acks, [1]);
  // It is still drawn when it does come, and not acknowledged again.
  Decoder().Out();
  Screen();
  assert.deepEqual([Log.Acks, Log.Draws], [[1], 1]);
});

test('in a window nobody can see, frames are acknowledged as they come and not drawn', async (t) => {
  const { Player, Push, Decoder, Screen, Log, State } = Rig(t);
  Player.Configure(CONFIG);
  State.Hidden = true;
  await Push(1, true);
  Decoder().Out();
  await Push(2);
  Decoder().Out();
  assert.deepEqual([Log.Acks, Log.Draws], [[1, 2], 0]);
  // It can be seen again: the newest picture is there.
  State.Hidden = false;
  Screen();
  assert.deepEqual([Log.Acks, Log.Draws], [[1, 2], 1]);
});

test('a pane that changes size is drawn again without a new frame', async (t) => {
  const { Player, Push, Decoder, Screen, Log, Canvas } = Rig(t);
  Player.Configure(CONFIG);
  await Push(1, true);
  Decoder().Out();
  Screen();
  Player.Resize({ Width: 480, Height: 270 });
  assert.deepEqual([Canvas.width, Canvas.height, Log.Draws], [480, 270, 2]);
  assert.deepEqual(Log.Acks, [1]);
});

test('closing leaves nothing behind, and nothing that comes later is looked at', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Player, Push, Decoder, Screen, Log, State } = Rig(t);
  Player.Configure(CONFIG);
  await Push(1, true);
  Decoder().Out();
  Screen();
  await Push(2);
  Player.Close();
  assert.equal(Decoder().state, 'closed');
  await Push(3);
  t.mock.timers.tick(5000);
  assert.deepEqual(Log.Acks, [1], 'nobody is listening any more');
  Player.Resize({ Width: 480, Height: 270 });
  assert.equal(Log.Draws, 1);
  assert.deepEqual([State.Open.size, State.Raf], [0, null]);
});

test('closing with a picture waiting for the screen lets go of both', async (t) => {
  const { Player, Push, Decoder, State } = Rig(t);
  Player.Configure(CONFIG);
  await Push(1, true);
  Decoder().Out();
  assert.notEqual(State.Raf, null);
  Player.Close();
  assert.deepEqual([State.Open.size, State.Raf, Decoder().state], [0, null, 'closed']);
});

// --- With a video element, which is what there is as a rule --------------------------

test('a frame goes to the video element as it came, and nothing is drawn here', async (t) => {
  const { Player, Push, Decoder, Log, State, Video, Canvas } = Rig(t, { Video: true });
  assert.deepEqual([Video.hidden, Canvas.hidden], [false, true]);
  Player.Configure(CONFIG);
  await Push(1, true);
  Decoder().Out();
  const [Track] = State.Tracks;
  assert.deepEqual(Video.srcObject.Tracks, [Track]);
  assert.deepEqual([Track.Written, Log.Acks], [[1], [1]]);
  assert.deepEqual(Log.Placed, [{ X: 0, Y: 30, Width: 960, Height: 540 }]);
  assert.equal(Log.First, 0, 'not before it is on the screen');
  State.Shown();
  await Push(2);
  Decoder().Out();
  assert.deepEqual([Track.Written, Log.Acks, Log.First], [[1, 2], [1, 2], 1]);
  assert.deepEqual([Log.Draws, State.Raf, State.Open.size], [0, null, 0]);
  // The element scales what it has: there is only a place to give it.
  Player.Resize({ Width: 480, Height: 270 });
  assert.deepEqual(Log.Placed[1], { X: 0, Y: 0, Width: 480, Height: 270 });
  Player.Resize({ Width: 480, Height: 270 });
  assert.equal(Log.Placed.length, 2);
  Player.Close();
  assert.deepEqual([Track.Stopped, Video.srcObject], [true, null]);
});

test('a window that cannot be seen is no reason to doubt the video element', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Player, Push, Decoder, Log, State, Video } = Rig(t, { Video: true });
  Player.Configure(CONFIG);
  State.Hidden = true;
  await Push(1, true);
  Decoder().Out();
  t.mock.timers.tick(10_000);
  assert.deepEqual([Log.Acks, Log.Errors, Video.hidden], [[1], 0, false]);
  State.Hidden = false;
  State.Shown();
  t.mock.timers.tick(10_000);
  assert.deepEqual([Log.First, Log.Errors], [1, 0]);
});

// CONFIG is 1920 wide.
test('at less than half its size the picture is drawn on the canvas, and back', async (t) => {
  const { Player, Decoder, Push, Screen, Log, State, Video, Canvas } = Rig(t, { Video: true });
  Player.Configure(CONFIG);
  await Push(1, true);
  Decoder().Out();
  State.Shown();
  Player.Resize({ Width: 900, Height: 600 });
  Player.Resize({ Width: 880, Height: 600 });
  assert.equal(Log.Keys, 1, 'the picture may stand still: it is asked for, once');
  assert.equal(Video.hidden, false, 'and seen until the canvas has it');
  await Push(2, true);
  Decoder().Out();
  assert.equal(Video.hidden, false);
  Screen();
  assert.deepEqual([Video.hidden, Canvas.hidden, Log.Draws], [true, false, 1]);
  assert.equal(State.Tracks[0].Stopped, true);
  // One waits to be drawn as the pane grows again: it is accounted for all the same.
  await Push(3);
  Decoder().Out();
  Player.Resize({ Width: 1200, Height: 800 });
  await Push(4, true);
  Decoder().Out();
  assert.deepEqual([Video.hidden, Canvas.hidden], [false, false]);
  State.Shown();
  assert.deepEqual([Video.hidden, Canvas.hidden, Canvas.width], [false, true, 1]);
  assert.deepEqual(Log.Acks, [1, 2, 3, 4]);
  assert.deepEqual([Log.First, Log.Errors], [1, 0]);
});

// Last: the page remembers it, and so does this file.
test('a video element that shows nothing gives way to the canvas, for good', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const First = Rig(t, { Video: true });
  First.Player.Configure(CONFIG);
  await First.Push(1, true);
  First.Decoder().Out();
  First.Video.clientWidth = 0;
  t.mock.timers.tick(3000);
  assert.equal(First.Video.hidden, false, 'a dialog still opening shows nothing yet');
  First.Video.clientWidth = 960;
  t.mock.timers.tick(1500);
  assert.deepEqual([First.Video.hidden, First.Canvas.hidden], [true, false]);
  assert.deepEqual([First.Log.Errors, First.State.Tracks[0].Stopped], [1, true]);
  assert.equal(First.Log.Keys, 1, 'a picture that stands still has to come once more');
  await First.Push(2, true);
  First.Decoder().Out();
  First.Screen();
  assert.deepEqual([First.Log.First, First.Log.Draws, First.Log.Acks], [1, 1, [1, 2]]);
  First.Player.Close();
  assert.deepEqual([First.Canvas.width, First.Canvas.height], [1, 1]);
});

test('and the next session starts with the canvas', (t) => {
  const { State, Canvas } = Rig(t, { Video: true });
  assert.deepEqual([State.Tracks.length, Canvas.hidden], [0, false]);
});

// Pictures are copied out of their frames once it is known (see
// remote-desktop-software), which the first of these tests finds out.
async function WithoutCard(t) {
  const Here = Rig(t);
  Here.Player.Configure(CONFIG);
  await Here.Push(1, true);
  Here.Decoder().Out();
  // Known since the last test that looked: copied from the first picture on.
  Here.State.Copies.shift()?.Resolve();
  await Turn();
  Here.Screen();
  Here.State.Idle?.();
  return Here;
}

test('without a graphics card pictures are copied, the newest if it cannot keep up', async (t) => {
  const { Player, Push, Decoder, Screen, Log, State } = await WithoutCard(t);
  for (const Seq of [2, 3, 4]) {
    await Push(Seq);
    Decoder().Out();
  }
  assert.equal(State.Copies.length, 1, 'one at a time');
  assert.deepEqual(Log.Acks, [1], 'the one being copied is not done with yet');
  State.Copies.shift().Resolve();
  await Turn();
  assert.equal(State.Copies.length, 1);
  State.Copies.shift().Resolve();
  await Turn();
  Screen();
  assert.deepEqual([Log.Acks.at(-1), Log.Draws], [4, 2], 'the third is never drawn');
  assert.ok(Log.Image instanceof globalThis.OffscreenCanvas);
  assert.equal(State.Open.size, 0, 'no frame is kept');
  Player.Resize({ Width: 480, Height: 270 });
  assert.equal(Log.Draws, 3, 'and there is still a picture to draw again');
});

test('a picture that cannot be copied is let go of, and the next is drawn as it is', async (t) => {
  const { Push, Decoder, Screen, Log, State } = await WithoutCard(t);
  await Push(2);
  Decoder().Out();
  State.Copies.shift().Reject(new Error('not this format'));
  await Turn();
  assert.deepEqual([Log.Acks, State.Open.size], [[1, 2], 0]);
  await Push(3);
  Decoder().Out();
  Screen();
  assert.deepEqual([Log.Acks, Log.Draws, State.Copies.length], [[1, 2, 3], 2, 0]);
});

test('closing while a picture is being copied leaves nothing', async (t) => {
  const { Player, Push, Decoder, Log, State } = await WithoutCard(t);
  await Push(2);
  Decoder().Out();
  await Push(3);
  Decoder().Out();
  Player.Close();
  State.Copies.shift().Resolve();
  await Turn();
  assert.deepEqual([State.Open.size, State.Raf, State.Copies.length], [0, null, 0]);
  assert.deepEqual([Log.Acks, Log.Draws], [[1], 1]);
});
