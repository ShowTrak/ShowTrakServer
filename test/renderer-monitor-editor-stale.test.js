// The monitor editor, open while another window or browser changes the same
// monitor: a save carries only what the operator changed.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { installJQuery } = require('./helpers/renderer-stubs');
installJQuery();
const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');
const Editor = require(path.join(APP, 'monitoring-editor', 'index.js'));
const State = require(path.join(APP, 'state', 'index.js'));
const { BuildMonitorSave, SnapshotMonitorDraft } = require(
  path.join(APP, 'lib', 'monitor-save.js')
);
const check = (CheckID, Name, Over = {}) => ({
  CheckID,
  Name,
  Address: `10.0.0.${CheckID}`,
  Method: 'ping',
  Settings: { Timeout: 2000, Count: 1 },
  DegradedThresholdMs: 250,
  FailureThreshold: null,
  ...Over,
});
const draft = (Checks, Over = {}) => ({
  Nickname: 'Rack',
  Interval: 30000,
  FailureThreshold: null,
  Slug: 'rack',
  Checks,
  ...Over,
});
const names = (Save) => Save.Payload.Checks.map((Check) => [Check.CheckID, Check.Name]);

test('a check added elsewhere survives an edit to another one', () => {
  const Before = draft([check(1, 'A')]);
  const After = draft([check(1, 'A2')]);
  const Save = BuildMonitorSave(Before, After, [
    check(1, 'A', { DegradedThresholdMs: 999, Settings: { Timeout: 5000, Count: 1 } }),
    check(2, 'Added elsewhere'),
  ]);
  assert.deepEqual(names(Save), [
    [1, 'A2'],
    [2, 'Added elsewhere'],
  ]);
  assert.equal(Save.Payload.Checks[0].DegradedThresholdMs, 999, 'their threshold was undone');
  assert.equal(Save.Payload.Checks[0].Settings.Timeout, 5000, 'their setting was undone');
  assert.deepEqual(Object.keys(Save.Payload), ['Checks']);
});

test('nothing changed here sends nothing, whatever changed elsewhere', () => {
  const Before = draft([check(1, 'A')]);
  const Save = BuildMonitorSave(Before, SnapshotMonitorDraft(Before), [
    check(1, 'B'),
    check(2, 'C'),
  ]);
  assert.deepEqual(Save.Payload, {});
  assert.equal(Save.LostCheck, false);
});

test('a check deleted or moved away elsewhere is not brought back', () => {
  const Before = draft([check(1, 'A'), check(2, 'B')]);
  const Other = BuildMonitorSave(Before, draft([check(1, 'A2'), check(2, 'B')]), [check(1, 'A')]);
  assert.deepEqual(names(Other), [[1, 'A2']]);
  assert.equal(Other.LostCheck, false);
  const Edited = BuildMonitorSave(Before, draft([check(1, 'A2'), check(2, 'B')]), [check(2, 'B')]);
  assert.deepEqual(Edited.Payload, {});
  assert.equal(Edited.LostCheck, true, 'the operator must be told their edit went nowhere');
});

test('a check deleted here goes, and a new one is added after the others', () => {
  const New = { ...check(9, 'New'), CheckID: undefined };
  const Save = BuildMonitorSave(
    draft([check(1, 'A'), check(2, 'B')]),
    draft([check(2, 'B'), New]),
    [check(1, 'A'), check(2, 'B'), check(3, 'Elsewhere')]
  );
  assert.deepEqual(names(Save), [
    [2, 'B'],
    [3, 'Elsewhere'],
    [undefined, 'New'],
  ]);
  assert.deepEqual(Save.Added, [null, null, New]);
});

test('a new method takes its own settings; a method changed elsewhere keeps its settings', () => {
  const Before = draft([check(1, 'A')]);
  const Http = { Method: 'http', Settings: { Path: '/' } };
  const Mine = BuildMonitorSave(Before, draft([check(1, 'A', Http)]), [check(1, 'A')]);
  assert.deepEqual(Mine.Payload.Checks[0].Settings, { Path: '/' });
  const Theirs = BuildMonitorSave(
    Before,
    draft([check(1, 'A', { Settings: { Timeout: 100, Count: 1 } })]),
    [check(1, 'A', Http)]
  );
  assert.deepEqual(Theirs.Payload, {});
});
function open(Checks, Over = {}) {
  const S = {
    TargetID: 1,
    GroupID: null,
    OriginalSlug: 'rack',
    View: 'check',
    EditingIndex: 0,
    saveTimer: null,
    saving: false,
    pendingSave: false,
    ...draft(Checks),
    ...Over,
  };
  S.Baseline = SnapshotMonitorDraft(S);
  State.setMonitoringEditorState(S);
  return S;
}
// A server holding `Live`, whose update waits until it is released.
function server(Live) {
  const Calls = [];
  State.setMonitoringMethodsCache([{ ID: 'ping', Name: 'Ping' }]);
  globalThis.window = globalThis.window || {};
  let NextID = 100;
  window.API = {
    GetMonitoringTarget: async () => ({ TargetID: 1, Checks: Live }),
    UpdateMonitoringTarget: (ID, Payload) =>
      new Promise((Resolve) => {
        Calls.push({
          Payload,
          Release: () =>
            Resolve([
              null,
              {
                Checks: (Payload.Checks || Live).map((C) => ({
                  ...C,
                  CheckID: C.CheckID ?? NextID++,
                })),
              },
            ]),
        });
      }),
  };
  return Calls;
}
const tick = () => new Promise((Resolve) => setImmediate(Resolve));

test('deleting a check while a save is in flight keeps every other one on its own id', async () => {
  const S = open([check(11, 'A'), check(12, 'B'), check(13, 'C')]);
  const Calls = server([check(11, 'A'), check(12, 'B'), check(13, 'C')]);
  S.Checks[1].Name = 'B2';
  const Saving = Editor.PerformMonitoringAutoSave();
  await tick();
  S.Checks.splice(0, 1);
  Calls[0].Release();
  await Saving;
  assert.deepEqual(
    S.Checks.map((C) => [C.Name, C.CheckID]),
    [
      ['B2', 12],
      ['C', 13],
    ]
  );
  const Again = Editor.PerformMonitoringAutoSave();
  await tick();
  assert.deepEqual(
    Calls[1].Payload.Checks.map((C) => C.CheckID),
    [12, 13],
    'the deletion is still to be saved'
  );
  Calls[1].Release();
  await Again;
});

test('a save that lands after another monitor was opened does not touch it', async () => {
  const First = open([check(11, 'A')]);
  const Calls = server([check(11, 'A')]);
  First.Checks.push({ ...check(0, 'New'), CheckID: undefined });
  const Saving = Editor.PerformMonitoringAutoSave();
  await tick();
  const Second = open([check(21, 'Z')], { TargetID: 2 });
  Calls[0].Release();
  await Saving;
  assert.equal(Second.Checks[0].CheckID, 21);
  assert.equal(First.Checks[1].CheckID, 100, 'a new check gets its id on its own monitor');
});

test('typing during a save is picked up by the next one', async () => {
  const S = open([check(11, 'A')]);
  const Calls = server([check(11, 'A')]);
  S.Checks[0].Name = 'AB';
  const Saving = Editor.PerformMonitoringAutoSave();
  await tick();
  S.Checks[0].Name = 'ABC';
  Calls[0].Release();
  await Saving;
  const Again = Editor.PerformMonitoringAutoSave();
  await tick();
  assert.equal(Calls[1].Payload.Checks[0].Name, 'ABC');
  Calls[1].Release();
  await Again;
});
