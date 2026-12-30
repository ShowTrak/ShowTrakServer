const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { recordingManager } = require('./helpers/main-mocks');

// src/main/remote-desktop-popout.ts: a client's screen in a window of its own. One for
// each client at most, told of that client alone, and closed with whatever it is about.

const dist = (...p) => path.join(__dirname, '..', 'dist', ...p);
const settle = () => new Promise((Done) => setImmediate(Done));

function load() {
  const made = [];
  const sinks = new Set();
  const windows = new Map();
  const state = {
    enabled: true,
    clients: new Map([
      ['c1', { UUID: 'c1', Nickname: 'FOH' }],
      ['c2', { UUID: 'c2', Hostname: 'STAGE' }],
    ]),
    popped: [],
    stored: [],
    places: new Map(),
    flushed: 0,
  };
  class BrowserWindow extends EventEmitter {
    constructor(Options) {
      super();
      Object.assign(this, { Options, shown: 0, focused: 0, minimised: false, dead: false });
      this.full = false;
      this.maximised = false;
      this.bounds = { x: Options.x, y: Options.y, width: Options.width, height: Options.height };
      this.messages = [];
      this.webContents = Object.assign(new EventEmitter(), {
        id: made.length + 10,
        send: (...Args) => this.messages.push(Args),
      });
      made.push(this);
    }
    loadFile(File, { query } = {}) {
      Object.assign(this, { File, query });
      return Promise.resolve();
    }
    show() {
      this.shown += 1;
    }
    focus() {
      this.focused += 1;
    }
    isMinimized() {
      return this.minimised;
    }
    isFullScreen() {
      return this.full;
    }
    restore() {
      this.minimised = false;
    }
    isMaximized() {
      return this.maximised;
    }
    setAspectRatio(...Args) {
      this.ratio = Args;
    }
    setBounds(Bounds) {
      this.bounds = Bounds;
    }
    getNormalBounds() {
      return this.bounds;
    }
    getBounds() {
      return this.bounds;
    }
    isDestroyed() {
      return this.dead;
    }
    destroy() {
      if (this.dead) return;
      this.dead = true;
      this.emit('closed');
    }
  }
  const Main = new BrowserWindow({ x: 100, y: 100, width: 1480, height: 952 });
  made.length = 0;
  const broadcast = new EventEmitter();
  const workArea = { x: 0, y: 25, width: 1920, height: 1000 };
  const Mod = loadWithMocks(dist('main', 'remote-desktop-popout.js'), {
    'electron/main': {
      app: { isPackaged: true },
      BrowserWindow,
      screen: { getDisplayMatching: () => ({ workArea }) },
    },
    '@showtrak/protocol/electron-main': {
      applyWindowSecurityGuards: (Window) => (Window.guarded = true),
      applyWindowZoomShortcuts: (Window, { isPaused }) => (Window.isPaused = isPaused),
    },
    '../Modules/Broadcast': { Manager: broadcast },
    '../Modules/ClientManager': {
      Manager: { Get: async (UUID) => [null, state.clients.get(UUID) ?? null] },
    },
    '../Modules/AuditLog/status': { ClientDisplayName: (C) => C.Nickname || C.Hostname },
    '../Modules/SettingsManager': {
      Manager: recordingManager({ GetAll: () => [{ Key: 'A' }], GetGroups: () => ['G'] }),
    },
    '../Modules/RemoteDesktopManager': {
      Manager: {
        SetPoppedOut: (...Args) => state.popped.push(Args),
        IsEnabled: async () => state.enabled,
        IsControlling: (Owner) => Owner === state.controlling,
      },
    },
    '../Modules/Logger': { CreateLogger: () => new Proxy({}, { get: () => () => {} }) },
    '../Modules/Server/client-push': { FlushClientPushes: () => (state.flushed += 1) },
    './app-window': {
      getMainWindow: () => Main,
      getPopoutWindow: (UUID) => (windows.get(UUID)?.dead ? null : (windows.get(UUID) ?? null)),
      setPopoutWindow: (UUID, Window) => windows.set(UUID, Window),
    },
    './broadcast-bridge-clients': { ToRendererClientList: (List) => List },
    './ipc/desktop-streams': { StreamKeyOf: (Sender) => `desktop:${Sender.id}` },
    './renderer-bus': {
      RegisterRendererSink: (Sink) => {
        sinks.add(Sink);
        return () => sinks.delete(Sink);
      },
    },
    './window-options': {
      BASE_WEB_PREFERENCES: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      WINDOW_CHROME_OPTIONS: { titleBarStyle: 'hidden' },
      getWindowIconPath: () => 'icon.png',
    },
    './window-places': {
      RecallPlace: (Name) => state.places.get(Name) ?? null,
      StorePlace: (...Args) => state.stored.push(Args),
      OntoScreens: (Place) => state.moved ?? Place,
    },
  });
  return { ...Mod, Main, made, sinks, state, broadcast };
}

test('a client gets one window, as well guarded as the main one', async () => {
  const H = load();
  assert.deepEqual(await H.OpenPopoutWindow('c1', 2), [null, true]);
  const [Window] = H.made;
  assert.equal(Window.guarded, true);
  const Preferences = Window.Options.webPreferences;
  assert.deepEqual(
    [Preferences.sandbox, Preferences.contextIsolation, Preferences.nodeIntegration],
    [true, true, false]
  );
  assert.equal(Preferences.devTools, false);
  assert.match(Preferences.preload, /bridge_main\.js$/);
  assert.equal(Window.Options.title, 'FOH - View Only');
  assert.match(Window.File, /UI[\\/]remote-desktop-popout\.html$/);
  assert.deepEqual(Window.query, { client: 'c1', screen: '2' });
  assert.deepEqual(H.state.popped, [['c1', true]]);
  // Its zoom keys go to the client while that is controlled from here.
  assert.equal(Window.isPaused(), false);
  H.state.controlling = 'desktop:10';
  assert.equal(Window.isPaused(), true);

  // Asked for again, from wherever: the same one, brought to the front.
  Window.minimised = true;
  assert.deepEqual(await H.OpenPopoutWindow('c1', null), [null, true]);
  assert.equal(H.made.length, 1);
  assert.deepEqual([Window.minimised, Window.shown, Window.focused], [false, 1, 1]);
  // Another client has another, not on top of the first.
  await H.OpenPopoutWindow('c2', null);
  assert.deepEqual(H.made[1].query, { client: 'c2' });
  assert.deepEqual([Window.Options.x, Window.Options.y], [200, 200]);
  assert.deepEqual([H.made[1].Options.x, H.made[1].Options.y], [232, 232]);
  assert.match((await H.OpenPopoutWindow('nobody', null))[0], /not found/);
  assert.equal(H.made.length, 2);
});

test('it hears of its own client and the settings, and of nothing else', async () => {
  const H = load();
  await H.OpenPopoutWindow('c1', null);
  const [Window] = H.made;
  const [Sink] = H.sinks;
  Sink('ClientPatches', [{ UUID: 'c2', Online: false }]);
  Sink('ClientPatches', [
    { UUID: 'c2', Online: true },
    { UUID: 'c1', Online: true },
  ]);
  Sink('SetFullClientList', [{ UUID: 'c2' }, { UUID: 'c1' }], [{ GroupID: 1 }]);
  Sink('SetFullClientList', [{ UUID: 'c2' }], []);
  Sink('UpdateSettings', [{ Key: 'A' }], ['G']);
  for (const Channel of ['PlaySound', 'Notify', 'Terminal:Output', 'RemoteDesktop:Frame']) {
    Sink(Channel, {});
  }
  assert.deepEqual(Window.messages, [
    ['ClientPatches', [{ UUID: 'c1', Online: true }]],
    ['SetFullClientList', [{ UUID: 'c1' }], []],
    ['UpdateSettings', [{ Key: 'A' }], ['G']],
  ]);
  Window.messages.length = 0;
  await H.PushInitialPopoutState('c1');
  assert.equal(H.state.flushed, 1);
  assert.deepEqual(Window.messages, [
    ['UpdateSettings', [{ Key: 'A' }], ['G']],
    ['SetFullClientList', [H.state.clients.get('c1')], []],
  ]);
});

test('it closes with its client, its show, the feature, its page and the main window', async () => {
  const Ways = {
    deleted: (H) => H.broadcast.emit('ClientDeleted', 'c1'),
    'another show': (H) => H.broadcast.emit('ReinitializeSystem'),
    'switched off': (H) => {
      H.state.enabled = false;
      H.broadcast.emit('RemoteDesktopSettingChanged');
    },
    replaced: (H) => {
      H.state.clients.delete('c1');
      H.broadcast.emit('ClientListChanged');
    },
    crashed: (H) => H.made[0].webContents.emit('render-process-gone'),
    'gone before its page was there': (H) => {
      H.state.clients.delete('c1');
      return H.PushInitialPopoutState('c1');
    },
    'the main window closed': (H) => H.Main.emit('closed'),
  };
  for (const [Name, Do] of Object.entries(Ways)) {
    const H = load();
    await H.OpenPopoutWindow('c1', null);
    await Do(H);
    await settle();
    assert.equal(H.made[0].dead, true, Name);
    assert.equal(H.sinks.size, 0, Name);
    assert.deepEqual(H.state.popped.at(-1), ['c1', false], Name);
    assert.equal(H.Main.listenerCount('closed'), 0, Name);
  }
});

test('what is about others, or changes nothing, leaves it open', async () => {
  const H = load();
  await H.OpenPopoutWindow('c1', null);
  H.broadcast.emit('ClientDeleted', 'c2');
  H.broadcast.emit('RemoteDesktopSettingChanged');
  H.broadcast.emit('ClientListChanged');
  await settle();
  assert.equal(H.made[0].dead, false);
});

test('it is where it was, and its place is written once, when it closes', async () => {
  const H = load();
  const Place = { x: 5, y: 6, width: 900, height: 600 };
  H.state.places.set('c1', Place);
  await H.OpenPopoutWindow('c1', null);
  const [Window] = H.made;
  assert.deepEqual(Window.bounds, Place);
  Window.bounds = { ...Place, x: 50 };
  Window.emit('move');
  Window.bounds = { ...Place, x: 60 };
  Window.emit('move');
  // Minimised or full screen is not a place.
  Window.full = true;
  Window.bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  Window.emit('resize');
  assert.deepEqual(H.state.stored, []);
  Window.destroy();
  assert.deepEqual(H.state.stored, [['c1', { ...Place, x: 60 }]]);
  // Only its size is known when the screen it was on has gone.
  H.state.places.set('c1', { width: 900, height: 600 });
  await H.OpenPopoutWindow('c1', null);
  assert.deepEqual(H.made[1].bounds, { x: 390, y: 276, width: 900, height: 600 });
  // One that would stick out opens where it can be seen.
  H.made[1].destroy();
  H.state.moved = { x: 0, y: 0, width: 853, height: 485 };
  await H.OpenPopoutWindow('c1', null);
  assert.deepEqual(H.made[2].bounds, H.state.moved);
});

test('it has the shape of the monitor it shows, and keeps it', async () => {
  const H = load();
  const Screens = [
    { ScreenNumber: 1, Width: 1920, Height: 1200, Primary: true },
    { ScreenNumber: 2, Width: 1080, Height: 1920 },
    { ScreenNumber: 3, Width: 1920, Height: 1080 },
  ];
  H.state.clients.set('c1', { UUID: 'c1', Nickname: 'FOH', DisplayList: Screens });
  await H.OpenPopoutWindow('c1', null);
  const [Window] = H.made;
  assert.deepEqual(Window.ratio, [1.6, { width: 0, height: 32 }]);
  assert.deepEqual(Window.bounds, { x: 200, y: 193, width: 1280, height: 832 }, 'on the screen');
  // An upright one is as high as the screen allows, and no wider than goes with that.
  await H.ShapePopoutWindow('c1', 2);
  assert.deepEqual(Window.bounds, { x: 200, y: 25, width: 545, height: 1000 });
  // Filling the screen it stays as it is, and has the shape when it is a window again.
  Window.maximised = true;
  await H.ShapePopoutWindow('c1', 3);
  assert.deepEqual(Window.bounds.width, 545);
  assert.deepEqual(Window.ratio[0], 1920 / 1080);
  // A client that has said nothing about its monitors leaves any shape.
  await H.OpenPopoutWindow('c2', null);
  assert.equal(H.made[1].ratio, undefined);
  assert.equal(H.made[1].bounds.height, 752);
  await H.ShapePopoutWindow('nobody', 1);
});
