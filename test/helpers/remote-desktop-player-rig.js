// Stand-ins for what the browser gives the Remote Desktop viewer's player: the decoder,
// the video element, the canvas and the screen's frames, which the test moves by hand.
const assert = require('node:assert/strict');

const { RemoteDesktopPlayer } = require('../../dist-test/UI/js/app/lib/remote-desktop-player');

const Turn = () => new Promise((Resolve) => setImmediate(Resolve));

/** In small steps: the mock clock starts a timer begun within a tick at that tick's end. */
function Tick(Test, Ms) {
  for (let Left = Ms; Left > 0; Left -= 100) Test.mock.timers.tick(Math.min(Left, 100));
}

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

/** The element: it plays or rests, and shows a picture when the test says so. */
function FakeVideo(State) {
  const Video = {
    srcObject: null,
    clientWidth: 960,
    paused: true,
    play: async () => {
      Video.paused = false;
    },
    pause: () => {
      Video.paused = true;
    },
    requestVideoFrameCallback: (Run) => {
      State.Shown = Run;
      return 7;
    },
    cancelVideoFrameCallback: () => {
      State.Shown = null;
    },
  };
  return Video;
}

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
      const Make = () => {
        const Frame = {
          timestamp: Chunk.timestamp,
          displayWidth: 1920,
          displayHeight: 1080,
          copyTo: () => new Promise((Resolve, Reject) => State.Copies.push({ Resolve, Reject })),
          close: () => State.Open.delete(Frame),
          clone: Make,
        };
        State.Open.add(Frame);
        return Frame;
      };
      this.Init.output(Make());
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
  const Video = FakeVideo(State);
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

module.exports = { Rig, Tick, Turn };
