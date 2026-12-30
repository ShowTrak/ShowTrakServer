const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/UI/js/app/lib/remote-desktop-menu.ts: who has the keyboard once a menu under
// the toolbar has closed. In control of a client that decides where the next key goes. The
// page is a stand-in that knows only what the menu asks of it.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const { WireMenu } = require('../dist-test/UI/js/app/lib/remote-desktop-menu.js');

class Part extends EventTarget {
  constructor(Page, Classes = []) {
    super();
    const Has = new Set(Classes);
    Object.assign(this, { Page, isConnected: true, attributes: {}, style: {}, Items: [] });
    this.classList = {
      contains: (Name) => Has.has(Name),
      toggle: (Name, On) => (On ? Has.add(Name) : Has.delete(Name)),
    };
  }
  setAttribute(Name, Value) {
    this.attributes[Name] = Value;
  }
  getAttribute(Name) {
    return this.attributes[Name] ?? null;
  }
  querySelectorAll() {
    return this.Items;
  }
  contains(Other) {
    return Other === this || this.Items.includes(Other);
  }
  closest(Selector) {
    return Selector === '.remote-desktop' ? null : this;
  }
  focus() {
    this.Page.activeElement = this;
  }
}

function Rig(t) {
  const Saved = globalThis.document;
  const Page = Object.assign(new EventTarget(), { body: {} });
  Page.activeElement = Page.body;
  globalThis.document = Page;
  const [Stage, Button, Menu, Item] = [[], [], ['d-none'], []].map((C) => new Part(Page, C));
  Menu.Items = [Item];
  const Chosen = [];
  const Stop = new AbortController();
  WireMenu(Button, Menu, (Each) => Chosen.push(Each), Stop.signal);
  t.after(() => {
    Stop.abort();
    globalThis.document = Saved;
  });
  const send = (To, Type, Extra) => {
    const Made = new Event(Type);
    // Some of these are read-only on an event.
    for (const [Name, value] of Object.entries(Extra ?? {})) {
      Object.defineProperty(Made, Name, { value });
    }
    To.dispatchEvent(Made);
  };
  return {
    Page,
    Stage,
    Button,
    Item,
    Chosen,
    isOpen: () => !Menu.classList.contains('d-none'),
    /** With the mouse: the button has the keyboard by the time of the click. */
    click() {
      send(Button, 'pointerdown');
      Button.focus();
      send(Button, 'click', { detail: 1 });
    },
    enter() {
      Button.focus();
      send(Button, 'click', { detail: 0 });
    },
    key: (key) => send(Menu, 'keydown', { key }),
    choose: () => send(Menu, 'click', { target: Item }),
  };
}

test('closed without a choice, the keyboard goes back to the picture', (t) => {
  for (const Close of [(R) => R.click(), (R) => R.key('Escape')]) {
    const R = Rig(t);
    R.Stage.focus();
    R.click();
    assert.equal(R.isOpen(), true);
    assert.equal(R.Page.activeElement, R.Item);
    Close(R);
    assert.equal(R.isOpen(), false);
    assert.equal(R.Page.activeElement, R.Stage);
    assert.equal(R.Chosen.length, 0);
  }
});

test('opened with the keyboard, or from nowhere, it stays on the button', (t) => {
  const R = Rig(t);
  R.Stage.focus();
  R.enter();
  R.key('Escape');
  assert.equal(R.Page.activeElement, R.Button);
  R.Page.activeElement = R.Page.body;
  R.click();
  R.click();
  assert.equal(R.isOpen(), false);
  assert.equal(R.Page.activeElement, R.Button);
  // Tab goes on from the button, however it was opened.
  R.Stage.focus();
  R.click();
  R.key('Tab');
  assert.equal(R.isOpen(), false);
  assert.equal(R.Page.activeElement, R.Button);
});

test('a choice is passed on once, and closes it', (t) => {
  const R = Rig(t);
  R.click();
  R.choose();
  assert.deepEqual(R.Chosen, [R.Item]);
  assert.equal(R.isOpen(), false);
});
