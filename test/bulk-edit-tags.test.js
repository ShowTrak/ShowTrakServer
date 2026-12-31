// Tags in a bulk edit: how many of the selected things carry one, and what
// putting it on or taking it off does to the tag's scope.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CycleTag,
  NextTagScope,
  SummariseTag,
} = require('../dist-test/UI/js/app/lib/bulk-edit-tags');

const entity = (ScopedID, GroupID = null) => ({ ScopedID, GroupID });
const tag = (Scope = {}, TagID = 1) => ({
  TagID,
  Slug: 'video',
  Scope: { Workspace: false, Groups: [], Clients: [], Tags: [], ...Scope },
});
const THREE = [entity('a', 1), entity('monitor:2'), entity('kiosk-uuid')];

const round = (Tag, Entities) => {
  const Draft = new Map();
  const Seen = [];
  do {
    CycleTag(Tag, Entities, [Tag], Draft);
    Seen.push(SummariseTag(Tag, Entities, [Tag], Draft).State);
  } while (Draft.size && Seen.length < 5);
  return Seen;
};

test('a tag says how many carry it', () => {
  const Tag = tag({ Clients: ['a', 'someone-else'] });
  assert.deepEqual(SummariseTag(Tag, THREE, [Tag], new Map()), {
    State: 'some',
    Count: 1,
    Total: 3,
    Locked: false,
  });
});

test('pressing it goes round and ends where it began', () => {
  assert.deepEqual(round(tag({ Clients: ['a'] }), THREE), ['on', 'off', 'some']);
  assert.deepEqual(round(tag(), THREE), ['on', 'off']);
  assert.deepEqual(round(tag({ Clients: THREE.map((E) => E.ScopedID) }), THREE), ['off', 'on']);
});

test('putting it on adds who is missing and keeps everyone else', () => {
  const Tag = tag({ Clients: ['someone-else', 'a'], Groups: [9] });
  assert.deepEqual(NextTagScope(Tag, THREE, [Tag], true), {
    Workspace: false,
    Groups: [9],
    Clients: ['someone-else', 'a', 'monitor:2', 'kiosk-uuid'],
    Tags: [],
  });
});

test('taking it off removes the selected ones only', () => {
  const Tag = tag({ Clients: ['someone-else', 'a', 'monitor:2'] });
  assert.deepEqual(NextTagScope(Tag, THREE, [Tag], false).Clients, ['someone-else']);
});

test('what is so already needs no request', () => {
  const All = tag({ Clients: THREE.map((E) => E.ScopedID) });
  assert.equal(NextTagScope(All, THREE, [All], true), null);
  assert.equal(NextTagScope(tag(), THREE, [tag()], false), null);
});

test('a tag that comes with the group is not taken off, nor added a second time', () => {
  const Tag = tag({ Groups: [1], Clients: ['monitor:2'] });
  assert.equal(SummariseTag(Tag, THREE, [Tag], new Map()).Count, 2);
  assert.equal(SummariseTag(Tag, THREE, [Tag], new Map([[1, false]])).Count, 1);
  assert.deepEqual(NextTagScope(Tag, THREE, [Tag], true).Clients, ['monitor:2', 'kiosk-uuid']);
  assert.deepEqual(NextTagScope(Tag, THREE, [Tag], false).Clients, []);
  const Everyone = tag({ Workspace: true });
  assert.equal(SummariseTag(Everyone, THREE, [Everyone], new Map()).Locked, true);
});
