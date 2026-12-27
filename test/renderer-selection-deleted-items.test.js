const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { installJQuery } = require('./helpers/renderer-stubs');

// The selection after an item in it was deleted from another window or browser.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).

installJQuery();
let OnPage = [];
global.document = {
  body: { classList: { toggle() {} } },
  querySelectorAll: () => OnPage.map((UUID) => ({ getAttribute: () => UUID })),
};

const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');
const State = require(path.join(APP, 'state', 'index.js'));
const { PruneSelection } = require(path.join(APP, 'selection.js'));

test('what is no longer on the list leaves the selection, and check rows stay', () => {
  State.setSelected(['client-1', 'dummy:3', 'monitor:7', 'check:12']);
  OnPage = ['client-1', 'client-2'];
  PruneSelection();
  assert.deepEqual(State.Selected, ['client-1', 'check:12']);
  OnPage = ['client-1'];
  PruneSelection();
  assert.deepEqual(State.Selected, ['client-1', 'check:12']);
});
