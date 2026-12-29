const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

// src/main/window-places.ts: where a window was the last time it was open.

function load(t) {
  const Folder = fs.mkdtempSync(path.join(os.tmpdir(), 'st-places-'));
  t.after(() => fs.rmSync(Folder, { recursive: true, force: true }));
  const File = path.join(Folder, 'window-places.json');
  const state = {
    File,
    Displays: [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
    warned: 0,
  };
  const Mod = loadWithMocks(path.join(__dirname, '..', 'dist', 'main', 'window-places.js'), {
    'electron/main': { screen: { getAllDisplays: () => state.Displays } },
    '../Modules/AppData': { Manager: { GetWindowPlacesFilePath: () => state.File } },
    '../Modules/Logger': { CreateLogger: () => ({ warn: () => (state.warned += 1) }) },
  });
  return { ...Mod, state };
}

const Place = (Extra = {}) => ({ x: 10, y: 20, width: 800, height: 600, ...Extra });

test('a place is remembered by its name', (t) => {
  const { RecallPlace, StorePlace } = load(t);
  assert.equal(RecallPlace('a'), null);
  StorePlace('a', Place());
  StorePlace('b', Place({ x: 30 }));
  StorePlace('a', Place({ x: 40 }));
  assert.deepEqual(RecallPlace('a'), Place({ x: 40 }));
  assert.deepEqual(RecallPlace('b'), Place({ x: 30 }));
});

test('on a screen that has gone, only the size is left', (t) => {
  const { RecallPlace, StorePlace, state } = load(t);
  StorePlace('a', Place({ x: 2500 }));
  assert.deepEqual(RecallPlace('a'), { width: 800, height: 600 });
  state.Displays.push({ workArea: { x: 1920, y: 0, width: 1920, height: 1080 } });
  assert.deepEqual(RecallPlace('a'), Place({ x: 2500 }));
});

test('a window has to be left enough of to take hold of', (t) => {
  const { IsReachable } = load(t);
  const Areas = [{ x: 0, y: 0, width: 1920, height: 1080 }];
  assert.equal(IsReachable(Place({ x: -680 }), Areas), true);
  assert.equal(IsReachable(Place({ x: -700 }), Areas), false);
  assert.equal(IsReachable(Place({ y: -10 }), Areas), false, 'its title bar is off the top');
  assert.equal(IsReachable(Place({ y: 1070 }), Areas), false);
  assert.equal(IsReachable(Place(), []), false);
});

test('a file that is damaged or cannot be written costs the place and nothing else', (t) => {
  const { RecallPlace, StorePlace, state } = load(t);
  for (const Text of [
    '{nonsense',
    'null',
    '[1]',
    '{"a":{"x":1}}',
    '{"a":{"x":1,"y":1,"width":0}}',
  ]) {
    fs.writeFileSync(state.File, Text);
    assert.equal(RecallPlace('a'), null, Text);
  }
  StorePlace('a', Place());
  assert.deepEqual(RecallPlace('a'), Place());
  state.File = path.join(state.File, 'not', 'a', 'folder');
  StorePlace('a', Place());
  assert.equal(state.warned, 1);
});

test('the ones used longest ago are forgotten', (t) => {
  const { RecallPlace, StorePlace } = load(t);
  for (let Index = 0; Index < 101; Index++) StorePlace(`w${Index}`, Place());
  assert.equal(RecallPlace('w0'), null);
  assert.deepEqual(RecallPlace('w1'), Place());
});
