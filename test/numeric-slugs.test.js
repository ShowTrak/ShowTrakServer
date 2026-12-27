// A slug that is itself a number, against the ID of another group.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadOSC } = require('../test-support/osc-harness');

test('a group whose slug is a number is not mistaken for another group ID', async () => {
  const groups = [
    { GroupID: 1, Title: '2', Slug: '2' },
    { GroupID: 2, Title: 'Other', Slug: 'other' },
  ];
  const { OSC, broadcastEvents } = loadOSC({
    '../GroupManager': {
      Manager: {
        Get: async (id) => [null, groups.find((g) => g.GroupID === Number(id)) || null],
        GetBySlug: async (s) => groups.find((g) => g.Slug === s) || null,
      },
    },
  });
  const R = OSC.GetRoutes().find((r) => r.Path === '/API/Group/:Slug/RunScript/:ScriptID');
  await R.Callback({ Slug: '2', ScriptID: 'script1' }, { IP: null, Args: [] });
  const bulk = broadcastEvents.find((e) => e[0] === 'OSCBulkAction');
  assert.deepEqual(bulk[2], ['a', 'b'], 'ran on the group with slug 2 (clients a and b)');
});
