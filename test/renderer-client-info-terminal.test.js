const test = require('node:test');
const assert = require('node:assert/strict');

// The Terminal tab of the client info modal (client-info-terminal.ts): which
// moments give the open session the keyboard. xterm, the dialog and the server
// are stand-ins that answer only what the module asks of them (no jsdom, by
// decision; test/helpers/renderer-stubs.js).
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).

const { fakeElement } = require('./helpers/renderer-stubs');

const handlers = new Map();
// Fluent like jQuery, and remembers what is listened for. Nothing is ever found.
const jquery = (selector) => {
  const self = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'length') return 0;
        if (prop === 'on') return (event, run) => handlers.set(`${selector} ${event}`, run) && self;
        if (prop === 'attr') return (_name, value) => (value === undefined ? '' : self);
        if (['val', 'text', 'html'].includes(prop))
          return (value) => (value === undefined ? '' : self);
        return () => self;
      },
    }
  );
  return self;
};
global.$ = jquery;

let focused = 0;
global.Terminal = class {
  cols = 80;
  rows = 24;
  loadAddon() {}
  open() {}
  onData() {}
  onResize() {}
  onBell() {}
  attachCustomKeyEventHandler() {}
  reset() {}
  write() {}
  dispose() {}
  focus() {
    focused += 1;
  }
};
global.FitAddon = {
  FitAddon: class {
    fit() {}
  },
};
global.ResizeObserver = class {
  observe() {}
  disconnect() {}
};
global.requestAnimationFrame = (run) => run();
// The dialog itself remembers what is listened for on it.
const onDialog = {};
const dialog = Object.assign(fakeElement(), {
  addEventListener: (event, run) => (onDialog[event] = run),
});
global.document = {
  getElementById: (id) => (id === 'SHOWTRAK_CLIENT_INFO' ? dialog : fakeElement()),
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => fakeElement(),
  addEventListener() {},
  // A script or stylesheet is loaded as soon as it is on the page.
  head: { appendChild: (element) => element.onload && element.onload() },
};

let sendExit;
let sessions = 0;
global.window = {
  API: {
    OpenTerminal: async (UUID) => {
      sessions += 1;
      return [null, { SessionID: `s${sessions}`, UUID, Shell: { ID: 'bash', Label: 'bash' } }];
    },
    CloseTerminal: async () => {},
    ResizeTerminal: async () => {},
    AckTerminal: async () => {},
    OnTerminalOutput() {},
    OnTerminalExit(callback) {
      sendExit = callback;
    },
  },
};

const Nav = require('../dist-test/UI/js/app/client-info-nav.js');
const Tab = require('../dist-test/UI/js/app/client-info-terminal.js');

const client = {
  UUID: 'foyer',
  Online: true,
  Terminal: { Available: true, Reason: null, Shells: [{ ID: 'bash', Label: 'bash' }] },
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
const fire = (event) => handlers.get(`#SHOWTRAK_CLIENT_INFO ${event}.bs.modal.terminal`)();

Tab.InitClientInfoTerminal();

test.afterEach(() => {
  fire('hidden');
  Nav.ResetClientInfoTab();
});

/** What the Live Terminal menu item does: the dialog opens straight onto the tab. */
async function openFromMenu() {
  Tab.RenderClientInfoTerminal(client);
  Nav.SelectClientInfoTab('terminal');
  await settle();
}

test('a session that starts before the dialog has faded in gets the keyboard back', async () => {
  await openFromMenu();
  assert.equal(sessions, 1);
  focused = 0;

  // The dialog has just taken the focus for itself.
  fire('shown');
  assert.equal(focused, 1);
});

test('the dialog keeps the keyboard when it opens on another tab', async () => {
  Tab.RenderClientInfoTerminal(client);
  await settle();
  focused = 0;
  fire('shown');
  assert.equal(focused, 0);
});

test('a session that has ended does not take the keyboard', async () => {
  await openFromMenu();
  sendExit({ SessionID: `s${sessions}`, ExitCode: 0, Signal: null, Reason: null });
  focused = 0;
  fire('shown');
  assert.equal(focused, 0);
});

/** Fires an event on the dialog; answers whether it was kept from closing the dialog. */
function stopped(event, details) {
  let kept = false;
  onDialog[event]({
    ...details,
    preventDefault() {},
    stopImmediatePropagation: () => (kept = true),
  });
  return kept;
}

test('a click beside the dialog or Escape does not close it while a session is connected', async () => {
  // Nothing is connected yet: both close the dialog as ever.
  assert.equal(stopped('click', { target: dialog }), false);
  assert.equal(stopped('keydown', { key: 'Escape' }), false);

  await openFromMenu();
  assert.equal(stopped('click', { target: dialog }), true);
  assert.equal(stopped('keydown', { key: 'Escape' }), true);
  // A click inside the dialog and any other key are none of its business.
  assert.equal(stopped('click', { target: {} }), false);
  assert.equal(stopped('keydown', { key: 'a' }), false);

  sendExit({ SessionID: `s${sessions}`, ExitCode: 0, Signal: null, Reason: null });
  assert.equal(stopped('click', { target: dialog }), false);
});
