const test = require('node:test');
const assert = require('node:assert/strict');

// Covers what the operator does in a Remote Desktop session on its way to the
// client: where on the picture the pointer is (remote-desktop-geometry), what is
// sent and when (remote-desktop-input), and which keys are down
// (remote-desktop-keys).
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const {
  ButtonChanges,
  FitPicture,
  FitRoom,
  PointOnPicture,
  WheelNotches,
} = require('../dist-test/UI/js/app/lib/remote-desktop-geometry.js');
const {
  DetectKeyPlatform,
  IsLetGo,
  KeyTranslator,
  LetGoLabel,
} = require('../dist-test/UI/js/app/lib/remote-desktop-keys.js');
const {
  RemoteDesktopInput,
  SplitText,
} = require('../dist-test/UI/js/app/lib/remote-desktop-input.js');

const Key = (code, Extra = {}) => ({
  code,
  key: Extra.key ?? code,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  timeStamp: 0,
  ...Extra,
});
const Down = (c) => ({ t: 'k', c, d: true });
const Up = (c) => ({ t: 'k', c, d: false });
const At = (X, Y, Inside = true) => ({ X, Y, Inside });

// A clock that only moves when told, and an input that writes down its messages.
function Rig(Platform = 'linux') {
  let Now = 1000;
  let Timers = [];
  const Messages = [];
  const Clock = {
    Now: () => Now,
    After: (Milliseconds, Run) => {
      const Timer = { At: Now + Milliseconds, Run };
      Timers.push(Timer);
      return () => {
        Timers = Timers.filter((Each) => Each !== Timer);
      };
    },
  };
  return {
    Messages,
    Input: new RemoteDesktopInput((Events) => Messages.push(Events), Platform, Clock),
    Pending: () => Timers.length,
    Pass(Milliseconds) {
      const Until = Now + Milliseconds;
      for (;;) {
        const Next = Timers.filter((Timer) => Timer.At <= Until).sort((A, B) => A.At - B.At)[0];
        if (!Next) break;
        Timers = Timers.filter((Timer) => Timer !== Next);
        Now = Next.At;
        Next.Run();
      }
      Now = Until;
    },
  };
}

// --- Where ---------------------------------------------------------------------

test('a picture fills its pane in its own shape, centred on whole pixels', () => {
  const Wide = { Width: 1920, Height: 1080 };
  assert.deepEqual(FitPicture(Wide, { Width: 960, Height: 700 }), {
    X: 0,
    Y: 80,
    Width: 960,
    Height: 540,
  });
  assert.deepEqual(FitPicture(Wide, { Width: 1201, Height: 540 }), {
    X: 120,
    Y: 0,
    Width: 960,
    Height: 540,
  });
  // Upright monitors too.
  const Upright = FitPicture({ Width: 1080, Height: 1920 }, { Width: 1000, Height: 960 });
  assert.deepEqual(Upright, { X: 230, Y: 0, Width: 540, Height: 960 });
});

test('a pane that misses the shape by a rounding is filled, and never a picture at its own size', () => {
  const Picture = { Width: 1280, Height: 720 };
  const In = (Width, Height) => {
    const { X, Y, ...Size } = FitPicture(Picture, { Width, Height });
    return [X, Y, Size.Width, Size.Height];
  };
  assert.deepEqual(In(1315, 741), [0, 0, 1315, 741]);
  assert.deepEqual(In(1315, 745), [0, 2, 1315, 740]);
  assert.deepEqual(In(1960, 1110), [0, 3, 1960, 1103]);
  assert.deepEqual(In(1281, 720), [0, 0, 1280, 720]);
});

test('the room for a monitor has its shape, whatever the shape of what there is', () => {
  const Least = { Width: 672, Height: 320 };
  const Fit = (Monitor, Room, Scale = 1) => {
    const [Own, There] = [Monitor, Room].map(([Width, Height]) => ({ Width, Height }));
    const { Width, Height } = FitRoom(Own, There, Least, Scale);
    return [Width, Height];
  };
  assert.deepEqual(Fit([1920, 1080], [1316, 780]), [1316, 740]);
  assert.deepEqual(Fit([1920, 1080], [1316, 540]), [960, 540]);
  assert.deepEqual(Fit([3440, 1440], [1316, 780]), [1316, 551]);
  // At its own size where that is nearly all of it, and in the screen's own pixels.
  assert.deepEqual(Fit([1280, 720], [1316, 780]), [1280, 720]);
  assert.deepEqual(Fit([2560, 1440], [1316, 780], 2), [1280, 720]);
  assert.deepEqual(Fit([1920, 1080], [1315, 780], 2), [1315, 739.5]);
  // The controls need some of it, as far as there is any.
  assert.deepEqual(Fit([1080, 1920], [1316, 780]), [672, 780]);
  assert.deepEqual(Fit([1080, 1920], [500, 780]), [500, 780]);
  assert.deepEqual(Fit([5120, 1440], [700, 440]), [700, 320]);
  assert.deepEqual(Fit([0, 0], [700, 440]), [700, 440]);
});

test('a pane with no size, or a picture with none, gives an empty box', () => {
  assert.equal(FitPicture({ Width: 1920, Height: 1080 }, { Width: 0, Height: 0 }).Width, 0);
  assert.equal(FitPicture({ Width: 0, Height: 0 }, { Width: 10, Height: 10 }).Width, 0);
  assert.deepEqual(PointOnPicture(5, 5, { X: 0, Y: 0, Width: 0, Height: 0 }), At(0, 0, false));
});

test('the pointer is a fraction of the picture, not of the bars beside it', () => {
  const Picture = { X: 100, Y: 50, Width: 800, Height: 450 };
  assert.deepEqual(PointOnPicture(100, 50, Picture), At(0, 0));
  assert.deepEqual(PointOnPicture(500, 275, Picture), At(0.5, 0.5));
  assert.deepEqual(PointOnPicture(900, 500, Picture), At(1, 1));
  // On a bar: the nearest edge, and not inside.
  assert.deepEqual(PointOnPicture(20, 275, Picture), At(0, 0.5, false));
  assert.deepEqual(PointOnPicture(950, 700, Picture), At(1, 1, false));
});

test('buttons are read from what is down, in the numbers the protocol uses', () => {
  assert.deepEqual(ButtonChanges(0, 1), [{ Button: 0, Down: true }]);
  assert.deepEqual(ButtonChanges(1, 3), [{ Button: 2, Down: true }]);
  assert.deepEqual(ButtonChanges(3, 4), [
    { Button: 0, Down: false },
    { Button: 1, Down: true },
    { Button: 2, Down: false },
  ]);
  assert.deepEqual(ButtonChanges(8, 16), [
    { Button: 3, Down: false },
    { Button: 4, Down: true },
  ]);
});

test('a wheel is counted in notches, a touchpad in parts of one', () => {
  const Wheel = (Extra) => WheelNotches({ deltaX: 0, deltaY: 0, deltaMode: 0, ...Extra });
  // One notch, whatever number of pixels this system scrolls for it.
  assert.deepEqual(Wheel({ deltaY: 100, wheelDeltaY: -120 }), { DX: 0, DY: 1 });
  assert.deepEqual(Wheel({ deltaY: -53, wheelDeltaY: 240 }), { DX: 0, DY: -2 });
  assert.deepEqual(Wheel({ deltaY: 25, wheelDeltaY: -75 }), { DX: 0, DY: 0.25 });
  assert.deepEqual(Wheel({ deltaY: 3, deltaMode: 1 }), { DX: 0, DY: 1 });
  // Turned sideways by the browser because of Shift, which the client hears too.
  assert.deepEqual(Wheel({ deltaX: 100, wheelDeltaX: -120, shiftKey: true }), { DX: 0, DY: 1 });
});

// --- When ----------------------------------------------------------------------

test('a fast mouse sends about 60 messages a second, each with the last position', () => {
  const { Input, Messages, Pass, Pending } = Rig();
  for (let Step = 1; Step <= 1000; Step++) {
    Input.Pointer(At(Step / 1000, 0.5), 0);
    Pass(1);
  }
  Pass(50);
  assert.ok(Messages.length >= 55 && Messages.length <= 62, `${Messages.length} messages`);
  assert.ok(Messages.every((Events) => Events.length === 1));
  assert.deepEqual(Messages.at(-1), [{ t: 'm', x: 1, y: 0.5 }]);
  assert.equal(Pending(), 0, 'no timer runs once the pointer rests');
});

test('a click goes at once, and what waited goes in front of it', () => {
  const { Input, Messages, Pass } = Rig();
  Input.Pointer(At(0.1, 0.1), 0);
  Input.Wheel(0, 1);
  Input.Wheel(0, 0.5);
  Input.Pointer(At(0.2, 0.2), 0);
  Input.Pointer(At(0.3, 0.3), 1);
  assert.deepEqual(Messages, [
    [{ t: 'm', x: 0.1, y: 0.1 }],
    // The last move is left out: the click says where it is.
    [
      { t: 'w', dx: 0, dy: 1.5 },
      { t: 'b', b: 0, d: true, x: 0.3, y: 0.3 },
    ],
  ]);
  Pass(100);
  assert.equal(Messages.length, 2);
});

test('a press beside the picture is not a click, but a drag may end there', () => {
  const { Input, Messages } = Rig();
  Input.Pointer(At(0, 0.5, false), 1);
  Input.Pointer(At(0, 0.5, false), 0);
  assert.deepEqual(Messages.flat(), [{ t: 'm', x: 0, y: 0.5 }]);
  Messages.length = 0;
  Input.Pointer(At(0.5, 0.5), 1);
  Input.Pointer(At(1, 0.5, false), 0);
  assert.deepEqual(Messages.flat(), [
    { t: 'b', b: 0, d: true, x: 0.5, y: 0.5 },
    { t: 'b', b: 0, d: false, x: 1, y: 0.5 },
  ]);
});

test('letting go releases every key and button, once', () => {
  const { Input, Messages } = Rig();
  Input.KeyDown(Key('ShiftLeft', { shiftKey: true }));
  Input.KeyDown(Key('KeyA', { shiftKey: true }));
  Input.Pointer(At(0.5, 0.25), 3);
  Messages.length = 0;
  Input.LetGo();
  assert.deepEqual(Messages, [
    [
      Up('ShiftLeft'),
      Up('KeyA'),
      { t: 'b', b: 0, d: false, x: 0.5, y: 0.25 },
      { t: 'b', b: 2, d: false, x: 0.5, y: 0.25 },
    ],
  ]);
  Input.LetGo();
  assert.equal(Messages.length, 1);
});

test('nothing is sent, and no timer is left, once the input is disposed of', () => {
  const { Input, Messages, Pass, Pending } = Rig('windows');
  Input.Pointer(At(0.1, 0.1), 0);
  Input.Pointer(At(0.2, 0.2), 0);
  Input.KeyDown(Key('ControlLeft', { ctrlKey: true }));
  assert.equal(Pending(), 2);
  Messages.length = 0;
  Input.Dispose();
  Pass(500);
  assert.equal(Pending(), 0);
  assert.deepEqual(Messages, []);
});

test('long text goes in pieces the client accepts, no character cut in two', () => {
  assert.deepEqual(SplitText('abcdef', 4), ['abcd', 'ef']);
  assert.deepEqual(SplitText('abc\u{1F600}d', 4), ['abc', '\u{1F600}d']);
  assert.deepEqual(SplitText(''), []);
  const { Input, Messages } = Rig();
  Input.Text('one\r\ntwo\rthree');
  assert.deepEqual(Messages, [[{ t: 'x', s: 'one\ntwo\nthree' }]]);
});

// --- Keys ----------------------------------------------------------------------

test('keys go by their place on the keyboard, repeats included', () => {
  const Keys = new KeyTranslator('linux');
  assert.deepEqual(Keys.Down(Key('KeyQ', { key: 'a' })), [Down('KeyQ')]);
  assert.deepEqual(Keys.Down(Key('KeyQ', { key: 'a' })), [Down('KeyQ')]);
  assert.deepEqual(Keys.Up(Key('KeyQ', { key: 'a' })), [Up('KeyQ')]);
  for (const Code of ['Tab', 'Escape', 'F5', 'F11', 'IntlBackslash', 'ContextMenu']) {
    assert.deepEqual(Keys.Down(Key(Code)), [Down(Code)]);
  }
  for (const Code of ['Power', 'Sleep', 'WakeUp', 'Fn', 'Unidentified']) {
    assert.deepEqual(Keys.Down(Key(Code)), [], Code);
  }
});

test('a key with no place on the keyboard is typed as what it writes', () => {
  const Keys = new KeyTranslator('windows');
  assert.deepEqual(Keys.Down(Key('', { key: '\u00e9' })), [{ t: 'x', s: '\u00e9' }]);
  // An input method at work, or a dead key: nothing to type yet.
  assert.deepEqual(Keys.Down(Key('', { key: 'Process' })), []);
});

test('AltGr on Windows is the right Alt alone, without the Ctrl nobody pressed', () => {
  const { Input, Messages, Pass } = Rig('windows');
  const Held = { ctrlKey: true, altKey: true };
  Input.KeyDown(Key('ControlLeft', { ctrlKey: true, timeStamp: 10 }));
  Input.KeyDown(Key('AltRight', { ...Held, timeStamp: 10 }));
  Input.KeyDown(Key('KeyQ', { ...Held, key: '@', timeStamp: 60 }));
  Input.KeyUp(Key('KeyQ', { ...Held, timeStamp: 90 }));
  Input.KeyUp(Key('ControlLeft', { altKey: true, timeStamp: 120 }));
  Input.KeyUp(Key('AltRight', { timeStamp: 120 }));
  Pass(500);
  assert.deepEqual(Messages.flat(), [Down('AltRight'), Down('KeyQ'), Up('KeyQ'), Up('AltRight')]);
});

test('a real Ctrl on Windows is sent, by itself or in front of the next key', () => {
  const Alone = Rig('windows');
  Alone.Input.KeyDown(Key('ControlLeft', { ctrlKey: true }));
  assert.deepEqual(Alone.Messages, []);
  Alone.Pass(40);
  assert.deepEqual(Alone.Messages.flat(), [Down('ControlLeft')]);

  const Copy = Rig('windows');
  Copy.Input.KeyDown(Key('ControlLeft', { ctrlKey: true, timeStamp: 1 }));
  Copy.Input.KeyDown(Key('KeyC', { ctrlKey: true, timeStamp: 5 }));
  Copy.Input.KeyUp(Key('KeyC', { ctrlKey: true, timeStamp: 40 }));
  Copy.Input.KeyUp(Key('ControlLeft', { timeStamp: 50 }));
  Copy.Pass(500);
  assert.deepEqual(Copy.Messages.flat(), [
    Down('ControlLeft'),
    Down('KeyC'),
    Up('KeyC'),
    Up('ControlLeft'),
  ]);
});

test('a click or the wheel right after Ctrl on Windows comes behind it, not in front', () => {
  const Clicked = Rig('windows');
  Clicked.Input.KeyDown(Key('ControlLeft', { ctrlKey: true }));
  Clicked.Input.Pointer(At(0.5, 0.5), 1, Key('', { ctrlKey: true }));
  assert.deepEqual(Clicked.Messages.flat(), [
    Down('ControlLeft'),
    { t: 'b', b: 0, d: true, x: 0.5, y: 0.5 },
  ]);
  const Turned = Rig('windows');
  Turned.Input.KeyDown(Key('ControlLeft', { ctrlKey: true }));
  Turned.Input.Wheel(0, 1);
  Turned.Pass(50);
  assert.deepEqual(Turned.Messages.flat(), [Down('ControlLeft'), { t: 'w', dx: 0, dy: 1 }]);
  assert.equal(Turned.Pending(), 0);
});

test('a modifier released where it could not be heard is let go before the next key', () => {
  const Keys = new KeyTranslator('linux');
  Keys.Down(Key('MetaLeft', { metaKey: true }));
  assert.deepEqual(Keys.Down(Key('KeyL')), [Up('MetaLeft'), Down('KeyL')]);
  assert.deepEqual(Keys.LetGo(), [Up('KeyL')]);
});

test('macOS never says a key came up while Command is held, so it is let go at once', () => {
  const Keys = new KeyTranslator('mac');
  assert.deepEqual(Keys.Down(Key('MetaLeft', { metaKey: true })), [Down('MetaLeft')]);
  assert.deepEqual(Keys.Down(Key('KeyC', { metaKey: true })), [Down('KeyC'), Up('KeyC')]);
  assert.deepEqual(Keys.Up(Key('MetaLeft')), [Up('MetaLeft')]);
  // Caps Lock comes as half a press each time.
  assert.deepEqual(Keys.Down(Key('CapsLock')), [Down('CapsLock'), Up('CapsLock')]);
  assert.deepEqual(Keys.Up(Key('CapsLock')), [Down('CapsLock'), Up('CapsLock')]);
  assert.deepEqual(Keys.LetGo(), []);
});

test('nor that of a key that was down before Command, so that is let go of first', () => {
  const Keys = new KeyTranslator('mac');
  Keys.Down(Key('ShiftLeft', { shiftKey: true }));
  Keys.Down(Key('KeyA', { shiftKey: true }));
  assert.deepEqual(Keys.Down(Key('MetaLeft', { metaKey: true, shiftKey: true })), [
    Up('KeyA'),
    Down('MetaLeft'),
  ]);
  assert.deepEqual(Keys.LetGo(), [Up('ShiftLeft'), Up('MetaLeft')]);
  const Elsewhere = new KeyTranslator('linux');
  Elsewhere.Down(Key('KeyA'));
  assert.deepEqual(Elsewhere.Down(Key('MetaLeft', { metaKey: true })), [Down('MetaLeft')]);
});

test('the keys that let go of control are the same three and X on every system', () => {
  const Held = { ctrlKey: true, altKey: true, shiftKey: true };
  assert.equal(IsLetGo(Key('KeyX', Held)), true);
  // Another layout: the X is what counts, wherever it is.
  assert.equal(IsLetGo(Key('KeyB', { ...Held, key: 'X' })), true);
  assert.equal(IsLetGo(Key('KeyX', { ...Held, shiftKey: false })), false);
  assert.equal(IsLetGo(Key('KeyC', Held)), false);
  assert.equal(LetGoLabel('windows'), 'Ctrl+Alt+Shift+X');
  assert.equal(LetGoLabel('mac'), 'Ctrl+Option+Shift+X');
  assert.equal(DetectKeyPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X)'), 'mac');
  assert.equal(DetectKeyPlatform('Mozilla/5.0 (Windows NT 10.0)'), 'windows');
  assert.equal(DetectKeyPlatform('Mozilla/5.0 (X11; Linux x86_64)'), 'linux');
});
