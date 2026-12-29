const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/UI/js/app/lib/remote-desktop-capture.ts: which of what happens to the
// mouse is the client's. The page is a stand-in: things that events are sent to.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const { CaptureInput } = require('../dist-test/UI/js/app/lib/remote-desktop-capture.js');
const { RemoteDesktopInput } = require('../dist-test/UI/js/app/lib/remote-desktop-input.js');

function Rig(t) {
  const Saved = { window: globalThis.window, document: globalThis.document };
  const Overlay = new EventTarget();
  Overlay.contains = (Target) => Target === Overlay;
  const Stage = Object.assign(new EventTarget(), {
    focus: () => undefined,
    setPointerCapture: () => undefined,
  });
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    activeElement: Stage,
    hasFocus: () => true,
  });
  const Sent = [];
  let Now = 0;
  const Clock = { Now: () => (Now += 100), After: () => () => undefined };
  const Stop = CaptureInput({
    Stage,
    Overlay,
    PictureBox: () => ({ X: 0, Y: 0, Width: 100, Height: 100 }),
    Input: new RemoteDesktopInput((Events) => Sent.push(...Events), 'linux', Clock),
    OnLetGo: () => undefined,
    OnKeyboard: () => undefined,
  });
  t.after(() => {
    Stop();
    Object.assign(globalThis, Saved);
  });
  const pointer = (Type, Extra = {}) => {
    const Made = Object.assign(new Event(Type, { cancelable: true }), {
      pointerId: 1,
      isPrimary: true,
      buttons: 0,
      clientX: 50,
      clientY: 50,
      getModifierState: () => false,
      ...Extra,
    });
    // An event that comes up from the overlay has that as its target.
    if (Extra.on) Object.defineProperty(Made, 'target', { value: Extra.on });
    Stage.dispatchEvent(Made);
    return Made;
  };
  const buttons = () => Sent.filter((Each) => Each.t === 'b').map((Each) => Each.d);
  return { Overlay, Sent, pointer, buttons };
}

test('a press on the picture is the client’s, and so is its end outside of it', (t) => {
  const { pointer, buttons, Sent } = Rig(t);
  assert.equal(pointer('pointerdown', { buttons: 1 }).defaultPrevented, true);
  pointer('pointermove', { buttons: 1, clientX: 300 });
  pointer('pointerup', { clientX: 300 });
  assert.deepEqual(buttons(), [true, false]);
  assert.equal(Sent.at(-1).x, 1);
});

test('a second finger neither presses nor pulls the pointer about', (t) => {
  const { pointer, Sent } = Rig(t);
  pointer('pointerdown', { buttons: 1, clientX: 10 });
  const Before = Sent.length;
  const Second = { pointerId: 2, isPrimary: false, clientX: 90 };
  pointer('pointerdown', { ...Second, buttons: 1 });
  pointer('pointermove', { ...Second, buttons: 1, clientX: 80 });
  pointer('pointerup', Second);
  assert.equal(Sent.length, Before);
  pointer('pointerup', { clientX: 10 });
  assert.equal(Sent.at(-1).d, false);
});

test('a click on the button over the picture stays here', (t) => {
  const { pointer, buttons, Overlay } = Rig(t);
  const Down = pointer('pointerdown', { buttons: 1, on: Overlay });
  assert.equal(Down.defaultPrevented, false, 'or the button would not get its click');
  pointer('pointermove', { buttons: 1, clientX: 60 });
  pointer('pointerup', { on: Overlay });
  assert.deepEqual(buttons(), []);
  pointer('pointerdown', { buttons: 1 });
  assert.deepEqual(buttons(), [true]);
});

test('a drag that began elsewhere, or before the window was lost, presses nothing', (t) => {
  const { pointer, buttons } = Rig(t);
  pointer('pointermove', { buttons: 1 });
  assert.deepEqual(buttons(), []);
  pointer('pointerdown', { buttons: 1 });
  window.dispatchEvent(new Event('blur'));
  assert.deepEqual(buttons(), [true, false]);
  pointer('pointermove', { buttons: 1, clientX: 70 });
  assert.deepEqual(buttons(), [true, false], 'not pressed again by coming back');
});

test('a move is sent when the mouse reports it, not at the next frame of the screen', (t) => {
  const { pointer, Sent } = Rig(t);
  pointer('pointerrawupdate', { clientX: 25 });
  assert.deepEqual(Sent, [{ t: 'm', x: 0.25, y: 0.5 }]);
  pointer('pointermove', { clientX: 25 });
  assert.equal(Sent.length, 1, 'said once');
});
