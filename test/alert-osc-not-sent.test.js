// An OSC alert that cannot be sent.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const quiet = () => {
  const L = new Proxy({}, { get: (_t, k) => (k === 'child' ? () => L : () => {}) });
  return { CreateLogger: () => L };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => 'NEVER SETTLED')]);
const actions = () =>
  loadWithMocks(dist('AlertActions', 'index.js'), {
    '../Logger': quiet(),
    '../Broadcast': { Manager: { emit: () => {} } },
    '../AudioAssetManager': { Manager: {} },
  }).Manager;
const ctx = { TriggerType: 'CLIENT_OFFLINE', EntityType: 'client', EntityName: 'x' };

test('an OSC alert that could not be sent is not recorded as sent', async () => {
  const R = await within(
    actions().Execute(
      {
        Type: 'osc-trigger',
        Settings: { TargetIP: 'no-such-host.invalid', Port: 9, Message: '/x' },
      },
      ctx
    ),
    10000
  );
  assert.equal(R.Success, false, JSON.stringify(R));
});
