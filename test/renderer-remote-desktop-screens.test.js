const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/UI/js/app/lib/remote-desktop-screens.ts: the slider with the client's
// screens. The page is a stand-in that knows only what the slider asks of it.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const {
  CreateScreenPicker,
  DescribeScreen,
  NextChoice,
  ScreenPopoverLines,
} = require('../dist-test/UI/js/app/lib/remote-desktop-screens.js');
const { ScreenOptions } = require('../dist-test/UI/js/app/lib/remote-desktop-model.js');

const Display = (ScreenNumber, Extra = {}) => ({
  ScreenNumber,
  Width: 1920,
  Height: 1080,
  ScaleFactor: 1,
  Label: '',
  Primary: false,
  ...Extra,
});

class Part extends EventTarget {
  constructor() {
    super();
    const Classes = new Set();
    Object.assign(this, { Classes, dataset: {}, children: [], attributes: {}, vars: {} });
    this.style = { setProperty: (Name, Value) => (this.vars[Name] = Value) };
    this.offsetWidth = 100;
    this.classList = {
      add: (Name) => Classes.add(Name),
      toggle: (Name, On) => (On ? Classes.add(Name) : Classes.delete(Name)),
      remove: (Name) => Classes.delete(Name),
    };
  }
  setAttribute(Name, Value) {
    this.attributes[Name] = Value;
  }
  getBoundingClientRect() {
    return this.box ?? { left: 0, top: 0, width: 400, bottom: 30 };
  }
  append(...Parts) {
    this.children.push(...Parts);
    for (const Each of Parts) Each.parentElement = this;
  }
  replaceChildren(...Parts) {
    this.children = Parts;
  }
  remove() {
    this.parentElement.children = this.parentElement.children.filter((Each) => Each !== this);
  }
  contains(Other) {
    return Other === this;
  }
  matches() {
    return true;
  }
  focus() {
    globalThis.document.activeElement = this;
  }
}

function Rig(t) {
  const Saved = globalThis.document;
  globalThis.document = { createElement: () => new Part(), activeElement: null };
  const Stop = new AbortController();
  const [Root, Track, Popover] = [new Part(), new Part(), new Part()];
  Root.append(Track, Popover);
  const Picked = [];
  const Picker = CreateScreenPicker(
    Track,
    Popover,
    (Number, ByKeyboard) => Picked.push([Number, ByKeyboard]),
    Stop.signal
  );
  t.after(() => {
    Stop.abort();
    globalThis.document = Saved;
  });
  const send = (Type, On, Extra = {}) => {
    const Made = Object.assign(new Event(Type, { cancelable: true }), Extra);
    Object.defineProperty(Made, 'target', { value: On });
    Track.dispatchEvent(Made);
    return Made;
  };
  const lines = () =>
    Popover.Classes.has('d-none') ? null : Popover.children.map((Each) => Each.textContent);
  return { Picker, Picked, Track, Popover, send, lines };
}

test('a screen is told by its name, its size and whether it is the primary one', () => {
  const [One, Two] = ScreenOptions([
    Display(1, { Label: 'DELL U2720Q', Primary: true }),
    Display(2, { Width: 0 }),
  ]);
  assert.deepEqual(ScreenPopoverLines(One), ['DELL U2720Q', '1920x1080 \u00b7 Primary']);
  assert.equal(DescribeScreen(One), 'Screen 1, DELL U2720Q, 1920x1080, Primary');
  assert.deepEqual(ScreenPopoverLines(Two), ['Screen 2', '']);
  assert.equal(DescribeScreen(Two), 'Screen 2');
});

test('the arrow keys go round, as with any choice of one', () => {
  assert.equal(NextChoice('ArrowRight', 2, 3), 0);
  assert.equal(NextChoice('ArrowLeft', 0, 3), 2);
  assert.equal(NextChoice('ArrowDown', 0, 3), 1);
  assert.equal(NextChoice('Home', 2, 3), 0);
  assert.equal(NextChoice('End', 0, 3), 2);
  assert.equal(NextChoice('Enter', 0, 3), null);
  assert.equal(NextChoice('ArrowRight', -1, 0), null);
});

test('numbers only, one of them chosen, and none at all for a single screen', (t) => {
  const { Picker, Track } = Rig(t);
  Picker.Draw(ScreenOptions([Display(1), Display(2), Display(3)]), 2, false);
  assert.deepEqual(
    Track.children.map((Each) => [
      Each.textContent,
      Each.attributes.role,
      Each.attributes['aria-checked'],
      Each.tabIndex,
    ]),
    [
      ['1', 'radio', 'false', -1],
      ['2', 'radio', 'true', 0],
      ['3', 'radio', 'false', -1],
    ]
  );
  assert.equal(Track.vars['--rd-at'], '1', 'the slider is under it');
  assert.equal(Track.Classes.has('d-none'), false);
  Picker.Draw(ScreenOptions([Display(1)]), 1, false);
  assert.equal(Track.Classes.has('d-none'), true);
});

test('drawn again, a number that has the keyboard is still the same button', (t) => {
  const { Picker, Track } = Rig(t);
  const Two = [Display(1), Display(2)];
  Picker.Draw(ScreenOptions(Two), 1, false);
  const Before = [...Track.children];
  Picker.Draw(ScreenOptions(Two), 2, true);
  assert.deepEqual(Track.children, Before);
  assert.equal(Before[0].disabled, true);
  Picker.Draw(ScreenOptions([...Two, Display(3)]), 2, false);
  assert.equal(Track.children.length, 3);
  assert.notEqual(Track.children[0], Before[0]);
});

test('a click and an arrow key choose, the chosen one is left alone', (t) => {
  const { Picker, Picked, Track, send } = Rig(t);
  Picker.Draw(ScreenOptions([Display(1), Display(2)]), 1, false);
  const [One, Two] = Track.children;
  send('click', One);
  send('click', Two);
  const Key = send('keydown', One, { key: 'ArrowRight' });
  assert.equal(Key.defaultPrevented, true);
  assert.equal(globalThis.document.activeElement, Two);
  assert.equal(send('keydown', One, { key: 'a' }).defaultPrevented, false);
  assert.deepEqual(Picked, [
    [2, false],
    [2, true],
  ]);
});

test('the popover comes for the number under the pointer, inside the viewer', (t) => {
  const { Picker, Track, Popover, send, lines } = Rig(t);
  Picker.Draw(ScreenOptions([Display(1), Display(2, { Label: 'Projector' })]), 1, false);
  assert.equal(lines(), null);
  Track.children[1].box = { left: 380, top: 0, width: 20, bottom: 30 };
  send('pointerover', Track.children[1]);
  assert.deepEqual(lines(), ['Projector', '1920x1080']);
  assert.equal(Popover.style.left, '294px', 'not past the far edge');
  send('pointerleave', Track);
  assert.equal(lines(), null);
  send('focusin', Track.children[0]);
  assert.deepEqual(lines(), ['Screen 1', '1920x1080']);
  send('focusout', Track.children[0]);
  assert.equal(lines(), null);
});
