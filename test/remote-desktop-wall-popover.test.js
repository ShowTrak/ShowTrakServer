const test = require('node:test');
const assert = require('node:assert/strict');

// When Multiview's popover opens, and above all when it goes again: off the tiles, and
// after ten seconds in which nobody touched the mouse or the keyboard. With a page of
// stand-ins (no jsdom, by decision): only what the popover asks of one.

class Node {
  constructor(tile = null) {
    this.tile = tile;
    this.style = { setProperty() {} };
    this.isConnected = true;
    this.on = new Map();
    this.classes = new Set();
    this.classList = {
      add: (name) => this.classes.add(name),
      remove: (name) => this.classes.delete(name),
      contains: (name) => this.classes.has(name),
    };
  }
  set className(names) {
    for (const name of names.split(' ')) this.classes.add(name);
  }
  closest() {
    return this.tile;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 100, bottom: 50 };
  }
  addEventListener(name, listener) {
    this.on.set(name, listener);
  }
  setAttribute() {}
  append() {}
  replaceChildren() {}
}

const IDLE_MS = 10_000;

function setUp(t) {
  const page = new Node();
  const grid = new Node();
  const empty = new Node();
  const tiles = [new Node(), new Node()];
  for (const tile of tiles) tile.tile = tile;
  let made = null;
  let under = empty;
  let now = 50_000;
  let x = 0;
  page.documentElement = new Node();
  page.body = new Node();
  page.createElement = () => {
    const element = new Node();
    made ??= element;
    return element;
  };
  page.elementFromPoint = () => under;
  const before = { document: global.document, window: global.window };
  global.document = page;
  global.window = Object.assign(new Node(), { innerWidth: 1000, innerHeight: 800 });
  t.after(() => Object.assign(global, before));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);

  const { CreateWallPopover } = require('../dist-test/UI/js/app/remote-desktop-wall-popover.js');
  const popover = CreateWallPopover(grid, 'screen-tile', () => ({
    Warnings: [],
    Rows: [],
    Meters: [],
    Tags: [],
  }));
  const wait = (ms) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  return {
    popover,
    tiles,
    empty,
    page,
    grid,
    wait,
    isUp: () => !made.classes.has('d-none'),
    lay: (node) => (under = node),
    move: (node) => {
      under = node;
      x += 1;
      page.on.get('pointermove')({ target: node, pointerType: 'mouse', screenX: x, screenY: 0 });
    },
    press: (key) => page.on.get('keydown')({ key }),
    focus: (node) => grid.on.get('focusin')({ target: node }),
  };
}

test('it goes when the mouse is off the tiles, also where the grid itself is empty', (t) => {
  const { tiles, empty, move, wait, isUp } = setUp(t);
  move(tiles[0]);
  wait(200);
  assert.equal(isUp(), false, 'not for a mouse that only passes');
  wait(100);
  assert.equal(isUp(), true);
  move(empty);
  wait(200);
  assert.equal(isUp(), false);
});

test('crossing the gap between two tiles does not make it blink', (t) => {
  const { tiles, empty, move, wait, isUp } = setUp(t);
  move(tiles[0]);
  wait(300);
  move(empty);
  wait(60);
  move(tiles[1]);
  assert.equal(isUp(), true);
  wait(1000);
  assert.equal(isUp(), true);
});

test('ten seconds without the mouse or a key take it away, until the mouse moves', (t) => {
  const { popover, tiles, move, press, wait, isUp } = setUp(t);
  move(tiles[0]);
  wait(6000);
  move(tiles[0]);
  wait(6000);
  press('Shift');
  wait(IDLE_MS - 1);
  popover.Refresh();
  assert.equal(isUp(), true, 'each of them starts the ten seconds again');
  wait(1);
  assert.equal(isUp(), false);
  popover.Refresh();
  wait(1000);
  assert.equal(isUp(), false, 'news of the client does not bring it back');
  move(tiles[0]);
  wait(300);
  assert.equal(isUp(), true);
});

test('it goes when its tile is no longer under the mouse', (t) => {
  const { popover, tiles, lay, move, wait, isUp } = setUp(t);
  move(tiles[0]);
  wait(300);
  lay(tiles[1]);
  popover.Refresh();
  assert.equal(isUp(), false);
});

test('the keyboard opens it with Tab only, not by a tile getting the focus back', (t) => {
  const { tiles, press, focus, wait, isUp } = setUp(t);
  press('Escape');
  focus(tiles[0]);
  wait(300);
  assert.equal(isUp(), false);
  press('Tab');
  focus(tiles[1]);
  wait(300);
  assert.equal(isUp(), true);
});
