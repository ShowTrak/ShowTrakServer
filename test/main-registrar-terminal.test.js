const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

// src/main/registrars/terminal.ts: the Live Terminal's IPC surface. Two things
// matter here. It is only reachable from a ShowTrak Server window (the Web UI
// and ShowTrak Remote arrive through the shared bridge with no sender), and a
// session belongs to the window that opened it: nobody else can type into it,
// and it ends when that window goes.

const UUID = '8b1f4d6e-2c3a-4f5b-9d7e-1a2b3c4d5e6f';
const SESSION = 't0123456789abcdef0123456789abcdef';

function load() {
  const handlers = {};
  const calls = [];
  const opened = [];
  const Terminal = {
    Open: async (Target, Options, Owner, Sink) => {
      calls.push(['Open', Target, Options, Owner]);
      opened.push(Sink);
      return [null, { SessionID: SESSION, UUID: Target, Shell: { ID: 'zsh', Label: 'zsh' } }];
    },
    Input: (...args) => calls.push(['Input', ...args]),
    Resize: (...args) => calls.push(['Resize', ...args]),
    Ack: (...args) => calls.push(['Ack', ...args]),
    Close: (...args) => calls.push(['Close', ...args]),
    CloseOwnedBy: (...args) => calls.push(['CloseOwnedBy', ...args]),
  };
  const { register } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'main', 'registrars', 'terminal.js'),
    {
      '../rpc': { RPC: { handle: (channel, fn) => (handlers[channel] = fn) } },
      '../../Modules/TerminalManager': { Manager: Terminal },
    },
    { alsoEvict: [path.join(__dirname, '..', 'dist', 'main', 'ipc', 'desktop-streams.js')] }
  );
  register();
  return { handlers, calls, opened };
}

/** A window's webContents, as an IPC event carries it. */
function makeWindow(id = 7) {
  const Sender = new EventEmitter();
  Sender.id = id;
  Sender.destroyed = false;
  Sender.sentMessages = [];
  Sender.isDestroyed = () => Sender.destroyed;
  Sender.send = (Channel, ...Args) => Sender.sentMessages.push([Channel, ...Args]);
  return { sender: Sender };
}

test('the five channels are registered', () => {
  const { handlers } = load();
  assert.deepEqual(Object.keys(handlers).sort(), [
    'Terminal:Ack',
    'Terminal:Close',
    'Terminal:Open',
    'Terminal:Resize',
    'Terminal:Write',
  ]);
});

test('a request with no window behind it opens nothing', async () => {
  const { handlers, calls } = load();
  // The Web UI and ShowTrak Remote bridge passes a null event.
  for (const Event of [null, undefined, {}, { sender: {} }]) {
    assert.deepEqual(await handlers['Terminal:Open'](Event, UUID, { Cols: 80, Rows: 24 }), [
      'Live Terminal is only available in the ShowTrak Server window.',
      null,
    ]);
    assert.equal(await handlers['Terminal:Write'](Event, SESSION, 'rm -rf /\r'), null);
    assert.equal(await handlers['Terminal:Resize'](Event, SESSION, 80, 24), null);
    assert.equal(await handlers['Terminal:Ack'](Event, SESSION, 100), null);
    assert.equal(await handlers['Terminal:Close'](Event, SESSION), null);
  }
  assert.deepEqual(calls, []);
});

test('a window opens a session in its own name, and the session streams back to it', async () => {
  const { handlers, calls, opened } = load();
  const Window = makeWindow(7);
  const Result = await handlers['Terminal:Open'](Window, UUID, {
    Shell: 'zsh',
    Cols: '132',
    Rows: 43,
    Extra: true,
  });
  assert.deepEqual(Result, [
    null,
    { SessionID: SESSION, UUID, Shell: { ID: 'zsh', Label: 'zsh' } },
  ]);
  assert.deepEqual(calls, [['Open', UUID, { Shell: 'zsh', Cols: 132, Rows: 43 }, 'desktop:7']]);

  const [Sink] = opened;
  Sink.Output(SESSION, 'hello');
  Sink.Exit({ SessionID: SESSION, ExitCode: 0, Signal: null, Reason: null });
  assert.deepEqual(Window.sender.sentMessages, [
    ['Terminal:Output', { SessionID: SESSION, Data: 'hello' }],
    ['Terminal:Exit', { SessionID: SESSION, ExitCode: 0, Signal: null, Reason: null }],
  ]);
});

test('no shell named means the default one of the client', async () => {
  const { handlers, calls } = load();
  for (const Options of [
    { Cols: 80, Rows: 24 },
    { Shell: '', Cols: 80, Rows: 24 },
    { Shell: 7 },
    null,
  ]) {
    await handlers['Terminal:Open'](makeWindow(), UUID, Options);
    assert.equal(calls.at(-1)[2].Shell, null);
  }
});

test('a client has to be named properly', async () => {
  const { handlers, calls } = load();
  for (const Bad of ['', null, undefined, {}, ['a', 'b'], 'x'.repeat(200)]) {
    const [Err, Session] = await handlers['Terminal:Open'](makeWindow(), Bad, {
      Cols: 80,
      Rows: 24,
    });
    assert.equal(typeof Err, 'string');
    assert.ok(Err.length > 0);
    assert.equal(Session, null);
  }
  assert.deepEqual(calls, []);
});

test('typing, resizing, acknowledging and closing carry the window they came from', async () => {
  const { handlers, calls } = load();
  const Window = makeWindow(3);
  await handlers['Terminal:Write'](Window, SESSION, 'ls\r');
  await handlers['Terminal:Resize'](Window, SESSION, 100, 30);
  await handlers['Terminal:Ack'](Window, SESSION, 16384);
  await handlers['Terminal:Close'](Window, SESSION);
  // The manager matches the owner against the session's: another window's
  // requests arrive with another key and are ignored there.
  assert.deepEqual(calls, [
    ['Input', SESSION, 'ls\r', 'desktop:3'],
    ['Resize', SESSION, 100, 30, 'desktop:3'],
    ['Ack', SESSION, 16384, 'desktop:3'],
    ['Close', SESSION, 'desktop:3'],
  ]);
});

test('output for a window that has gone is refused, so the session can be ended', async () => {
  const { handlers, opened } = load();
  const Window = makeWindow();
  await handlers['Terminal:Open'](Window, UUID, { Cols: 80, Rows: 24 });
  Window.sender.destroyed = true;
  assert.throws(() => opened[0].Output(SESSION, 'x'), /destroyed/);
  // Telling a destroyed window the session ended is quietly skipped.
  opened[0].Exit({ SessionID: SESSION, ExitCode: null, Signal: null, Reason: 'window-closed' });
  assert.deepEqual(Window.sender.sentMessages, []);
});

test('a window that is destroyed, reloaded or crashed has its sessions closed', async () => {
  for (const Event of ['destroyed', 'did-navigate', 'render-process-gone']) {
    const { handlers, calls } = load();
    const Window = makeWindow(9);
    await handlers['Terminal:Open'](Window, UUID, { Cols: 80, Rows: 24 });
    // Opening again must not stack a second set of listeners.
    await handlers['Terminal:Open'](Window, UUID, { Cols: 80, Rows: 24 });
    calls.length = 0;
    Window.sender.emit(Event);
    assert.deepEqual(calls, [['CloseOwnedBy', 'desktop:9']], Event);
    assert.equal(Window.sender.listenerCount('destroyed'), 0);
    assert.equal(Window.sender.listenerCount('did-navigate'), 0);
    assert.equal(Window.sender.listenerCount('render-process-gone'), 0);
  }
});
