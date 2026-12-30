const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/UI/js/app/lib/remote-desktop-island.ts: when the controls over the
// picture come, and when they go again. The page is a stand-in, and so is the clock.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const {
  IsAtEdge,
  RemoteDesktopIsland,
  SHOW_FOR_MS,
  TELL_FOR_MS,
} = require('../dist-test/UI/js/app/lib/remote-desktop-island.js');

const WIDTH = 1200;
/** Longer than a pointer has to rest, and than the island outlives it. */
const DWELL = 300;
const GONE = 700;

function Rig(t, { InControl = false, TopAt = 8 } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let Now = 0;
  t.mock.method(performance, 'now', () => Now);
  const Saved = globalThis.document;
  const Classes = new Set();
  const Part = (Extra = {}) => Object.assign(new EventTarget(), Extra);
  const Root = Part({
    classList: {
      add: (Name) => Classes.add(Name),
      remove: (...Names) => Names.forEach((Name) => Classes.delete(Name)),
      toggle: (Name, On) => (On ? Classes.add(Name) : Classes.delete(Name)),
    },
    getBoundingClientRect: () => ({ left: 0, top: 32, width: WIDTH }),
  });
  const Kept = new Set();
  const Button = { closest: () => null };
  const Top = Part({
    offsetTop: TopAt,
    contains: (Target) => Target === Button,
    querySelector: (Selector) => ([...Kept].some((Each) => Selector.includes(Each)) ? {} : null),
  });
  const Stage = Part();
  globalThis.document = { fullscreenElement: null };
  const Stop = new AbortController();
  const State = { InControl, Hidden: 0 };
  const Island = new RemoteDesktopIsland(
    { Root, Top, Stage },
    () => State.InControl,
    () => (State.Hidden += 1),
    Stop.signal
  );
  t.after(() => {
    Stop.abort();
    globalThis.document = Saved;
  });
  const send = (To, Type, X, Y, Extra = {}) => {
    const Made = Object.assign(new Event(Type), {
      clientX: X,
      clientY: 32 + Y,
      buttons: 0,
      pointerType: 'mouse',
      ...Extra,
    });
    if (Extra.on) Object.defineProperty(Made, 'target', { value: Extra.on });
    To.dispatchEvent(Made);
  };
  const wait = (Ms) => {
    for (let Past = 0; Past < Ms; Past += 10) {
      Now += 10;
      t.mock.timers.tick(10);
    }
  };
  const rig = {
    Island,
    Kept,
    State,
    Stop,
    wait,
    move: (X, Y, Extra) => send(Root, 'pointermove', X, Y, Extra),
    leave: (X, Y) => send(Root, 'pointerleave', X, Y),
    press: (X, Y, Extra) => send(Stage, 'pointerdown', X, Y, { buttons: 1, ...Extra }),
    onIsland: () => send(Root, 'pointermove', WIDTH / 2, 20, { on: Button }),
    focus: () => Top.dispatchEvent(new Event('focusin')),
    shown: () => Classes.has('has-island'),
    telling: () => Classes.has('is-telling'),
  };
  /** What it shows of itself at first is over. */
  rig.float = () => {
    Island.Reveal();
    wait(SHOW_FOR_MS + GONE);
    assert.equal(rig.shown(), false);
  };
  return rig;
}

test('the edge is thin where a click there is for the client, and only near the middle', () => {
  const At = (Extra) =>
    IsAtEdge({ X: 600, Y: 0, Width: WIDTH, FullScreen: true, InControl: true, ...Extra });
  assert.equal(At({}), true);
  assert.equal(At({ Y: 2 }), true);
  assert.equal(At({ X: 450, Y: 2 }), true);
  assert.equal(At({ X: 450, Y: 3 }), false);
  // But all of the bar that shows where to go.
  assert.equal(At({ Y: 9 }), true);
  assert.equal(At({ Y: 10 }), false);
  // A pointer does not stop at the edge of a window as it does at that of a screen.
  assert.equal(At({ Y: 9, FullScreen: false }), true);
  assert.equal(At({ Y: 10, FullScreen: false }), false);
  // While viewing there is nothing to be in the way of.
  assert.equal(At({ Y: 35, InControl: false }), true);
  assert.equal(At({ Y: 36, InControl: false }), false);
  // The corners are for the client's own menus.
  assert.equal(At({ X: 401 }), true);
  assert.equal(At({ X: 399 }), false);
  // In a small window the island takes more than its third.
  assert.equal(At({ X: 70, Width: 480 }), true);
});

test('it shows itself for a moment', (t) => {
  const { Island, State, shown, wait } = Rig(t);
  assert.equal(shown(), false);
  Island.Reveal();
  assert.equal(shown(), true);
  wait(SHOW_FOR_MS - 100);
  assert.equal(shown(), true);
  wait(GONE);
  assert.equal(shown(), false);
  assert.equal(State.Hidden, 1);
});

test('pinned it stays, whatever is done on the client, and nothing looks after it', (t) => {
  const { Island, float, move, press, onIsland, shown, telling, wait } = Rig(t, {
    InControl: true,
  });
  float();
  Island.SetPinned(true);
  assert.equal(shown(), true);
  move(600, 300);
  press(600, 300);
  wait(10_000);
  assert.equal(shown(), true);
  const Looks = t.mock.method(performance, 'now').mock;
  wait(5000);
  assert.equal(Looks.callCount(), 0);
  Looks.restore();
  // What is told for a moment is.
  Island.TellHowToLetGo();
  assert.equal(telling(), true);
  wait(TELL_FOR_MS + GONE);
  assert.deepEqual([shown(), telling()], [true, false]);
  // Let go of, it waits for the pointer that did it to leave.
  onIsland();
  Island.SetPinned(false);
  wait(3000);
  assert.equal(shown(), true);
  move(600, 300);
  wait(GONE);
  assert.equal(shown(), false);
});

test('a pointer passing the edge does not bring it, one that rests there does', (t) => {
  const { float, move, press, shown, wait } = Rig(t, { InControl: true });
  float();
  move(600, 0);
  wait(100);
  move(600, 60);
  wait(DWELL);
  assert.equal(shown(), false);
  // Nor one that drags something there.
  move(600, 0, { buttons: 1 });
  wait(DWELL);
  assert.equal(shown(), false);
  move(600, 0);
  wait(DWELL);
  assert.equal(shown(), true);
  wait(5000);
  assert.equal(shown(), true, 'it stays with a pointer that has not moved on');
  // A click on the client: out of its way at once.
  press(600, 100);
  assert.equal(shown(), false);
});

test('it goes a moment after the pointer has left it, and not when that comes back', (t) => {
  const { float, move, onIsland, shown, wait } = Rig(t);
  float();
  move(600, 0);
  wait(DWELL);
  onIsland();
  wait(3000);
  assert.equal(shown(), true);
  move(600, 200);
  wait(200);
  assert.equal(shown(), true);
  onIsland();
  wait(GONE);
  assert.equal(shown(), true);
  move(600, 200);
  wait(GONE);
  assert.equal(shown(), false);
});

test('an open menu and somebody working it by keyboard keep it', (t) => {
  for (const Reason of ['aria-expanded', 'focus-visible']) {
    const { float, focus, Kept, shown, wait } = Rig(t);
    float();
    Kept.add(Reason);
    focus();
    wait(5000);
    assert.equal(shown(), true, Reason);
    Kept.clear();
    wait(GONE);
    assert.equal(shown(), false, Reason);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a pointer that went on into the title bar was asking for it, too', (t) => {
  const { float, leave, shown, wait } = Rig(t, { InControl: true });
  float();
  leave(100, 5);
  wait(DWELL);
  assert.equal(shown(), false, 'far from the middle');
  leave(600, 400);
  wait(DWELL);
  assert.equal(shown(), false, 'out of another side');
  leave(600, -10);
  wait(DWELL);
  assert.equal(shown(), true);
  // Nothing is heard of the pointer there, so it goes by itself.
  wait(SHOW_FOR_MS + GONE);
  assert.equal(shown(), false);
});

test('on the way down to an island below the menu bar of a Mac it stays', (t) => {
  const { float, leave, move, onIsland, shown, wait } = Rig(t, { InControl: true, TopAt: 72 });
  float();
  move(600, 0);
  wait(DWELL);
  assert.equal(shown(), true);
  // The menu bar has come down, and the pointer is over that.
  leave(600, 0);
  wait(1500);
  assert.equal(shown(), true);
  move(600, 40);
  wait(3000);
  assert.equal(shown(), true, 'between the two');
  onIsland();
  wait(3000);
  assert.equal(shown(), true);
  move(600, 300);
  wait(GONE);
  assert.equal(shown(), false);
  // Without having asked for it, the same place brings nothing.
  move(600, 40);
  wait(DWELL);
  assert.equal(shown(), false);
});

test('a finger touches the edge, and touches the picture to send it away', (t) => {
  const { float, press, shown } = Rig(t, { InControl: true });
  float();
  press(600, 0, { pointerType: 'touch' });
  assert.equal(shown(), true);
  press(600, 300, { pointerType: 'touch' });
  assert.equal(shown(), false);
});

test('with the viewer gone nothing of it runs on', (t) => {
  const { Island, move, float, shown, Stop, wait } = Rig(t);
  float();
  move(600, 0);
  Stop.abort();
  wait(DWELL);
  assert.equal(shown(), false);
  assert.ok(Island);
});

test('how to let go is told for a moment when control is taken, and is over with it', (t) => {
  const rig = Rig(t, { InControl: true });
  rig.float();
  rig.Island.TellHowToLetGo();
  assert.deepEqual([rig.shown(), rig.telling()], [true, true]);
  // The pointer stays on it: another width would move the buttons from under that.
  rig.onIsland();
  rig.wait(TELL_FOR_MS + 10);
  assert.deepEqual([rig.shown(), rig.telling()], [true, true]);
  // It goes with the island.
  rig.move(600, 300);
  rig.wait(GONE);
  assert.deepEqual([rig.shown(), rig.telling()], [false, false]);
});
