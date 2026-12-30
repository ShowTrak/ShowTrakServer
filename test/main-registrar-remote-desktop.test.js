const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

// src/main/registrars/remote-desktop.ts: Remote Desktop's IPC surface. Only a window
// of ShowTrak Server reaches it, what a window says is checked here, and a session
// or a wall belongs to the window that asked for it.

const dist = (...p) => path.join(__dirname, '..', 'dist', 'main', ...p);
const UUID = '8b1f4d6e-2c3a-4f5b-9d7e-1a2b3c4d5e6f';
const SESSION = 'r0123456789abcdef0123456789abcdef';

const WallPath = dist('remote-desktop-wall.js');
const PopoutPath = dist('remote-desktop-popout.js');
const forgetWindows = () => {
  delete require.cache[WallPath];
  delete require.cache[PopoutPath];
};

function load({ enabled = true } = {}) {
  forgetWindows();
  const handlers = {};
  const listeners = {};
  const calls = [];
  const windows = new Map();
  const wallOpened = [];
  const poppedOut = [];
  const popouts = new Map();
  const Record =
    (Name) =>
    (...Args) =>
      calls.push([Name, ...Args]);
  const Manager = Object.fromEntries(
    [
      'SetControl',
      'SetQuality',
      'SecureAttention',
      'Input',
      'Ack',
      'RequestKeyframe',
      'Close',
      'SetWall',
      'SetWallVisible',
      'CloseOwnedBy',
    ].map((Name) => [Name, Record(Name)])
  );
  Manager.IsEnabled = async () => enabled;
  Manager.Open = async (...Args) => {
    calls.push(['Open', ...Args]);
    return [null, { SessionID: SESSION }];
  };
  Manager.TakeOver = (...Args) => {
    calls.push(['TakeOver', ...Args]);
    return { SessionID: SESSION, InControl: true };
  };
  const { register } = loadWithMocks(
    dist('registrars', 'remote-desktop.js'),
    {
      'electron/main': {
        BrowserWindow: { fromWebContents: (Sender) => windows.get(Sender) || null },
      },
      '../rpc': {
        RPC: {
          handle: (channel, fn) => (handlers[channel] = fn),
          on: (channel, fn) => (listeners[channel] = fn),
        },
      },
      '../../Modules/RemoteDesktopManager': { Manager },
      '../app-window': { getPopoutWindow: (Client) => popouts.get(Client) ?? null },
    },
    { alsoEvict: [dist('ipc', 'desktop-streams.js')] }
  );
  assert.equal(require.cache[WallPath], undefined, 'the wall is not loaded before it is opened');
  assert.equal(require.cache[PopoutPath], undefined, 'nor is a window for one client');
  require.cache[PopoutPath] = {
    id: PopoutPath,
    filename: PopoutPath,
    loaded: true,
    exports: {
      OpenPopoutWindow: async (...Args) => {
        poppedOut.push(Args);
        return [null, true];
      },
    },
  };
  require.cache[WallPath] = {
    id: WallPath,
    filename: WallPath,
    loaded: true,
    exports: { OpenWallWindow: async () => wallOpened.push(true) },
  };
  register();
  return { handlers, listeners, calls, windows, wallOpened, poppedOut, popouts };
}

test.after(forgetWindows);

function makeEvent(id = 7) {
  const Sender = new EventEmitter();
  Object.assign(Sender, {
    id,
    destroyed: false,
    messages: [],
    isDestroyed: () => Sender.destroyed,
    send: (...Args) => Sender.messages.push(Args),
  });
  return { sender: Sender };
}

test('a request with no window behind it does nothing at all', async () => {
  const { handlers, listeners, calls, wallOpened, poppedOut } = load();
  // The Web UI and ShowTrak Remote bridge passes a null event.
  for (const Event of [null, undefined, {}, { sender: {} }]) {
    for (const [Channel, handle] of Object.entries(handlers)) {
      const Answer = await handle(Event, UUID, {});
      if (Answer !== null) assert.match(Answer[0], /only available in the ShowTrak Server window/);
      else assert.ok(!/Open|SetWall/.test(Channel), Channel);
    }
    for (const listen of Object.values(listeners)) listen(Event, SESSION, 1);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(wallOpened, []);
  assert.deepEqual(poppedOut, []);
});

test('a window opens a session in its own name, and the session goes to it alone', async () => {
  const { handlers, calls } = load();
  const Event = makeEvent(7);
  assert.deepEqual(
    await handlers['RemoteDesktop:Open'](Event, UUID, { ScreenNumber: 2, Quality: 'auto' }),
    [null, { SessionID: SESSION }]
  );
  const [, Target, Options, Owner, Sink] = calls[0];
  assert.deepEqual(
    [Target, Options, Owner],
    [UUID, { ScreenNumber: 2, Quality: 'auto' }, 'desktop:7']
  );
  const Frame = { SessionID: SESSION, Seq: 1 };
  Sink.Frame(Frame);
  Sink.Event({ Type: 'stats' });
  Sink.Exit({ Reason: 'closed' });
  assert.deepEqual(Event.sender.messages, [
    ['RemoteDesktop:Frame', Frame],
    ['RemoteDesktop:Event', { Type: 'stats' }],
    ['RemoteDesktop:Exit', { Reason: 'closed' }],
  ]);
  assert.equal(Event.sender.messages[0][1], Frame, 'the picture is not copied on the way');
  // Gone: the manager hears of it by the throw, and ends the session.
  Event.sender.destroyed = true;
  assert.throws(() => Sink.Frame(Frame), /destroyed/);
});

test('what is asked for is checked before anything is done', async () => {
  const { handlers, calls } = load();
  const Open = handlers['RemoteDesktop:Open'];
  for (const [Target, Options] of [
    ['', {}],
    [null, {}],
    [{}, {}],
    [UUID, 'sharp'],
    [UUID, { ScreenNumber: -1 }],
    [UUID, { Quality: 'ultra' }],
  ]) {
    const [Err, Session] = await Open(makeEvent(), Target, Options);
    assert.ok(typeof Err === 'string' && Err.length > 0);
    assert.equal(Session, null);
  }
  const [WallErr] = await handlers['RemoteDesktop:SetWall'](makeEvent(), { Tiles: 'all' });
  assert.equal(typeof WallErr, 'string');
  await handlers['RemoteDesktop:SetQuality'](makeEvent(), SESSION, 'ultra');
  assert.deepEqual(calls, []);
});

test('everything done to a session carries the window it came from', async () => {
  const { handlers, listeners, calls } = load();
  const Event = makeEvent(3);
  await handlers['RemoteDesktop:SetControl'](Event, SESSION, true);
  // Only a plain true takes control.
  await handlers['RemoteDesktop:SetControl'](Event, SESSION, 'false');
  await handlers['RemoteDesktop:SetQuality'](Event, SESSION, 'low');
  await handlers['RemoteDesktop:SecureAttention'](Event, SESSION);
  await handlers['RemoteDesktop:Close'](Event, SESSION);
  listeners['RemoteDesktop:Ack'](Event, SESSION, 12);
  listeners['RemoteDesktop:Ack'](Event, SESSION, 15, 2);
  listeners['RemoteDesktop:Ack'](Event, SESSION, 16, '2');
  listeners['RemoteDesktop:Ack'](Event, SESSION, '12');
  listeners['RemoteDesktop:Keyframe'](Event, SESSION);
  const Key = { t: 'k', c: 'KeyA', d: true };
  listeners['RemoteDesktop:Input'](Event, SESSION, [Key, { t: 'k', c: 7, d: true }, null]);
  listeners['RemoteDesktop:Input'](Event, SESSION, [null]);
  listeners['RemoteDesktop:Input'](Event, SESSION, 'KeyA');
  assert.deepEqual(calls, [
    ['SetControl', SESSION, true, 'desktop:3'],
    ['SetControl', SESSION, false, 'desktop:3'],
    ['SetQuality', SESSION, 'low', 'desktop:3'],
    ['SecureAttention', SESSION, 'desktop:3'],
    ['Close', SESSION, 'desktop:3'],
    ['Ack', SESSION, 12, 0, 'desktop:3'],
    ['Ack', SESSION, 15, 2, 'desktop:3'],
    ['Ack', SESSION, 16, 0, 'desktop:3'],
    ['RequestKeyframe', SESSION, 'desktop:3'],
    ['Input', SESSION, [Key], 'desktop:3'],
  ]);
});

test('a window that is destroyed, reloaded or crashed has everything it opened closed', async () => {
  for (const Gone of ['destroyed', 'did-navigate', 'render-process-gone']) {
    const { handlers, calls } = load();
    const Event = makeEvent(9);
    await handlers['RemoteDesktop:Open'](Event, UUID, null);
    await handlers['RemoteDesktop:SetWall'](Event, null);
    calls.length = 0;
    Event.sender.emit(Gone);
    assert.deepEqual(calls, [['CloseOwnedBy', 'desktop:9']], Gone);
  }
});

test('the wall opens only while the feature is on', async () => {
  const On = load();
  assert.deepEqual(await On.handlers['RemoteDesktop:OpenWall'](makeEvent()), [null, true]);
  assert.equal(On.wallOpened.length, 1);
  const Off = load({ enabled: false });
  const [Err] = await Off.handlers['RemoteDesktop:OpenWall'](makeEvent());
  assert.match(Err, /switched off in ShowTrak Preferences/);
  assert.equal(Off.wallOpened.length, 0);
});

test('a client is popped out only while the feature is on, and when it is one', async () => {
  const On = load();
  const PopOut = On.handlers['RemoteDesktop:PopOut'];
  assert.deepEqual(await PopOut(makeEvent(), UUID, 2), [null, true]);
  assert.deepEqual(await PopOut(makeEvent(), UUID, undefined), [null, true]);
  assert.deepEqual(On.poppedOut, [
    [UUID, 2],
    [UUID, null],
  ]);
  for (const [Target, Screen] of [
    ['', 1],
    [{}, 1],
    [UUID, -1],
    [UUID, 'file:///etc'],
  ]) {
    assert.equal(typeof (await PopOut(makeEvent(), Target, Screen))[0], 'string');
  }
  assert.equal(On.poppedOut.length, 2);
  const Off = load({ enabled: false });
  const [Err] = await Off.handlers['RemoteDesktop:PopOut'](makeEvent(), UUID, null);
  assert.match(Err, /switched off in ShowTrak Preferences/);
  assert.equal(Off.poppedOut.length, 0);
});

test('a session taken over belongs to the window that asked, and its old one closes', async () => {
  const { handlers, calls, popouts } = load();
  const Popout = { webContents: { id: 8 }, destroyed: 0, destroy: () => (Popout.destroyed += 1) };
  popouts.set(UUID, Popout);
  const TakeOver = handlers['RemoteDesktop:TakeOver'];
  const Itself = makeEvent(8);
  const Taken = { SessionID: SESSION, InControl: true };
  assert.deepEqual(await TakeOver(Itself, UUID), [null, Taken]);
  assert.deepEqual(calls[0].slice(0, 3), ['TakeOver', UUID, 'desktop:8']);
  calls[0][3].Event({ Type: 'config' });
  assert.deepEqual(Itself.sender.messages, [['RemoteDesktop:Event', { Type: 'config' }]]);
  assert.equal(Popout.destroyed, 0, 'not by its own request');
  const Main = makeEvent(1);
  assert.deepEqual(await TakeOver(Main, UUID), [null, Taken]);
  assert.equal(Popout.destroyed, 1, 'brought back');
  // And ends with the window it is in now.
  calls.length = 0;
  Main.sender.emit('did-navigate');
  assert.deepEqual(calls, [['CloseOwnedBy', 'desktop:1']]);
  assert.equal(typeof (await TakeOver(makeEvent(), null))[0], 'string');
});

test('a wall that cannot be seen is said to be so', async () => {
  const { handlers, calls, windows } = load();
  const Event = makeEvent(4);
  const Window = new EventEmitter();
  Object.assign(Window, {
    shown: true,
    minimised: false,
    isDestroyed: () => false,
    isVisible: () => Window.shown,
    isMinimized: () => Window.minimised,
  });
  windows.set(Event.sender, Window);
  const Wall = {
    Tiles: [{ UUID, ScreenNumber: null }],
    IntervalSeconds: 1,
    MaxWidth: 320,
    MaxHeight: 180,
  };
  const set = () => handlers['RemoteDesktop:SetWall'](Event, Wall);
  assert.deepEqual(await set(), [null, true]);
  await set();
  assert.deepEqual(calls[0].slice(0, 3), [
    'SetWall',
    'desktop:4',
    { Tiles: Wall.Tiles, IntervalMs: 1000, MaxWidth: 320, MaxHeight: 180 },
  ]);
  assert.equal(calls[0][4], true);
  calls[0][3]({ UUID, Error: 'x' });
  assert.deepEqual(Event.sender.messages, [['RemoteDesktop:Still', { UUID, Error: 'x' }]]);

  calls.length = 0;
  Window.minimised = true;
  Window.emit('minimize');
  Window.minimised = false;
  Window.emit('restore');
  Window.shown = false;
  Window.emit('hide');
  // Followed once, however often the wall changed.
  assert.deepEqual(calls, [
    ['SetWallVisible', 'desktop:4', false],
    ['SetWallVisible', 'desktop:4', true],
    ['SetWallVisible', 'desktop:4', false],
  ]);
  await set();
  assert.equal(calls.at(-1)[4], false, 'and asked for while hidden, it starts out so');
});
