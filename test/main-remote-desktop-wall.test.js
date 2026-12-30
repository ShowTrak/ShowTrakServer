const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { recordingManager } = require('./helpers/main-mocks');

// src/main/remote-desktop-wall.ts: the window with the wall of client screens. One at
// a time, as well guarded as the main window, told only its share, and gone with it.

const dist = (...p) => path.join(__dirname, '..', 'dist', ...p);

function load() {
  const made = [];
  const guarded = [];
  const sinks = new Set();
  const state = { recorded: 0, flushed: 0, main: null, place: null, stored: [] };
  class BrowserWindow extends EventEmitter {
    constructor(Options) {
      super();
      this.Options = Options;
      this.shown = 0;
      this.focused = 0;
      this.minimised = false;
      this.dead = false;
      this.messages = [];
      this.webContents = { send: (...Args) => this.messages.push(Args) };
      made.push(this);
    }
    loadFile(File) {
      this.File = File;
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
    restore() {
      this.minimised = false;
    }
    isFullScreen() {
      return false;
    }
    getNormalBounds() {
      return this.bounds;
    }
    isDestroyed() {
      return this.dead;
    }
    destroy() {
      this.dead = true;
      this.emit('closed');
    }
  }
  const AppWindow = {
    getMainWindow: () => state.main,
    getWallWindow: () => (state.wall && !state.wall.dead ? state.wall : null),
    setWallWindow: (Window) => (state.wall = Window),
  };
  const Main = new BrowserWindow({});
  made.length = 0;
  state.main = Main;
  const Mod = loadWithMocks(dist('main', 'remote-desktop-wall.js'), {
    'electron/main': { app: { isPackaged: true, getAppPath: () => '/app' }, BrowserWindow },
    '@showtrak/protocol/electron-main': {
      applyWindowSecurityGuards: (Window) => guarded.push(Window),
      applyWindowZoomShortcuts: () => {},
    },
    '../Modules/ClientManager': {
      Manager: recordingManager({ GetAll: () => [null, [{ UUID: 'c1' }]] }),
    },
    '../Modules/GroupManager': {
      Manager: recordingManager({ GetAll: () => [null, [{ GroupID: 1 }]] }),
    },
    '../Modules/ModeManager': { Manager: recordingManager({ Get: () => 'SHOW' }) },
    '../Modules/SettingsManager': {
      Manager: recordingManager({ GetAll: () => [{ Key: 'A' }], GetGroups: () => ['G'] }),
    },
    '../Modules/TagManager': { Manager: recordingManager({ GetAllViews: () => [{ ID: 't' }] }) },
    '../Modules/RemoteDesktopManager': { Manager: { IsControlling: () => false } },
    './ipc/desktop-streams': { StreamKeyOf: () => 'desktop:2' },
    '../Modules/RemoteDesktopManager/audit': {
      RecordWallOpened: async () => (state.recorded += 1),
    },
    '../Modules/Logger': { CreateLogger: () => new Proxy({}, { get: () => () => {} }) },
    '../Modules/Server/client-push': { FlushClientPushes: () => (state.flushed += 1) },
    './app-window': AppWindow,
    './broadcast-bridge-clients': { ToRendererClientList: (List) => List },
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
      RecallPlace: () => state.place,
      StorePlace: (...Args) => state.stored.push(Args),
      OntoScreens: (Place) => state.moved ?? Place,
    },
  });
  return { ...Mod, made, guarded, sinks, state, Main };
}

test('the wall is one window, as well guarded as the main one, and one audit entry', async () => {
  const H = load();
  await H.OpenWallWindow();
  assert.equal(H.made.length, 1);
  const [Window] = H.made;
  assert.deepEqual(H.guarded, [Window]);
  const Preferences = Window.Options.webPreferences;
  assert.equal(Preferences.sandbox, true);
  assert.equal(Preferences.contextIsolation, true);
  assert.equal(Preferences.nodeIntegration, false);
  assert.equal(Preferences.devTools, false, 'none in a packaged app');
  assert.match(Preferences.preload, /bridge_main\.js$/);
  assert.match(Window.File, /UI[\\/]remote-desktop-wall\.html$/);
  assert.equal(Window.shown, 0, 'not before there is something to see');
  Window.emit('ready-to-show');
  assert.equal(Window.shown, 1);

  // Asked for again: the same one, brought to the front.
  Window.minimised = true;
  await H.OpenWallWindow();
  assert.equal(H.made.length, 1);
  assert.deepEqual([Window.minimised, Window.shown, Window.focused], [false, 2, 1]);
  assert.equal(H.state.recorded, 1);
});

test('it hears who the clients are, and nothing of the rest', async () => {
  const H = load();
  await H.OpenWallWindow();
  const [Window] = H.made;
  const [Sink] = H.sinks;
  Sink('ClientUpdated', { UUID: 'c1' });
  for (const Channel of ['PlaySound', 'Notify', 'Terminal:Output', 'RemoteDesktop:Frame']) {
    Sink(Channel, {});
  }
  assert.deepEqual(Window.messages, [['ClientUpdated', { UUID: 'c1' }]]);
  Window.messages.length = 0;
  await H.PushInitialWallState();
  assert.equal(H.state.flushed, 1);
  assert.deepEqual(Window.messages, [
    ['UpdateSettings', [{ Key: 'A' }], ['G']],
    ['SetTagList', [{ ID: 't' }]],
    ['SetFullClientList', [{ UUID: 'c1' }], [{ GroupID: 1 }]],
    ['ModeUpdated', 'SHOW'],
  ]);
});

test('closed, it leaves nothing behind; and it goes with the main window', async () => {
  const H = load();
  await H.OpenWallWindow();
  H.made[0].destroy();
  assert.equal(H.sinks.size, 0);
  assert.equal(H.Main.listenerCount('closed'), 0);
  await H.PushInitialWallState(); // its page asked just before
  await H.OpenWallWindow();
  assert.equal(H.made.length, 2);
  H.Main.emit('closed');
  assert.equal(H.made[1].dead, true);
  assert.equal(H.sinks.size, 0);
});

test('it opens where it was, and its place is written once, when it closes', async () => {
  const H = load();
  await H.OpenWallWindow();
  const { width, height, x } = H.made[0].Options;
  assert.deepEqual([width, height, x], [1280, 800, undefined]);
  const Place = { x: 5, y: 6, width: 900, height: 600 };
  H.made[0].bounds = Place;
  H.made[0].emit('move');
  H.made[0].emit('resize');
  assert.deepEqual(H.state.stored, []);
  H.made[0].destroy();
  assert.deepEqual(H.state.stored, [['client-screens', Place]]);
  H.state.place = Place;
  await H.OpenWallWindow();
  assert.deepEqual(H.made[1].Options.x, 5);
  assert.deepEqual(H.made[1].Options.width, 900);
});

test("the system's window buttons are on the colour of the page's own title bar", async (t) => {
  if (process.platform === 'darwin') return t.skip('macOS draws them on the page itself');
  const H = load();
  await H.OpenWallWindow();
  const { color } = H.made[0].Options.titleBarOverlay;
  const Css = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'UI', 'css', 'parts', '01-base.css'),
    'utf8'
  );
  const Parts = /--surface-2-rgb:\s*(\d+)\s+(\d+)\s+(\d+)/.exec(Css).slice(1, 4).map(Number);
  assert.equal(color, `#${Parts.map((Part) => Part.toString(16).padStart(2, '0')).join('')}`);
});
