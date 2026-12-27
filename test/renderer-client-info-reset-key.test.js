const test = require('node:test');
const assert = require('node:assert/strict');

// Reset Encryption Key in the client window (client-info-modal.ts): only for a key
// mismatch, and only on the server itself.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).

const Hidden = new Map();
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
        if (['val', 'text', 'html'].includes(prop))
          return (value) => (value === undefined ? '' : self);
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

const offered = (isWeb, EncryptionBlock) => {
  Capabilities.isWeb = isWeb;
  Hidden.clear();
  RenderClientInfoDetails({ UUID: 'client-1', Hostname: 'FOH', Online: true, EncryptionBlock });
  assert.ok(Hidden.has('#CLIENT_INFO_RESET_KEY'));
  return !Hidden.get('#CLIENT_INFO_RESET_KEY');
};

test('Reset Encryption Key is offered for a key mismatch, and not in the Web UI', () => {
  assert.equal(offered(false, 'key'), true);
  assert.equal(offered(false, null), false);
  assert.equal(offered(true, 'key'), false);
});
