// A list of numbers with an entry that cannot be read is refused as a whole.
const test = require('node:test');
const assert = require('node:assert/strict');

test('a LivePremier memory is not loaded on part of a screen list that cannot all be read', () => {
  const { Manager } = require('../dist/Modules/MonitoringMethods');
  const Read = (Screens) =>
    Manager.NormalizeActionParams('analogway-livepremier', 'memory.program', {
      Memory: '5',
      Screens,
    });
  assert.throws(() => Read(['S2', '3']), /Screens must be numbers/);
  assert.throws(() => Read('S2'), /Screens must be numbers/);
  assert.deepEqual(Read(['2', '3']).Screens, ['2', '3']);
  // No screen at all is screen 1.
  for (const None of [undefined, null, '']) assert.deepEqual(Read(None).Screens, ['1']);
});
