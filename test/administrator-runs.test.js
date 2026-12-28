const test = require('node:test');
const assert = require('node:assert/strict');

const { KEY_A, KEY_B, settle, setup } = require('../test-support/client-namespace-harness');

// A run as administrator and a second connection under the same client ID that
// is not the client proven (see client-namespace-proven.test.js). Such a run is
// only sent to the proven connections (server-manager.test.js). But the requests
// of every client are listed over HTTP, so the other connection can know the
// run's ID all the same: what it says about the run is not heard, and its word
// that the client has started anew does not end it.

const ROW = { Status: 'Pending', Dispatched: true, Client: { UUID: 'client-1' } };

function runs() {
  const Calls = [];
  const Rows = {
    'run-admin': { ...ROW, RequestID: 'run-admin', Script: { ID: 'a', Name: 'a', Elevated: true } },
    'run-plain': { ...ROW, RequestID: 'run-plain', Script: { ID: 'p', Name: 'p' } },
  };
  const record =
    (Name) =>
    async (...Args) =>
      void Calls.push([Name, Args[0]]);
  return {
    Calls,
    Rows,
    Manager: {
      GetExecution: async (RequestID) => Rows[RequestID] || null,
      GetAllExecutions: async () => Object.values(Rows),
      Complete: record('Complete'),
      UpdateProgress: record('UpdateProgress'),
      AppendOutput: (RequestID) => Calls.push(['AppendOutput', RequestID]),
      FailInterrupted: record('FailInterrupted'),
      GetUnanswered: () => [],
      ForgetLostDeployment: async () => {},
    },
  };
}

/** Everything a client can say about a request it was sent. */
async function answer(socket, RequestID) {
  await socket.trigger(
    'ScriptExecutionOutput',
    RequestID,
    [{ Stream: 'stdout', Text: 'x' }],
    false
  );
  await socket.trigger('ScriptExecutionProgress', RequestID, 50, 'Running');
  await socket.trigger('ScriptExecutionResponse', RequestID, null);
  await socket.trigger('IntegratedEventFeedback', RequestID, 'Nearly there');
  await socket.trigger('IntegratedEventResponse', RequestID, null);
  await settle();
}

const HEARD = (RequestID) => [
  ['AppendOutput', RequestID],
  ['UpdateProgress', RequestID],
  ['Complete', RequestID],
  ['UpdateProgress', RequestID],
  ['Complete', RequestID],
];

test('what a connection that is not the client proven says about a run as administrator is not heard', async () => {
  for (const mode of ['Preferred', 'Off']) {
    // Another machine with a key of its own, and one that does not encrypt.
    for (const options of [{ encrypted: true, key: KEY_B }, { encrypted: false }]) {
      const Runs = runs();
      const H = await setup({ mode, keys: { 'client-1': KEY_A }, executions: Runs.Manager });
      const Client = await H.connect({ encrypted: true, key: KEY_A });
      const Other = await H.connect(options);
      assert.equal(Other.Proven, false);

      await answer(Other, 'run-admin');
      assert.deepEqual(Runs.Calls, [], mode);

      // The client proven is heard, as ever.
      await answer(Client, 'run-admin');
      assert.deepEqual(Runs.Calls, HEARD('run-admin'), mode);
    }
  }
});

test('about an ordinary run it is heard as before, and so is a client that does not encrypt at all', async () => {
  const Runs = runs();
  const H = await setup({ keys: { 'client-1': KEY_A }, executions: Runs.Manager });
  const Other = await H.connect({ encrypted: true, key: KEY_B });
  await answer(Other, 'run-admin');
  await answer(Other, 'run-plain');
  assert.deepEqual(Runs.Calls, HEARD('run-plain'));

  // A client with no key on record that does not encrypt: an older one, or any
  // with Client Encryption off.
  const Plain = runs();
  const Off = await setup({ mode: 'Off', executions: Plain.Manager });
  const Old = await Off.connect();
  await answer(Old, 'run-admin');
  await answer(Old, 'run-plain');
  assert.deepEqual(Plain.Calls, HEARD('run-plain'));
});

test('a run that waits its turn is no more its to answer than one that was sent', async () => {
  const Runs = runs();
  Runs.Rows['run-admin'].Dispatched = false;
  const H = await setup({ keys: { 'client-1': KEY_A }, executions: Runs.Manager });
  await answer(await H.connect({ encrypted: true, key: KEY_B }), 'run-admin');
  assert.deepEqual(Runs.Calls, []);
});

test('nor is it heard when the run cannot be looked up', async () => {
  const Runs = runs();
  Runs.Manager.GetExecution = async () => {
    throw new Error('not now');
  };
  const H = await setup({ keys: { 'client-1': KEY_A }, executions: Runs.Manager });
  const Other = await H.connect({ encrypted: true, key: KEY_B });
  await answer(Other, 'run-plain');
  assert.deepEqual(Runs.Calls, []);
});

test('its word that the client has started anew does not end a run as administrator', async () => {
  const Runs = runs();
  const H = await setup({ keys: { 'client-1': KEY_A }, executions: Runs.Manager });
  const Client = await H.connect({ encrypted: true, key: KEY_A, issued: 1000 });
  const Other = await H.connect({ encrypted: true, key: KEY_B, issued: 5000 });

  // A client asks for its launch configuration once, when its program starts:
  // what an earlier run of it was sent is then taken to have been interrupted.
  await Other.trigger('GetLaunchConfig', () => {});
  assert.deepEqual(Runs.Calls, []);

  // The client proven saying so counts.
  await Client.trigger('GetLaunchConfig', () => {});
  assert.deepEqual(Runs.Calls, [['FailInterrupted', 'client-1']]);

  // With no run as administrator under way, the other connection is taken at
  // its word as before: so is every client that does not encrypt.
  Runs.Calls.length = 0;
  Runs.Rows['run-admin'].Status = 'Completed';
  await Other.trigger('GetLaunchConfig', () => {});
  assert.deepEqual(Runs.Calls, [['FailInterrupted', 'client-1']]);

  // Nor does a run as administrator on another client change that.
  Runs.Calls.length = 0;
  Runs.Rows['run-admin'].Status = 'Pending';
  Runs.Rows['run-admin'].Client = { UUID: 'client-2' };
  await Other.trigger('GetLaunchConfig', () => {});
  assert.deepEqual(Runs.Calls, [['FailInterrupted', 'client-1']]);
});
