const test = require('node:test');
const assert = require('node:assert/strict');

// The monitoring switches in the client window follow the mode (monitoring-lock.ts).
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).

function control(disabled = false) {
  const Attributes = new Set();
  return {
    disabled,
    setAttribute: (Name) => Attributes.add(Name),
    hasAttribute: (Name) => Attributes.has(Name),
    removeAttribute: (Name) => Attributes.delete(Name),
  };
}

test('monitoring switches are greyed out in Show mode and come back in Edit mode', () => {
  const Switch = control();
  // One that is disabled for a reason of its own (a reading that is not offered).
  const Unavailable = control(true);
  global.document = {
    getElementById: () => ({ querySelectorAll: () => [Switch, Unavailable] }),
  };
  global.$ = () => ({});
  global.window = {};
  const State = require('../dist-test/UI/js/app/state');
  const { ApplyMonitoringLock } = require('../dist-test/UI/js/app/monitoring-lock.js');

  State.setAppMode('SHOW');
  ApplyMonitoringLock();
  assert.deepEqual([Switch.disabled, Unavailable.disabled], [true, true]);

  State.setAppMode('EDIT');
  ApplyMonitoringLock();
  assert.deepEqual([Switch.disabled, Unavailable.disabled], [false, true]);
});
