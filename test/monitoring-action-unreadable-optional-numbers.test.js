// The second and third numbers of an action count as much as the first.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const methodPath = (n) => path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', n);
const quiet = () => {
  const L = new Proxy({}, { get: (_t, k) => (k === 'child' ? () => L : () => {}) });
  return { CreateLogger: () => L };
};
const registry = () => loadWithMocks(methodPath('index.js'), { '../Logger': quiet() }).Manager;

test('DS100: an unreadable minor scene number is refused, not recalled as .00', () => {
  const M = registry();
  let P;
  try {
    P = M.NormalizeActionParams('dbaudio-ds100', 'scene.recall', { Major: '5', Minor: '2a' });
  } catch {
    return; // refused
  }
  const D = require(methodPath('dbaudio-ds100.js')).DescribeAction('scene.recall', P);
  assert.equal(D, null, `would recall: ${D}`);
});

test('Q-SYS: an unreadable ramp is refused, not loaded at once', () => {
  let P;
  try {
    P = registry().NormalizeActionParams('qsys-core', 'snapshot.load', {
      Bank: 'Main',
      Snapshot: '2',
      Ramp: '5s',
    });
  } catch {
    return; // refused
  }
  assert.notEqual(P.Ramp, 0, 'a 5 second ramp became an instant load');
});
