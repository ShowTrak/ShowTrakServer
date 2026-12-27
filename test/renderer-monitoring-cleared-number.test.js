// A number field of a check that was emptied.
const test = require('node:test');
const assert = require('node:assert/strict');
const field = (key, value) => {
  const attrs = { 'data-key': key, 'data-type': 'number' };
  return { attr: (name) => attrs[name], val: () => value };
};
let fields = [];
globalThis.$ = (arg) =>
  typeof arg === 'string'
    ? { find: () => ({ each: (fn) => fields.forEach((f) => fn.call(f)) }) }
    : arg;
const Fields = require('../dist-test/UI/js/app/monitoring-editor/method-fields.js');
const { NormalizeFields } = require('../dist/Modules/MonitoringMethods/_registry-fields.js');
const Nut = require('../dist/Modules/MonitoringMethods/nut-ups.js');

test('a cleared threshold goes back to its default instead of becoming 0', () => {
  fields = [field('MinCharge', ''), field('MaxTemperature', ''), field('MaxLoad', '80')];
  const sent = Fields.CollectMonitoringCheckDynamicSettings('#host');
  const method = Nut.default || Nut.Method || Nut;
  const saved = NormalizeFields(method.Settings, sent);
  assert.equal(saved.MinCharge, 50);
  assert.equal(saved.MaxTemperature, 45);
  assert.equal(saved.MaxLoad, 80);
});
