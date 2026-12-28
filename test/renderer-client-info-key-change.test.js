const test = require('node:test');
const assert = require('node:assert/strict');

// The Info tab of the client window (client-info-modal.ts) while a connection is
// here as the client with a different encryption key from the one on record: it
// says so, and offers Reset Encryption Key to accept the new key where that can
// be done. The wording itself is in client-key-change-shown.test.js.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).

const Hidden = new Map();
const Shown = new Map();
const jquery = (selector) => {
  const self = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'length') return 0;
        if (prop === 'toggleClass')
          return (name, on) => {
            if (name === 'd-none') Hidden.set(selector, on);
            return self;
          };
        if (prop === 'attr') return (_name, value) => (value === undefined ? '' : self);
        if (prop === 'text')
          return (value) => {
            if (value === undefined) return '';
            Shown.set(selector, value);
            return self;
          };
        if (['val', 'html'].includes(prop)) return (value) => (value === undefined ? '' : self);
        return () => self;
      },
    }
  );
  return self;
};
global.$ = jquery;
global.window = global;
global.API = { GetClientVitalsHistory: async () => [] };
global.document = {
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
};
global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };

const { Capabilities } = require('../dist-test/UI/js/app/state/capabilities.js');
const { RenderClientInfoDetails } = require('../dist-test/UI/js/app/client-info-modal.js');

const ALONE = { Addresses: ['10.0.0.9'], Alone: true };
const BESIDE = { Addresses: ['10.0.0.9'], Alone: false };

/** What the tab shows for a client: the notice, and whether the button is offered. */
function render(isWeb, Client) {
  Capabilities.isWeb = isWeb;
  Hidden.clear();
  Shown.clear();
  RenderClientInfoDetails({ UUID: 'client-1', Hostname: 'FOH', Online: true, ...Client });
  assert.ok(Hidden.has('#CLIENT_INFO_KEY_CHANGE'));
  assert.ok(Hidden.has('#CLIENT_INFO_RESET_KEY'));
  return {
    Notice: Hidden.get('#CLIENT_INFO_KEY_CHANGE')
      ? null
      : Shown.get('#CLIENT_INFO_KEY_CHANGE_TEXT'),
    Offered: !Hidden.get('#CLIENT_INFO_RESET_KEY'),
  };
}

test('a client that connected with a different key says so, and its new key can be accepted there', () => {
  const Tab = render(false, { Encrypted: true, EncryptionKeyChange: ALONE });
  assert.match(Tab.Notice, /^This client connected with a different encryption key/);
  assert.match(Tab.Notice, /press Reset Encryption Key to accept its new key\.$/);
  assert.equal(Tab.Offered, true);
});

test('in the Web UI it says where that is done, and offers nothing', () => {
  const Tab = render(true, { Encrypted: true, EncryptionKeyChange: ALONE });
  assert.match(Tab.Notice, /in the desktop app/);
  assert.equal(Tab.Offered, false);
});

test('beside the client proven it names the second connection, and offers nothing', () => {
  for (const isWeb of [false, true]) {
    const Tab = render(isWeb, { Encrypted: true, EncryptionKeyChange: BESIDE });
    assert.match(Tab.Notice, /^A second connection is here as this client/);
    assert.equal(Tab.Offered, false);
  }
});

test('a client without one shows neither, and a refused key is offered its reset as before', () => {
  assert.deepEqual(render(false, { Encrypted: true }), { Notice: null, Offered: false });
  assert.deepEqual(render(false, { EncryptionKeyChange: null }), { Notice: null, Offered: false });
  assert.deepEqual(render(false, { EncryptionBlock: 'key' }), { Notice: null, Offered: true });
  assert.deepEqual(render(true, { EncryptionBlock: 'key' }), { Notice: null, Offered: false });
});

test('a new key is shown with a way to dismiss it, which a browser is not offered', () => {
  const { setAllClients } = require('../dist-test/UI/js/app/state/index.js');
  const Key = { Address: '10.0.0.9', At: Date.now() };
  const shown = (isWeb, Client) => {
    render(isWeb, Client);
    return {
      Notice: Hidden.get('#CLIENT_INFO_NEW_KEY') ? null : Shown.get('#CLIENT_INFO_NEW_KEY_TEXT'),
      Dismiss: !Hidden.get('#CLIENT_INFO_NEW_KEY_ACTIONS'),
      All: !Hidden.get('#CLIENT_INFO_NEW_KEY_DISMISS_ALL'),
    };
  };
  setAllClients([{ UUID: 'client-1', NewEncryptionKey: Key }, { UUID: 'client-2' }]);
  assert.equal(shown(false, {}).Notice, null);
  const Desktop = shown(false, { NewEncryptionKey: Key });
  assert.match(Desktop.Notice, /connected with a new one from 10\.0\.0\.9 on /);
  assert.doesNotMatch(Desktop.Notice, /[\u2014\u2013]/);
  assert.deepEqual([Desktop.Dismiss, Desktop.All], [true, false]);
  assert.equal(shown(true, { NewEncryptionKey: Key }).Dismiss, false);
  // More than one: they can go together.
  setAllClients([
    { UUID: 'client-1', NewEncryptionKey: Key },
    { UUID: 'client-2', NewEncryptionKey: Key },
  ]);
  assert.equal(shown(false, { NewEncryptionKey: Key }).All, true);
  setAllClients([]);
});
