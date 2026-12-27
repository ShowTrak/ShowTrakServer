const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');

// The Actions pane of the client window (client-info-edit-actions.ts) offers what
// the right-click menu offers. What the menu greys out, it greys out as well.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).

const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');
const REASON = 'Not available: this client cannot run scripts as administrator';

test('a script the client cannot run is greyed out in the Actions pane, with the reason', async () => {
  let Html = '';
  const Element = {
    html(Value) {
      Html = Value;
      return Element;
    },
    off: () => Element,
    on: () => Element,
  };
  global.$ = () => Element;
  const Script = (Title, More) => ({ Type: 'Action', Title, Action: () => {}, ...More });
  const Actions = loadWithMocks(path.join(APP, 'client-info-edit-actions.js'), {
    './state': { PendingAdoption: [], Capabilities: {} },
    './utils': { HandleNonFatalError: (_Where, Err) => assert.ifError(Err), Safe: String },
    './selection-init': {},
    './fog': { IsFogAvailable: () => false },
    './modals': {},
  });
  // Imported when the pane is drawn, so it stands in the module cache instead.
  const Menu = path.join(APP, 'context-menu-options.js');
  require.cache[Menu] = {
    id: Menu,
    filename: Menu,
    loaded: true,
    exports: {
      BuildContextMenuOptions: async () => [
        Script('Start Show'),
        Script('Install Drivers', { Disabled: REASON }),
      ],
    },
  };
  const State = require(path.join(APP, 'client-info-edit-state.js'));
  State.setMounted({
    UUID: 'client-1',
    Client: { UUID: 'client-1', Online: true },
    Integrated: false,
    Fog: { Available: false, LinkedID: null, TaskTypes: [] },
  });
  State.setEditing(true);
  await Actions.RenderActions();

  const Button = (Title) => Html.split('<button').find((Part) => Part.includes(Title));
  assert.match(Button('Install Drivers'), /^[^>]*\bdisabled\b/);
  assert.ok(Button('Install Drivers').includes(REASON));
  assert.doesNotMatch(Button('Start Show'), /^[^>]*\bdisabled\b/);
});
