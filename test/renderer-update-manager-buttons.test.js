const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// The Update Manager shows one button at a time: Download while the release
// picked is not on the server, Deploy once it is.

const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');

/** Just enough of jQuery: remembered classes, properties and values per selector. */
const Elements = new Map();
function element(selector) {
  if (Elements.has(selector)) return Elements.get(selector);
  const el = {
    length: 1,
    classes: new Set(),
    props: {},
    value: '',
    markup: '',
    draws: 0,
    addClass: (names) => (names.split(' ').forEach((n) => el.classes.add(n)), el),
    removeClass: (names) => (names.split(' ').forEach((n) => el.classes.delete(n)), el),
    toggleClass: (name, on) => (on ? el.addClass(name) : el.removeClass(name)),
    prop: (name, value) => ((el.props[name] = value), el),
    val: (value) => (value === undefined ? el.value : ((el.value = value), el)),
    css: () => el,
    attr: () => el,
    text: (value) => ((el.words = value), el),
    html: (markup) => ((el.markup = markup), (el.draws += 1), el),
  };
  Elements.set(selector, el);
  return el;
}
global.$ = element;

const State = require(path.join(APP, 'state'));
const {
  RefreshUpdateManagerStatus,
  ApplyUpdateManagerButtonLocks,
  RenderUpdateManagerReleaseOptions,
} = require(path.join(APP, 'update-manager.js'));

const shown = (id) => !element(`#${id}`).classes.has('d-none');
const enabled = (id) => element(`#${id}`).props.disabled === false;
const buttons = () => ['UPDATE_MANAGER_DOWNLOAD_LATEST', 'UPDATE_MANAGER_DEPLOY_ALL'].filter(shown);

function setup({ picked = 'v3.31.0', downloaded = 'v3.31.0', ready = true, mode = 'EDIT' } = {}) {
  // The checklist's element stays: the module remembers what it drew there.
  for (const key of Elements.keys()) if (key !== '#UPDATE_MANAGER_CRITERIA') Elements.delete(key);
  element('#UPDATE_MANAGER_RELEASE_SELECT').value = picked;
  State.setAppMode(mode);
  State.setUpdateManagerDownloadInProgress(false);
  State.setUpdateManagerRunning(false);
  State.setUpdateManagerReleaseStatus({ Ready: ready, ReleaseVersion: downloaded });
  State.set__LastClients([{ UUID: 'client-1', Online: true, Version: '3.30.0' }]);
  State.setUpdateManagerSelectedClients(new Set(['client-1']));
}

test('a release that is not downloaded offers only the download', () => {
  for (const options of [
    { downloaded: null, ready: false },
    { downloaded: 'v3.30.0' },
    // Listed as downloaded, but its files are gone from the server.
    { ready: false },
  ]) {
    setup(options);
    ApplyUpdateManagerButtonLocks();
    assert.deepEqual(buttons(), ['UPDATE_MANAGER_DOWNLOAD_LATEST'], JSON.stringify(options));
    assert.ok(enabled('UPDATE_MANAGER_DOWNLOAD_LATEST'));
  }
});

test('a downloaded release offers only the deploy', () => {
  setup();
  ApplyUpdateManagerButtonLocks();
  assert.deepEqual(buttons(), ['UPDATE_MANAGER_DEPLOY_ALL']);
  assert.ok(enabled('UPDATE_MANAGER_DEPLOY_ALL'));
});

test('a running download keeps its own button, locked', () => {
  setup({ downloaded: 'v3.30.0' });
  State.setUpdateManagerDownloadInProgress(true);
  ApplyUpdateManagerButtonLocks();
  assert.deepEqual(buttons(), ['UPDATE_MANAGER_DOWNLOAD_LATEST']);
  assert.ok(!enabled('UPDATE_MANAGER_DOWNLOAD_LATEST'));
});

test('the checklist above the button says what a deployment still needs', () => {
  const checklist = () => element('#UPDATE_MANAGER_CRITERIA').markup;
  const unmet = () =>
    [...checklist().matchAll(/aria-label="Not ready"[\s\S]*?criterion-label">([^<]*)</g)].map(
      (m) => m[1]
    );

  setup();
  ApplyUpdateManagerButtonLocks();
  assert.deepEqual(unmet(), []);
  assert.ok(!checklist().includes('<button'));

  setup({ mode: 'SHOW' });
  ApplyUpdateManagerButtonLocks();
  assert.deepEqual(unmet(), ['Edit mode']);
  assert.match(checklist(), /data-criterion="edit-mode">Switch to Edit Mode</);
  assert.ok(!enabled('UPDATE_MANAGER_DEPLOY_ALL'));

  setup({ downloaded: 'v3.30.0' });
  ApplyUpdateManagerButtonLocks();
  assert.deepEqual(unmet(), ['Release downloaded']);

  setup();
  State.setUpdateManagerSelectedClients(new Set());
  ApplyUpdateManagerButtonLocks();
  assert.deepEqual(unmet(), ['Clients selected']);
  assert.match(checklist(), /Tick at least one client/);
  assert.ok(!enabled('UPDATE_MANAGER_DEPLOY_ALL'));

  // Ticked, but gone offline since.
  setup();
  State.set__LastClients([{ UUID: 'client-1', Online: false, Version: '3.30.0' }]);
  ApplyUpdateManagerButtonLocks();
  assert.deepEqual(unmet(), ['Clients selected']);
  assert.match(checklist(), /No connected client can be updated/);

  // A release this server would call outdated the moment it is installed.
  setup({ picked: 'v3.29.0', downloaded: 'v3.29.0' });
  ApplyUpdateManagerButtonLocks();
  assert.deepEqual(unmet(), ['Release supported by this server']);
  assert.ok(!enabled('UPDATE_MANAGER_DEPLOY_ALL'));
});

test('an unchanged checklist is not drawn again', () => {
  setup();
  State.setUpdateManagerSelectedClients(new Set());
  ApplyUpdateManagerButtonLocks();
  const list = element('#UPDATE_MANAGER_CRITERIA');
  const before = list.draws;
  ApplyUpdateManagerButtonLocks();
  assert.equal(list.draws, before);
});

test('redrawing the release list swaps the button when it picks another release', () => {
  setup({ picked: '' });
  ApplyUpdateManagerButtonLocks();
  assert.deepEqual(buttons(), ['UPDATE_MANAGER_DOWNLOAD_LATEST']);

  State.setUpdateManagerSelectedReleaseTag('');
  State.setUpdateManagerReleaseOptions([{ tag: 'v3.31.0' }]);
  RenderUpdateManagerReleaseOptions();
  assert.deepEqual(buttons(), ['UPDATE_MANAGER_DEPLOY_ALL']);
});

test('a downloaded release is named without saying when it was downloaded', async () => {
  setup();
  let status = { Ready: true, ReleaseVersion: 'v3.31.0', DownloadedAt: '2027-01-01T22:00:00Z' };
  global.window = { API: { GetUpdateManagerStatus: async () => [null, status] } };
  try {
    await RefreshUpdateManagerStatus();
    assert.equal(element('#UPDATE_MANAGER_RELEASE').words, 'Release: v3.31.0');
    assert.equal(element('#UPDATE_MANAGER_STATUS').words, '');

    status = { Ready: false, ReleaseVersion: null, DownloadedAt: null };
    await RefreshUpdateManagerStatus();
    assert.match(element('#UPDATE_MANAGER_STATUS').words, /^No cached release yet/);
  } finally {
    delete global.window;
  }
});
