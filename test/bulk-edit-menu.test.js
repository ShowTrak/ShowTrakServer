// "Edit N Targets" in the right-click menu: in Edit mode, for more than one thing.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { installJQuery } = require('./helpers/renderer-stubs');
installJQuery();
global.window = { API: { GetSettings: async () => [] } };
global.document = global.document || { addEventListener() {}, querySelectorAll: () => [] };

const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');
const State = require(path.join(APP, 'state', 'index.js'));
const { BuildContextMenuOptions } = require(path.join(APP, 'context-menu-options.js'));

const dummy = (UUID) => ({ UUID, Nickname: UUID, GroupID: null, Interval: 30000 });

async function titles(Selection) {
  const Options = await BuildContextMenuOptions(Selection);
  return Options.filter((Option) => Option.Type === 'Action').map((Option) => Option.Title);
}

test('several targets can be edited together, in Edit mode only', async () => {
  State.setDummyClients([dummy('d1'), dummy('d2')]);
  State.setAppMode('EDIT');
  const Both = ['dummy:d1', 'dummy:d2'];
  assert.ok((await titles(Both)).includes('Edit 2 Targets'));
  assert.ok(!(await titles(['dummy:d1'])).some((Title) => Title.startsWith('Edit ')));
  State.setAppMode('SHOW');
  assert.ok(!(await titles(Both)).some((Title) => Title.startsWith('Edit ')));
});
