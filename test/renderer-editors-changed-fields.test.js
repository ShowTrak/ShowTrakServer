// Editors that stay open while another window or browser changes the same item: a
// save carries only what the operator changed.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { installJQuery } = require('./helpers/renderer-stubs');
installJQuery();
const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');
const { ChangedFields } = require(path.join(APP, 'lib', 'changed-fields.js'));
const Client = require(path.join(APP, 'lib', 'client-info-edit.js'));
const Monitor = require(path.join(APP, 'lib', 'monitor-settings.js'));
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

test('a client save sends only the changed fields, one variable at a time', () => {
  const Form = {
    Slug: 'e2e-host',
    Nickname: 'host',
    GroupID: 'null',
    OfflineGraceSeconds: '',
    RunOnLaunchScriptID: 'Boot',
    RunOnLaunchDelaySeconds: '10',
    Variables: { 1: 'a', 2: 'b' },
  };
  const Original = { Slug: null, Hostname: 'host', Integrated: false };
  const Changed = (Over) =>
    Client.ChangedClientFields(
      Client.BuildClientUpdatePayload(Form, Original),
      Client.BuildClientUpdatePayload({ ...Form, ...Over }, Original)
    );
  assert.deepEqual(Changed({ GroupID: '1' }), { GroupID: 1 });
  assert.deepEqual(Changed({ Slug: 'new' }), { Slug: 'new' });
  assert.deepEqual(Changed({ Slug: '' }), {});
  assert.deepEqual(Changed({ Variables: { 1: 'a', 2: '' } }), { Variables: { 2: null } });
  assert.deepEqual(Changed({ RunOnLaunchDelaySeconds: '20' }), {
    RunOnLaunchScriptID: 'Boot',
    RunOnLaunchDelaySeconds: 20,
  });
  assert.deepEqual(Changed({ RunOnLaunchScriptID: '' }), {
    RunOnLaunchScriptID: null,
    RunOnLaunchDelaySeconds: null,
  });
});

test('a monitor settings save sends the changed setting, and the checks only for a new order', () => {
  const Target = { GroupID: 3, Slug: 'new-slug', Checks: [check(1, 'A'), check(2, 'B')] };
  const Before = { Nickname: 'Rack', Slug: 'rack', Interval: 30000, FailureThreshold: null };
  const After = { ...Before, Nickname: 'Rack 2' };
  const Changed = (Edits, Order) =>
    Monitor.ChangedMonitorSettings(
      Monitor.BuildMonitorUpdatePayload(Target, Edits, Order),
      Before,
      Edits,
      !!Order
    );
  assert.deepEqual(Changed(After, null), { Nickname: 'Rack 2' });
  const Moved = Changed(Before, [2, 1]);
  assert.deepEqual(Object.keys(Moved), ['Checks']);
  assert.deepEqual(
    Moved.Checks.map((C) => C.CheckID),
    [2, 1]
  );
});

test('fields that are one setting travel together', () => {
  const Before = { Title: 'R', TriggerTypes: ['A'], TriggerConfig: {} };
  assert.deepEqual(
    ChangedFields(Before, { ...Before, TriggerTypes: ['B'] }, [['TriggerTypes', 'TriggerConfig']]),
    { TriggerTypes: ['B'], TriggerConfig: {} }
  );
  assert.deepEqual(ChangedFields(Before, { ...Before }), {});
});
