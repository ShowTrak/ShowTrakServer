const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { installJQuery, installDocument } = require('./helpers/renderer-stubs');

// When the alert sounds are created. The first Howl creates Howler's
// AudioContext, and on the desktop that starts Chromium's audio service process
// (about 45 MB) and opens the output device, so the desktop creates them for the
// first sound it plays. The Web UI still creates them at start-up: that is what
// arms Howler's unlock-on-first-touch, without which a mobile browser refuses a
// sound that a push (not a tap) starts.

const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');

function loadSettings({ web }) {
  // Capabilities are read from window at import time, so each surface gets a
  // fresh copy of the renderer modules.
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(APP)) delete require.cache[key];
  }
  const created = [];
  const played = [];
  global.Howl = function Howl(options) {
    created.push(options.src);
    return {
      play: () => played.push(options.src),
      stop() {},
      volume() {},
      unload() {},
      load() {},
      state: () => 'unloaded',
    };
  };
  global.window = {
    ...(web ? { __SHOWTRAK_CAPS__: { showNavbar: false } } : {}),
    API: new Proxy({}, { get: () => () => Promise.resolve(undefined) }),
  };
  installJQuery();
  installDocument();
  const Settings = require(path.join(APP, 'settings.js'));
  return { Settings, created, played };
}

test('the desktop creates no sound at start-up, only for the first one it plays', () => {
  const { Settings, created, played } = loadSettings({ web: false });
  Settings.ArmSounds();
  assert.deepEqual(created, [], 'no Howl, so no AudioContext and no audio process');

  // An alert (or a preview) plays: now they are made, once.
  Settings.PreviewSound('Alert');
  assert.equal(created.length, 3, 'the first sound creates the Howls');
  assert.deepEqual(played, [['audio/alert_2.m4a', 'audio/alert_2.wav']]);
  Settings.PreviewSound('Notification');
  assert.equal(created.length, 3, 'and never again');
  assert.equal(played.length, 2);
});

test('the Web UI still creates its sounds at start-up, to arm the mobile unlock', () => {
  const { Settings, created, played } = loadSettings({ web: true });
  Settings.ArmSounds();
  assert.equal(created.length, 3);
  assert.deepEqual(played, [], 'armed, not played');
});

test.after(() => {
  delete global.window;
  delete global.Howl;
});
