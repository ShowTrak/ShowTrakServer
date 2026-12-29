const test = require('node:test');
const assert = require('node:assert/strict');

// The monitoring switches in the client window follow the mode (monitoring-lock.ts):
// in Show mode nothing changes them, and a popover says why.
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).

const MODAL = 'SHOWTRAK_CLIENT_INFO';
const POPOVER = 'MONITORING_LOCK_POPOVER';

/** Just enough of an element: attributes, classes, listeners and a place on screen. */
function element(tagName, { type = '', value = '', title = null, disabled = false } = {}) {
  const Attributes = new Map(title === null ? [] : [['title', title]]);
  const Classes = new Set();
  const Listeners = [];
  const El = {
    tagName,
    type,
    value,
    disabled,
    readOnly: false,
    isConnected: true,
    style: {},
    offsetWidth: 200,
    offsetHeight: 20,
    Listeners,
    setAttribute: (Name, Value) => Attributes.set(Name, String(Value)),
    getAttribute: (Name) => Attributes.get(Name) ?? null,
    hasAttribute: (Name) => Attributes.has(Name),
    removeAttribute: (Name) => Attributes.delete(Name),
    classList: {
      add: (Name) => Classes.add(Name),
      remove: (Name) => Classes.delete(Name),
      contains: (Name) => Classes.has(Name),
      toggle: (Name, On) => (On ? Classes.add(Name) : Classes.delete(Name)),
    },
    addEventListener: (Name, Handler, Options) => Listeners.push({ Name, Handler, Options }),
    getBoundingClientRect: () => ({
      left: 300,
      top: 100,
      bottom: 130,
      width: 100,
      height: 30,
    }),
    // The controls on this page are all monitoring controls inside the modal.
    closest: () => El,
    focus: () => {
      Page.document.activeElement = El;
      Page.fire('focusin', El);
    },
  };
  return El;
}

const Page = { Controls: [], AtPoint: null, Popovers: [], observe: null };
Page.Modal = element('DIV');
Page.Modal.querySelectorAll = () => Page.Controls;
Page.Modal.classList.add('show');
Page.document = element('#document');
Page.document.documentElement = element('HTML');
Page.document.body = { appendChild: (El) => Page.Popovers.push(El) };
Page.document.activeElement = Page.document.body;
Page.document.getElementById = (ID) => (ID === MODAL ? Page.Modal : null);
Page.document.elementFromPoint = () => Page.AtPoint;
Page.document.createElement = (Name) => {
  const El = element(Name.toUpperCase());
  El.firstElementChild = element('DIV');
  return El;
};
Page.window = element('window');
Page.window.innerWidth = 1000;

/** Send an event down through the page; it ends where a handler stops it. */
Page.fire = (Name, Target, Details = {}) => {
  const Event = {
    target: Target,
    pointerType: 'mouse',
    prevented: false,
    stopped: false,
    preventDefault: () => (Event.prevented = true),
    stopImmediatePropagation: () => (Event.stopped = true),
    ...Details,
  };
  for (const Stage of [Page.window, Page.document, Page.document.documentElement, Page.Modal]) {
    for (const Listener of Stage.Listeners) {
      if (Listener.Name === Name && !Event.stopped) Listener.Handler(Event);
    }
  }
  return Event;
};
/** A report redraws the cards: these controls are on the page now, `At` under the popover. */
Page.redraw = (Controls, At = null) => {
  for (const Old of Page.Controls) Old.isConnected = Controls.includes(Old);
  Page.Controls = Controls;
  Page.AtPoint = At;
  Page.observe();
};
const popoverOpen = () => Page.Popovers[0].classList.contains('show');
const elsewhere = { closest: () => null };

global.document = Page.document;
global.window = Page.window;
global.$ = () => ({});
global.MutationObserver = class {
  constructor(Callback) {
    Page.observe = Callback;
  }
  observe() {}
};

const State = require('../dist-test/UI/js/app/state');
const {
  ApplyMonitoringLock,
  InitMonitoringLock,
  ShowReason,
} = require('../dist-test/UI/js/app/monitoring-lock.js');
InitMonitoringLock();

function mode(Mode) {
  State.setAppMode(Mode);
  ApplyMonitoringLock();
}

/** A page in Show mode with one of each control, and nothing pointed at or focused. */
function page() {
  mode('EDIT');
  Page.document.activeElement = Page.document.body;
  const Controls = {
    Switch: element('BUTTON', { type: 'submit', title: 'Stop monitoring' }),
    Tick: element('INPUT', { type: 'checkbox', value: 'on' }),
    Level: element('INPUT', { type: 'number', value: '90' }),
    Choice: element('SELECT', { type: 'select-one', value: 'is' }),
  };
  Page.redraw(Object.values(Controls));
  mode('SHOW');
  return Controls;
}

test('monitoring controls are locked in Show mode and come back as they were in Edit mode', () => {
  const { Switch, Tick, Level, Choice } = page();
  for (const Item of [Switch, Tick, Level, Choice]) {
    // Not `disabled`: it has to take the focus and the click to explain itself.
    assert.equal(Item.disabled, false);
    assert.equal(Item.getAttribute('aria-disabled'), 'true');
    assert.equal(Item.getAttribute('aria-describedby'), POPOVER);
    assert.equal(Item.getAttribute('title'), '', 'no tooltip on top of the popover');
  }
  assert.deepEqual([Tick.readOnly, Level.readOnly], [false, true]);

  mode('EDIT');
  assert.equal(Switch.getAttribute('title'), 'Stop monitoring');
  assert.equal(Level.getAttribute('title'), null);
  assert.equal(Level.readOnly, false);
  for (const Item of [Switch, Tick, Level, Choice]) {
    assert.equal(Item.hasAttribute('aria-disabled'), false);
    assert.equal(Item.hasAttribute('data-mode-locked'), false);
  }
});

test('a control disabled for a reason of its own keeps its look and its tooltip', () => {
  page();
  const Fixed = element('BUTTON', { title: 'ShowTrak Poll is always monitored', disabled: true });
  Page.redraw([Fixed]);
  assert.equal(Fixed.hasAttribute('data-mode-locked'), false);
  assert.equal(Fixed.getAttribute('title'), 'ShowTrak Poll is always monitored');
  Page.fire('pointerover', Fixed);
  assert.equal(popoverOpen(), false);
  mode('EDIT');
  assert.equal(Fixed.disabled, true);
});

test('a card drawn in Show mode is locked as it lands', () => {
  page();
  const Fresh = element('BUTTON', { title: 'Monitor this display' });
  Page.redraw([Fresh]);
  assert.equal(Fresh.getAttribute('aria-disabled'), 'true');
});

test('no press reaches a locked control or the handlers of its tab', () => {
  const Controls = page();
  for (const Item of Object.values(Controls)) {
    const Click = Page.fire('click', Item);
    assert.deepEqual([Click.prevented, Click.stopped], [true, true]);
    // A press would open a select's list; a finger's is its touchend.
    assert.equal(Page.fire('mousedown', Item).prevented, true);
    assert.equal(Page.fire('touchend', Item).prevented, true);
  }
  // The guards run on the way down, ahead of the tabs' delegated handlers, and may
  // cancel a touch.
  for (const Name of ['click', 'mousedown', 'touchend', 'keydown', 'input', 'change']) {
    for (const { Options } of Page.Modal.Listeners.filter((Each) => Each.Name === Name)) {
      assert.equal(Options === true || Options.capture, true, Name);
      assert.notEqual(Options.passive, true, Name);
    }
  }

  mode('EDIT');
  for (const Item of Object.values(Controls)) {
    for (const Name of ['click', 'mousedown', 'touchend', 'input', 'change']) {
      const Event = Page.fire(Name, Item);
      assert.deepEqual([Event.prevented, Event.stopped], [false, false], Name);
    }
  }
});

test('the control is guarded even before the lock has been put on it', () => {
  page();
  const Fresh = element('BUTTON');
  assert.equal(Page.fire('click', Fresh).stopped, true);
});

test('keys do not open or change a locked select, but still move on, close and shortcut', () => {
  const { Choice, Level } = page();
  const prevented = (Item, key, Details) =>
    Page.fire('keydown', Item, { key, ctrlKey: false, metaKey: false, ...Details }).prevented;
  for (const Key of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', ' ', 'Enter', 'F4', 'n']) {
    assert.equal(prevented(Choice, Key), true, Key);
  }
  assert.equal(prevented(Choice, 'ArrowDown', { altKey: true }), true);
  assert.equal(prevented(Choice, 'ArrowDown', { metaKey: true }), true);
  for (const Key of ['Tab', 'Escape']) assert.equal(prevented(Choice, Key), false, Key);
  assert.equal(prevented(Choice, 's', { ctrlKey: true }), false);
  // A read-only field refuses its keys itself, and its text can still be copied.
  assert.equal(prevented(Level, 'ArrowUp'), false);
  mode('EDIT');
  assert.equal(prevented(Choice, 'ArrowDown'), false);
});

test('a change begun in Edit mode is not saved in Show mode, and is taken back', () => {
  const { Level, Choice } = page();
  mode('EDIT');
  Level.focus();
  Level.value = '80';
  assert.equal(Page.fire('change', Level).stopped, false);
  Level.value = '8';
  mode('SHOW');
  assert.equal(Page.fire('change', Level).stopped, true);
  assert.equal(Level.value, '80', 'the last value that was saved');

  // A list left open while the mode changed.
  Choice.focus();
  Choice.value = 'changes';
  assert.equal(Page.fire('input', Choice).stopped, true);
  assert.equal(Choice.value, 'is');
});

test('pointing at a locked control opens the popover, and leaving it closes it', () => {
  const { Switch, Tick } = page();
  assert.equal(popoverOpen(), false);
  Page.fire('pointerover', Switch);
  assert.equal(popoverOpen(), true);
  assert.match(Page.Popovers[0].innerHTML, /Edit mode is required to change this\./);
  Page.fire('pointerover', Tick);
  assert.equal(popoverOpen(), true);
  assert.equal(Page.Popovers.length, 1, 'one popover for all of them');
  Page.fire('pointerover', elsewhere);
  assert.equal(popoverOpen(), false);
  // The mouse was already there when the mode changed.
  Page.fire('pointermove', Switch);
  assert.equal(popoverOpen(), true);
  Page.fire('pointerleave', Page.document.documentElement);
  assert.equal(popoverOpen(), false);

  mode('EDIT');
  Page.fire('pointerover', Switch);
  assert.equal(popoverOpen(), false);
});

test('a tap opens the popover, and a tap elsewhere closes it', () => {
  const { Switch } = page();
  const Touch = { pointerType: 'touch' };
  Page.fire('pointerover', Switch, Touch);
  Page.fire('pointerdown', Switch, Touch);
  assert.equal(popoverOpen(), false, 'it may still be a scroll');
  Page.fire('pointerup', Switch, Touch);
  assert.equal(popoverOpen(), true);
  Page.fire('pointerdown', elsewhere, Touch);
  assert.equal(popoverOpen(), false);
});

test('keyboard focus opens the popover, and it goes when the focus does', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Tick } = page();
  Tick.focus();
  assert.equal(popoverOpen(), true);
  Page.fire('pointerover', elsewhere);
  assert.equal(popoverOpen(), true, 'the mouse has no say in it');
  Page.document.activeElement = Page.document.body;
  Page.fire('focusout', Tick);
  t.mock.timers.tick(1);
  assert.equal(popoverOpen(), false);
});

test('an open popover moves on to the redrawn control, and closes when there is none', () => {
  const { Switch } = page();
  Page.fire('pointerover', Switch);
  const Redrawn = element('BUTTON');
  Page.redraw([Redrawn], Redrawn);
  assert.equal(popoverOpen(), true);
  Page.redraw([Redrawn], Redrawn);
  assert.equal(popoverOpen(), true, 'a redraw beside it changes nothing');
  Page.redraw([], elsewhere);
  assert.equal(popoverOpen(), false);
});

test('a redrawn control that had the focus gets it back', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Tick } = page();
  Tick.focus();
  // The browser lets go of the focus as the element leaves the page.
  Page.document.activeElement = Page.document.body;
  Page.fire('focusout', Tick);
  const Redrawn = element('INPUT', { type: 'checkbox' });
  Page.redraw([Redrawn], Redrawn);
  t.mock.timers.tick(1);
  assert.equal(Page.document.activeElement, Redrawn);
  assert.equal(popoverOpen(), true);
});

test('Edit mode, closing the window and scrolling the control away close the popover', () => {
  const { Switch } = page();
  Page.fire('pointerover', Switch);
  mode('EDIT');
  assert.equal(popoverOpen(), false);

  mode('SHOW');
  Page.fire('pointerover', Switch);
  Page.AtPoint = Switch;
  Page.fire('scroll', Page.document);
  assert.equal(popoverOpen(), true, 'still in sight');
  Page.AtPoint = elsewhere;
  Page.fire('scroll', Page.document);
  assert.equal(popoverOpen(), false);

  Page.fire('pointerover', Switch);
  Page.fire('hide.bs.modal', Page.Modal);
  Page.Modal.classList.remove('show');
  assert.equal(popoverOpen(), false);
  Page.fire('pointerover', Switch);
  assert.equal(popoverOpen(), false, 'not while the window is on its way out');
  Page.Modal.classList.add('show');
});

test('a button blocked for a reason of its own says that reason, in either mode', () => {
  const { Switch } = page();
  const Reason = 'The administrator helper is not installed & "running"';
  const Blocked = element('BUTTON');
  Blocked.setAttribute('data-blocked-reason', Reason);
  Page.redraw([Switch]);
  const Said = () => Page.Popovers[0].innerHTML;
  for (const Mode of ['EDIT', 'SHOW']) {
    mode(Mode);
    Page.fire('pointerover', Blocked);
    assert.equal(popoverOpen(), true, Mode);
    assert.match(Said(), /not installed &amp; &quot;running&quot;/);
    assert.equal(Page.fire('click', Blocked).stopped, true);
    Page.fire('pointerover', elsewhere);
    assert.equal(popoverOpen(), false);
  }
  // The others go on saying what is true of them.
  Page.fire('pointerover', Switch);
  assert.match(Said(), /Edit mode is required/);
  // Leaving Show mode is no reason to close one that is about something else.
  Page.fire('pointerover', Blocked);
  mode('EDIT');
  assert.equal(popoverOpen(), true);
  // It can be pressed after all: nothing left to say.
  const Free = element('BUTTON');
  Free.closest = () => null;
  Blocked.isConnected = false;
  Page.redraw([], Free);
  assert.equal(popoverOpen(), false);
});

// --- A button that was pressed and did not work --------------------------------------------

const REASON = 'QLab did not stop.';
/** One on the page, under the point the popover hangs on. */
function failed(Key = 'QLab') {
  const Button = element('BUTTON');
  Button.setAttribute('data-failed-reason', REASON);
  Button.setAttribute('data-key', Key);
  Page.redraw([], Button);
  return Button;
}
/** A finger's tap: it ends in a click, as a browser sends it. */
function tap(Target) {
  Page.fire('pointerdown', Target, { pointerType: 'touch' });
  Page.fire('pointerup', Target, { pointerType: 'touch' });
  return Page.fire('click', Target);
}

test('a failed button says why when pointed at, and can be pressed, in either mode', () => {
  page();
  for (const Mode of ['EDIT', 'SHOW']) {
    mode(Mode);
    const Button = failed();
    Page.fire('pointerover', Button);
    assert.equal(popoverOpen(), true, Mode);
    assert.match(Page.Popovers[0].innerHTML, /QLab did not stop\./);
    assert.equal(Page.fire('mousedown', Button).prevented, false);
    assert.equal(Page.fire('click', Button).stopped, false);
    Page.fire('pointerover', elsewhere);
    assert.equal(popoverOpen(), false);
  }
});

test('the first tap on a failed button tells why, the second presses it', () => {
  page();
  const Button = failed();
  assert.equal(tap(Button).stopped, true);
  assert.equal(popoverOpen(), true);
  assert.equal(tap(Button).stopped, false);
  tap(elsewhere);
  assert.equal(popoverOpen(), false);
  assert.equal(tap(Button).stopped, true);
  tap(elsewhere);
});

test('it opens by itself, stays while the mouse is elsewhere, and is told once that way', () => {
  page();
  const Button = failed();
  assert.equal(ShowReason(Button), true);
  Page.fire('pointermove', elsewhere);
  assert.equal(popoverOpen(), true);
  // The list was redrawn, and its card is somewhere else.
  const Redrawn = element('BUTTON');
  Redrawn.setAttribute('data-failed-reason', REASON);
  Redrawn.setAttribute('data-key', 'QLab');
  Button.isConnected = false;
  Page.redraw([Redrawn], elsewhere);
  assert.equal(popoverOpen(), true);
  // Pointed at and left again: read.
  Page.fire('pointermove', Redrawn);
  Page.fire('pointermove', elsewhere);
  assert.equal(popoverOpen(), false);
});

test('it does not open by itself out of sight, or over something else that is open', () => {
  const { Switch } = page();
  const Button = failed();
  Page.AtPoint = elsewhere;
  assert.equal(ShowReason(Button), false);
  assert.equal(popoverOpen(), false);

  Page.AtPoint = Switch;
  Page.fire('pointerover', Switch);
  assert.equal(ShowReason(Button), false);
  assert.match(Page.Popovers[0].innerHTML, /Edit mode/);
  Page.fire('pointerover', elsewhere);

  Page.AtPoint = Button;
  State.setConfirmDialogActive(true);
  assert.equal(ShowReason(Button), false);
  State.setConfirmDialogActive(false);
  assert.equal(ShowReason(Button), true);
  Page.fire('hide.bs.modal', Page.Modal);
});
