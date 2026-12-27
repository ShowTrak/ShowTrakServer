// The script registrar's execution channels (src/main/registrars/scripts.ts):
// dispatching scripts and integrated events, retrying failed executions, the
// execution output and the bulk script commands. Split out of
// main-registrar-scripts.test.js; the shared setup is in
// test-support/script-registrar-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const {
  ScriptsDir,
  state,
  serverMgr,
  execMgr,
  restore,
  GetHandler,
  reset,
} = require('../test-support/script-registrar-harness');

test.after(() => fs.rmSync(ScriptsDir, { recursive: true, force: true }));
test.after(() => restore());
test.beforeEach(reset);

// --- Execution dispatch -----------------------------------------------------

test('ExecuteScript validates the script, targets and reset flag', async () => {
  assert.deepEqual(
    await GetHandler('ExecuteScript')(null, 'my-script', ['uuid-a', 'uuid-b'], true),
    [null, true]
  );
  assert.deepEqual(serverMgr.__callsTo('ExecuteScripts')[0].args, [
    'my-script',
    ['uuid-a', 'uuid-b'],
    true,
  ]);
});

test('ExecuteScript rejects bad input before dispatching anything', async () => {
  const Handler = GetHandler('ExecuteScript');

  const [ScriptErr] = await Handler(null, '', ['uuid-a'], true);
  assert.equal(typeof ScriptErr, 'string');

  const [TargetErr] = await Handler(null, 'my-script', [''], true);
  assert.equal(typeof TargetErr, 'string');

  const [FlagErr] = await Handler(null, 'my-script', ['uuid-a'], 'maybe');
  assert.equal(typeof FlagErr, 'string');

  assert.equal(serverMgr.__callsTo('ExecuteScripts').length, 0);
});

test('ExecuteScript refuses to dispatch with no targets', async () => {
  // The `Targets || []` in the handler only normalizes null into an array for
  // the validator, which then rejects it, because running a script against
  // zero clients is a no-op the operator almost certainly did not intend.
  const Handler = GetHandler('ExecuteScript');
  for (const Empty of [null, undefined, []]) {
    const [Err, Data] = await Handler(null, 'my-script', Empty, false);
    assert.match(Err, /cannot be empty/i, `expected rejection for ${JSON.stringify(Empty)}`);
    assert.equal(Data, null);
  }
  assert.equal(serverMgr.__callsTo('ExecuteScripts').length, 0);
});

test('TriggerIntegratedEvent validates the event id and targets', async () => {
  const Handler = GetHandler('TriggerIntegratedEvent');
  assert.deepEqual(await Handler(null, 'event-1', ['uuid-a']), [null, true]);
  assert.deepEqual(serverMgr.__callsTo('TriggerIntegratedEvent')[0].args, ['event-1', ['uuid-a']]);

  serverMgr.__calls.length = 0;
  const [Err] = await Handler(null, '', ['uuid-a']);
  assert.equal(typeof Err, 'string');
  assert.equal(serverMgr.__callsTo('TriggerIntegratedEvent').length, 0);
});

test('Scripts:ClearSettledExecutions clears only settled rows', async () => {
  assert.deepEqual(await GetHandler('Scripts:ClearSettledExecutions')(null), [null, true]);
  assert.equal(execMgr.__callsTo('ClearSettled').length, 1);
});

// --- Retrying failed executions ----------------------------------------------

const RID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const Failed = (n, UUID, Script, Internal = false) => ({
  RequestID: RID(n),
  Internal,
  Status: 'Failed',
  Client: { UUID },
  Script,
});

test('Scripts:RetryExecutions re-runs failed scripts and events, replacing their rows', async () => {
  state.executions = {
    [RID(1)]: Failed(1, 'uuid-a', { ID: 'my-script', Name: 'My Script' }),
    [RID(2)]: Failed(2, 'uuid-b', { ID: 'my-script', Name: 'My Script' }),
    [RID(3)]: Failed(
      3,
      'uuid-c',
      { ID: 'Integrated Event: power-on', Name: 'Integrated Event: power-on' },
      true
    ),
    // Not retryable: a bulk action and a row that did not fail.
    [RID(4)]: Failed(4, 'uuid-d', { ID: 'Restart', Name: 'Restart' }, true),
    [RID(5)]: {
      ...Failed(5, 'uuid-e', { ID: 'my-script', Name: 'My Script' }),
      Status: 'Completed',
    },
  };
  const Result = await GetHandler('Scripts:RetryExecutions')(null, [1, 2, 3, 4, 5].map(RID));
  assert.deepEqual(Result, [null, { Retried: 3 }]);
  // Only the retryable failures' rows are dropped...
  assert.deepEqual(execMgr.__callsTo('RemoveSettled')[0].args, [[RID(1), RID(2), RID(3)]]);
  // ...and each action is re-dispatched once, without resetting the panel.
  assert.deepEqual(serverMgr.__callsTo('ExecuteScripts')[0].args, [
    'my-script',
    ['uuid-a', 'uuid-b'],
    false,
  ]);
  assert.deepEqual(serverMgr.__callsTo('TriggerIntegratedEvent')[0].args, ['power-on', ['uuid-c']]);
});

test('Scripts:RetryExecutions leaves a failure alone when its script was deleted', async () => {
  state.script = null;
  state.executions = { [RID(1)]: Failed(1, 'uuid-a', { ID: 'gone', Name: 'Gone' }) };
  assert.deepEqual(await GetHandler('Scripts:RetryExecutions')(null, [RID(1)]), [
    null,
    { Retried: 0 },
  ]);
  assert.deepEqual(execMgr.__callsTo('RemoveSettled')[0].args, [[]]);
  assert.equal(serverMgr.__callsTo('ExecuteScripts').length, 0);
});

test('Scripts:RetryExecutions validates the request ids', async () => {
  const Handler = GetHandler('Scripts:RetryExecutions');
  for (const Bad of [[], [''], 'not-a-list', null]) {
    const [Err] = await Handler(null, Bad);
    assert.equal(typeof Err, 'string', JSON.stringify(Bad));
  }
  assert.equal(execMgr.__callsTo('RemoveSettled').length, 0);
});

test('Scripts:RetryExecutions ignores ids it does not know', async () => {
  assert.deepEqual(await GetHandler('Scripts:RetryExecutions')(null, ['unknown-request']), [
    null,
    { Retried: 0 },
  ]);
  assert.equal(serverMgr.__callsTo('ExecuteScripts').length, 0);
});

test('Scripts:GetExecutionOutput returns the history after a Seq, or says it is gone', async () => {
  const Handler = GetHandler('Scripts:GetExecutionOutput');
  state.executions = { [RID(1)]: Failed(1, 'uuid-a', { ID: 'my-script' }) };
  const [Err, View] = await Handler(null, RID(1), 7);
  assert.equal(Err, null);
  assert.equal(View.RequestID, RID(1));
  assert.deepEqual(execMgr.__callsTo('GetOutput')[0].args, [RID(1), 7]);
  // A junk AfterSeq reads from the start rather than failing.
  await Handler(null, RID(1), 'junk');
  assert.deepEqual(execMgr.__callsTo('GetOutput')[1].args, [RID(1), 0]);
  const [GoneErr, Gone] = await Handler(null, RID(9), 0);
  assert.equal(typeof GoneErr, 'string');
  assert.equal(Gone, null);
  const [BadErr] = await Handler(null, '', 0);
  assert.equal(typeof BadErr, 'string');
});

test('DeleteScripts and UpdateScripts validate their target lists', async () => {
  assert.equal(await GetHandler('DeleteScripts')(null, ['uuid-a']), undefined);
  assert.deepEqual(serverMgr.__callsTo('ExecuteBulkRequest')[0].args, [
    'DeleteScripts',
    ['uuid-a'],
    'Delete Scripts',
  ]);

  const [Err] = await GetHandler('DeleteScripts')(null, ['']);
  assert.equal(typeof Err, 'string');

  assert.deepEqual(await GetHandler('UpdateScripts')(null, ['uuid-a']), [null, true]);
  const [UpdateErr] = await GetHandler('UpdateScripts')(null, ['']);
  assert.equal(typeof UpdateErr, 'string');
});

test('Scripts:RetryExecutions runs a failure once when it is asked for twice at the same moment', async () => {
  state.executions = { [RID(1)]: Failed(1, 'uuid-a', { ID: 'my-script', Name: 'My Script' }) };
  const Retry = GetHandler('Scripts:RetryExecutions');
  const Results = await Promise.all([Retry(null, [RID(1)]), Retry(null, [RID(1)])]);
  assert.deepEqual(Results, [
    [null, { Retried: 1 }],
    [null, { Retried: 0 }],
  ]);
  assert.equal(serverMgr.__callsTo('ExecuteScripts').length, 1);
});
