const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

function load(mocks) {
  return loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ScriptExecutionManager', 'index.js'),
    mocks
  );
}

const noopLogger = { CreateLogger: () => ({ error: () => {}, warn: () => {}, log: () => {} }) };

// Test cleanup: settle anything still pending (disarming its timeout watchdog)
// and then drop every settled row, so no timer outlives the test.
async function DrainAll(Manager) {
  for (const Execution of await Manager.GetAllExecutions()) {
    if (Execution.Status === 'Pending') await Manager.Complete(Execution.RequestID, null);
  }
  await Manager.ClearSettled();
}

function baseMocks(overrides = {}) {
  let counter = 0;
  return {
    '../Logger': noopLogger,
    '../ScriptManager': {
      Manager: {
        GetScripts: async () => [],
        Get: async (id) => ({
          ID: id,
          Name: id,
          Timeout: 5000,
          Platforms: { Windows: 'windows.bat', macOS: '', Linux: '' },
          CompatiblePlatforms: ['Windows'],
        }),
      },
    },
    '../ClientManager': {
      Manager: {
        Get: async (uuid) => [null, { UUID: uuid, OperatingSystem: 'Windows', Online: true }],
      },
    },
    // `on` as well as `emit`: the manager listens for clients that go away.
    '../Broadcast': { Manager: { on: () => {}, emit: () => {} } },
    '../UUID': { Manager: { Generate: () => `req-${++counter}` } },
    ...overrides,
  };
}

test("ScriptExecutionManager appends and runs each client's scripts sequentially", async () => {
  const emitted = [];
  const dispatched = [];
  const mocks = baseMocks({
    '../Broadcast': {
      Manager: { on: () => {}, emit: (event, data) => emitted.push({ event, data }) },
    },
  });
  const { Manager, SetDispatchHandler } = load(mocks);
  // The manager dispatches the next script for an idle client through this seam.
  SetDispatchHandler((uuid, requestId, scriptId) => dispatched.push({ uuid, requestId, scriptId }));

  assert.deepEqual(await Manager.GetAllExecutions(), []);

  const firstId = await Manager.AddToQueue('uuid-1', 'script-a');
  assert.ok(firstId);
  let all = await Manager.GetAllExecutions();
  assert.equal(all.length, 1);
  assert.equal(all[0].Status, 'Pending');
  assert.equal(all[0].Client.UUID, 'uuid-1');
  // The client was idle, so script-a dispatched immediately.
  assert.deepEqual(
    dispatched.map((d) => d.scriptId),
    ['script-a']
  );

  // Re-queuing the SAME client APPENDS a second row that waits its turn; it is
  // not dispatched while script-a is still running.
  const secondId = await Manager.AddToQueue('uuid-1', 'script-b');
  all = await Manager.GetAllExecutions();
  assert.equal(all.length, 2);
  assert.equal(all[1].RequestID, secondId);
  assert.deepEqual(
    dispatched.map((d) => d.scriptId),
    ['script-a']
  );

  // Completing script-a records its duration and frees the client to dispatch
  // the next queued script (script-b).
  await Manager.Complete(firstId, null);
  all = await Manager.GetAllExecutions();
  const completedFirst = all.find((e) => e.RequestID === firstId);
  assert.equal(completedFirst.Status, 'Completed');
  assert.equal(typeof completedFirst.Timer.Duration, 'number');
  assert.deepEqual(
    dispatched.map((d) => d.scriptId),
    ['script-a', 'script-b']
  );
  await Manager.Complete(secondId, null);

  // A different client runs in parallel; error completion marks failure.
  const thirdId = await Manager.AddToQueue('uuid-2', 'script-c');
  await Manager.Complete(thirdId, new Error('script blew up'));
  all = await Manager.GetAllExecutions();
  const failed = all.find((e) => e.RequestID === thirdId);
  assert.equal(failed.Status, 'Failed');
  assert.match(failed.Error, /blew up/);

  // With everything settled, ClearSettled empties the list and notifies the UI.
  await Manager.ClearSettled();
  assert.deepEqual(await Manager.GetAllExecutions(), []);
  assert.ok(emitted.some((e) => e.event === 'ScriptExecutionUpdated'));
});

test('ScriptExecutionManager ClearSettled preserves queued and running executions', async () => {
  const { Manager, SetDispatchHandler } = load(baseMocks());
  SetDispatchHandler(() => {});

  const runningId = await Manager.AddToQueue('uuid-1', 'script-a'); // dispatched, running
  const queuedId = await Manager.AddToQueue('uuid-1', 'script-b'); // waiting its turn
  const doneId = await Manager.AddToQueue('uuid-2', 'script-c');
  await Manager.Complete(doneId, null); // settled

  await Manager.ClearSettled();
  const remaining = await Manager.GetAllExecutions();
  const ids = remaining.map((e) => e.RequestID).sort();
  assert.deepEqual(ids, [runningId, queuedId].sort());
});

test('ScriptExecutionManager fails a queued script if its client goes offline before its turn', async () => {
  const dispatched = [];
  const { Manager, SetDispatchHandler } = load(baseMocks());
  SetDispatchHandler((uuid, requestId, scriptId) => dispatched.push({ uuid, requestId, scriptId }));

  const runningId = await Manager.AddToQueue('uuid-1', 'script-a'); // dispatched, running
  const queuedId = await Manager.AddToQueue('uuid-1', 'script-b'); // waiting its turn
  // Only script-a has been dispatched so far.
  assert.deepEqual(
    dispatched.map((d) => d.scriptId),
    ['script-a']
  );

  // The client disconnects while script-b waits. The stored Client is the live
  // instance the manager captured at enqueue, so flipping Online here mirrors
  // ClientManager marking the client offline mid-session.
  const all = await Manager.GetAllExecutions();
  const queued = all.find((e) => e.RequestID === queuedId);
  queued.Client.Online = false;

  // script-a finishes and frees the client. PumpClient must NOT dispatch script-b
  // into the void; it should fail it as offline and leave the client idle.
  await Manager.Complete(runningId, null);

  const settled = (await Manager.GetAllExecutions()).find((e) => e.RequestID === queuedId);
  assert.equal(settled.Status, 'Failed');
  assert.match(settled.Error, /offline/i);
  assert.deepEqual(
    dispatched.map((d) => d.scriptId),
    ['script-a'] // script-b was never dispatched
  );
});

test('ScriptExecutionManager ignores unknown scripts and clients', async () => {
  const { Manager } = load(
    baseMocks({
      '../ScriptManager': { Manager: { Get: async () => null } },
    })
  );
  const result = await Manager.AddToQueue('uuid-1', 'missing-script');
  assert.equal(result, undefined);
  assert.deepEqual(await Manager.GetAllExecutions(), []);

  const { Manager: Manager2 } = load(
    baseMocks({
      '../ClientManager': { Manager: { Get: async () => ['not found', null] } },
    })
  );
  assert.equal(await Manager2.AddToQueue('uuid-x', 'script-a'), undefined);
});

test('ScriptExecutionManager enqueues internal tasks', async () => {
  const { Manager } = load(baseMocks());
  const id = await Manager.AddInternalTaskToQueue('uuid-9', 'WakeOnLAN');
  assert.ok(id);
  const all = await Manager.GetAllExecutions();
  const task = all.find((e) => e.RequestID === id);
  assert.equal(task.Internal, true);
  assert.equal(task.Script.Name, 'WakeOnLAN');

  // Internal task for an unknown client is ignored.
  const { Manager: Manager2 } = load(
    baseMocks({ '../ClientManager': { Manager: { Get: async () => ['nope', null] } } })
  );
  assert.equal(await Manager2.AddInternalTaskToQueue('uuid-x', 'WOL'), undefined);
});

test('ScriptExecutionManager times out pending executions', async () => {
  const emitted = [];
  const { Manager } = load(
    baseMocks({
      '../Broadcast': {
        Manager: { on: () => {}, emit: (event, data) => emitted.push({ event, data }) },
      },
      '../ScriptManager': {
        Manager: {
          Get: async (id) => ({
            ID: id,
            Name: id,
            Timeout: 20,
            Platforms: { Windows: 'windows.bat', macOS: '', Linux: '' },
            CompatiblePlatforms: ['Windows'],
          }),
        },
      },
    })
  );

  const id = await Manager.AddToQueue('uuid-timeout', 'slow-script');
  await new Promise((r) => setTimeout(r, 60));
  const all = await Manager.GetAllExecutions();
  const entry = all.find((e) => e.RequestID === id);
  assert.equal(entry.Status, 'Failed');
  assert.match(entry.Error, /timed out/i);
});

test('ScriptExecutionManager fails early when no script exists for client OS', async () => {
  const { Manager } = load(
    baseMocks({
      '../ClientManager': {
        Manager: {
          Get: async (uuid) => [null, { UUID: uuid, OperatingSystem: 'macOS', Online: true }],
        },
      },
      '../ScriptManager': {
        Manager: {
          Get: async (id) => ({
            ID: id,
            Name: id,
            Timeout: 5000,
            Platforms: { Windows: 'windows.bat', macOS: '', Linux: '' },
            CompatiblePlatforms: ['Windows'],
          }),
        },
      },
    })
  );

  const id = await Manager.AddToQueue('uuid-macos', 'script-windows-only');
  assert.ok(id);
  const all = await Manager.GetAllExecutions();
  const entry = all.find((e) => e.RequestID === id);
  assert.equal(entry.Status, 'Failed');
  assert.match(entry.Error, /(not sent|no\s+macos\s+script\s+is\s+configured)/i);
});

test('a script asked for on an outdated client is not sent, and says why', async () => {
  const { Manager } = load(
    baseMocks({
      '../ClientManager': {
        Manager: {
          Get: async (uuid) => [
            null,
            { UUID: uuid, OperatingSystem: 'Windows', Online: true, Outdated: true },
          ],
        },
      },
    })
  );
  const id = await Manager.AddToQueue('old-1', 'script-1');
  const entry = (await Manager.GetAllExecutions()).find((e) => e.RequestID === id);
  assert.equal(entry.Status, 'Failed');
  assert.match(entry.Error, /outdated\. Update it to \d+\.\d+ or newer first/);
});

// Regression: pushing raw executions to a renderer crashed with "Failed to
// serialize arguments" because each entry carries a Client CLASS INSTANCE (has
// methods) and a live Node timer handle; neither survives structured clone.
test('ToPublicScriptExecution yields a renderer-safe (structured-clone-able) projection', async () => {
  const { Manager, ToPublicScriptExecution } = load(
    baseMocks({
      '../ClientManager': {
        Manager: {
          // Model the real Client instance: plain fields plus a method.
          Get: async (uuid) => [
            null,
            {
              UUID: uuid,
              Nickname: 'Booth PC',
              Hostname: 'booth-01',
              OperatingSystem: 'Windows',
              GroupID: 3,
              IP: '10.0.0.5',
              SetOnline() {},
            },
          ],
        },
      },
    })
  );

  // AddInternalTaskToQueue arms a timeout watchdog, so the raw entry also carries
  // a live TimeoutHandle.
  await Manager.AddInternalTaskToQueue('uuid-1', 'Wake on LAN');
  const [raw] = await Manager.GetAllExecutions();

  // The raw entry is exactly what used to be pushed, and it is not cloneable.
  assert.throws(() => structuredClone(raw));

  const pub = ToPublicScriptExecution(raw);
  // The projection survives the same structured clone the Electron/web push uses.
  assert.doesNotThrow(() => structuredClone(pub));

  assert.equal(pub.Client.UUID, 'uuid-1');
  assert.equal(pub.Client.Nickname, 'Booth PC');
  assert.equal(pub.Client.Hostname, 'booth-01');
  assert.equal(pub.Script.Name, 'Wake on LAN');
  assert.equal(pub.Status, 'Pending');
  // The non-cloneable fields must not leak into the projection.
  assert.equal('TimeoutHandle' in pub, false);
  assert.equal(typeof pub.Client.SetOnline, 'undefined');

  await DrainAll(Manager);
});

test('UpdateProgress with a null progress moves only the status text', async () => {
  const { Manager } = load(baseMocks());
  const id = await Manager.AddInternalTaskToQueue('uuid-9', 'Integrated Event: RunDiagnostics');

  // A percentage-bearing update behaves as before.
  await Manager.UpdateProgress(id, 40, 'Working');
  let entry = (await Manager.GetAllExecutions()).find((e) => e.RequestID === id);
  assert.equal(entry.Progress, 40);
  assert.equal(entry.StatusText, 'Working');

  // Integrated event feedback carries no percentage: the bar must hold its
  // place rather than snapping back to zero.
  await Manager.UpdateProgress(id, null, 'Step 2 of 5 complete');
  entry = (await Manager.GetAllExecutions()).find((e) => e.RequestID === id);
  assert.equal(entry.Progress, 40);
  assert.equal(entry.StatusText, 'Step 2 of 5 complete');

  // Settled rows ignore late feedback entirely.
  await Manager.Complete(id, null);
  await Manager.UpdateProgress(id, null, 'Too late');
  entry = (await Manager.GetAllExecutions()).find((e) => e.RequestID === id);
  assert.equal(entry.StatusText, 'Completed');

  await DrainAll(Manager);
});

test('SetTimeout labels what timed out', async () => {
  const { Manager } = load(baseMocks());
  const id = await Manager.AddInternalTaskToQueue('uuid-9', 'Integrated Event: RunDiagnostics');
  Manager.SetTimeout(id, 20, 'Integrated event');
  await new Promise((r) => setTimeout(r, 60));
  const entry = (await Manager.GetAllExecutions()).find((e) => e.RequestID === id);
  assert.equal(entry.Status, 'Failed');
  assert.equal(entry.Error, 'Integrated event timed out after 20ms');

  await DrainAll(Manager);
});

// --- Console history ----------------------------------------------------------

test('an execution records its lifecycle and streamed output for the console', async () => {
  const { Manager, SetDispatchHandler } = load(baseMocks());
  SetDispatchHandler(() => {});
  const RequestID = await Manager.AddToQueue('uuid-1', 'script-a');
  await Manager.UpdateProgress(RequestID, 10, 'Preparing');
  await Manager.UpdateProgress(RequestID, 65, 'Running');
  assert.equal(
    Manager.AppendOutput(RequestID, 'uuid-1', [
      { Stream: 'stdout', Text: 'hello\n' },
      { Stream: 'stderr', Text: 'careful\n' },
    ]),
    true
  );
  // The progress tail would duplicate the streamed output, so it is not kept.
  await Manager.UpdateProgress(RequestID, 65, 'careful');
  await Manager.Complete(RequestID, null);
  const View = Manager.GetOutput(RequestID, 0);
  assert.deepEqual(
    View.Entries.map((E) => `${E.Kind}:${E.Text.trim()}`),
    [
      'stage:Queued',
      'stage:Sent to client',
      'stage:Preparing',
      'stage:Running',
      'stdout:hello',
      'stderr:careful',
      'result:Completed',
    ]
  );
  assert.equal(View.Status, 'Completed');
  assert.equal(View.HasStreamOutput, true);
  // The log is not part of what is pushed to the renderers.
  const { ToPublicScriptExecution } = load(baseMocks());
  const [Live] = await Manager.GetAllExecutions();
  assert.equal('Log' in ToPublicScriptExecution(Live), false);
  await DrainAll(Manager);
});

test("output is only accepted from the execution's own client while it runs", async () => {
  const { Manager, SetDispatchHandler } = load(baseMocks());
  SetDispatchHandler(() => {});
  const RequestID = await Manager.AddToQueue('uuid-1', 'script-a');
  const Chunk = [{ Stream: 'stdout', Text: 'x' }];
  assert.equal(Manager.AppendOutput(RequestID, 'uuid-2', Chunk), false, 'another client');
  assert.equal(Manager.AppendOutput('no-such-request', 'uuid-1', Chunk), false, 'unknown request');
  await Manager.Complete(RequestID, null);
  assert.equal(Manager.AppendOutput(RequestID, 'uuid-1', Chunk), false, 'already settled');
  assert.equal(Manager.GetOutput(RequestID, 0).HasStreamOutput, false);
  await DrainAll(Manager);
  assert.equal(Manager.GetOutput(RequestID, 0), null, 'gone once the row is cleared');
});

test('an older client still gets a console from its progress lines', async () => {
  const { Manager, SetDispatchHandler } = load(baseMocks());
  SetDispatchHandler(() => {});
  const RequestID = await Manager.AddToQueue('uuid-1', 'script-a');
  await Manager.UpdateProgress(RequestID, 65, 'Running');
  await Manager.UpdateProgress(RequestID, 65, 'Copying media 1/3');
  await Manager.UpdateProgress(RequestID, 65, 'Copying media 2/3');
  await Manager.Complete(RequestID, 'Disk full');
  const View = Manager.GetOutput(RequestID, 0);
  assert.deepEqual(
    View.Entries.filter((E) => E.Kind !== 'stage').map((E) => [E.Kind, E.Text]),
    [
      ['tail', 'Copying media 1/3'],
      ['tail', 'Copying media 2/3'],
      ['result', 'Disk full'],
    ]
  );
  assert.equal(View.HasStreamOutput, false);
  await DrainAll(Manager);
});

test('a script blocked before dispatch explains why in its console', async () => {
  const { Manager } = load(
    baseMocks({
      '../ClientManager': {
        Manager: {
          Get: async (uuid) => [null, { UUID: uuid, OperatingSystem: 'Windows', Online: false }],
        },
      },
    })
  );
  const RequestID = await Manager.AddToQueue('uuid-1', 'script-a');
  const Last = Manager.GetOutput(RequestID, 0).Entries.at(-1);
  assert.deepEqual([Last.Kind, Last.Text, Last.Error], ['result', 'Client is offline', true]);
  await DrainAll(Manager);
});

test("a client's run-on-launch script that could not be started is a failed row of its own", async () => {
  const Pushed = [];
  const Dispatched = [];
  const { Manager, SetDispatchHandler, ToPublicScriptExecution } = load(
    baseMocks({
      '../Broadcast': {
        Manager: { on: () => {}, emit: (Event, Rows) => Pushed.push([Event, [...Rows]]) },
      },
    })
  );
  SetDispatchHandler((UUID, RequestID, ScriptID) => Dispatched.push(ScriptID));

  const First = await Manager.RecordLaunchFailure('uuid-1', 'script-a', 'No helper here.');
  const [Row, ...Rest] = await Manager.GetAllExecutions();
  assert.equal(Rest.length, 0);
  assert.equal(Row.RequestID, First);
  const View = ToPublicScriptExecution(Row);
  assert.deepEqual(
    [View.Status, View.Error, View.Script.Name, View.Client.UUID, View.Internal],
    ['Failed', 'Run on Launch: No helper here.', 'script-a', 'uuid-1', false]
  );
  assert.equal('OnLaunch' in View, false);
  assert.deepEqual(
    Pushed.map(([Event, Rows]) => [Event, Rows.length]),
    [['ScriptExecutionUpdated', 1]]
  );
  assert.equal(Manager.GetOutput(First, 0).Entries.at(-1).Text, 'Run on Launch: No helper here.');

  // Nothing is sent to the client for it, and it holds up nothing that is.
  assert.deepEqual(Dispatched, []);
  await Manager.AddToQueue('uuid-1', 'script-b');
  assert.deepEqual(Dispatched, ['script-b']);

  // The client started again and still could not: one row, not two. Another
  // client's, and a run asked for here, are left alone.
  await Manager.RecordLaunchFailure('uuid-2', 'script-a', 'No helper here.');
  const Again = await Manager.RecordLaunchFailure('uuid-1', 'script-a', 'Still none.');
  const Rows = await Manager.GetAllExecutions();
  assert.deepEqual(
    Rows.map((R) => [R.Client.UUID, R.Script.ID, R.Status]),
    [
      ['uuid-1', 'script-b', 'Pending'],
      ['uuid-2', 'script-a', 'Failed'],
      ['uuid-1', 'script-a', 'Failed'],
    ]
  );
  assert.equal(Rows.at(-1).RequestID, Again);
  await DrainAll(Manager);
});

test('a run-on-launch failure for a script or client that is not here is ignored', async () => {
  const { Manager } = load(
    baseMocks({
      '../ScriptManager': {
        Manager: { Get: async (ID) => (ID === 'gone' ? null : { ID, Name: ID }) },
      },
      '../ClientManager': {
        Manager: {
          Get: async (UUID) =>
            UUID === 'nobody' ? ['Client Not Found', null] : [null, { UUID, Integrated: true }],
        },
      },
    })
  );
  assert.equal(await Manager.RecordLaunchFailure('uuid-1', 'gone', 'x'), undefined);
  assert.equal(await Manager.RecordLaunchFailure('nobody', 'script-a', 'x'), undefined);
  // An SDK client runs no scripts.
  assert.equal(await Manager.RecordLaunchFailure('uuid-1', 'script-a', 'x'), undefined);
  assert.deepEqual(await Manager.GetAllExecutions(), []);
});

test("a client's unanswered deployments are the ones from before it connected", async () => {
  const { Manager } = load(baseMocks());
  const Deploy = await Manager.AddInternalTaskToQueue('uuid-1', 'Deploying Scripts');
  const Done = await Manager.AddInternalTaskToQueue('uuid-1', 'Deploying Scripts');
  await Manager.Complete(Done, null);
  await Manager.AddInternalTaskToQueue('uuid-2', 'Deploying Scripts');
  await Manager.AddInternalTaskToQueue('uuid-1', 'Wake on LAN');
  await Manager.AddToQueue('uuid-1', 'Deploying Scripts');
  const Later = Date.now() + 1000;
  assert.deepEqual(Manager.GetUnanswered('uuid-1', 'Deploying Scripts', Later), [Deploy]);
  assert.deepEqual(Manager.GetUnanswered('uuid-1', 'Deploying Scripts', Later - 60000), []);
  await DrainAll(Manager);
});

test('a client that started anew frees its queue: what it was running is settled as interrupted', async () => {
  const Dispatched = [];
  const { Manager, SetDispatchHandler } = load(baseMocks());
  SetDispatchHandler((_UUID, RequestID) => Dispatched.push(RequestID));
  const Running = await Manager.AddToQueue('uuid-1', 'long');
  const Waiting = await Manager.AddToQueue('uuid-1', 'next');
  const Elsewhere = await Manager.AddToQueue('uuid-2', 'long');
  const Deploy = await Manager.AddInternalTaskToQueue('uuid-1', 'Deploying Scripts');
  await new Promise((resolve) => setTimeout(resolve, 5));

  // Before the run was sent: this connection is the one it was sent on.
  await Manager.FailInterrupted('uuid-1', Date.now() - 60000);
  assert.equal((await Manager.GetExecution(Running)).Status, 'Pending');

  await Manager.FailInterrupted('uuid-1', Date.now());
  const Row = await Manager.GetExecution(Running);
  assert.equal(Row.Status, 'Failed');
  assert.match(Row.Error, /restarted/);
  for (const ID of [Waiting, Elsewhere, Deploy]) {
    assert.equal((await Manager.GetExecution(ID)).Status, 'Pending');
  }
  // Only the deployment that is still open is waited for.
  assert.deepEqual(Dispatched, [Running, Elsewhere]);
  await Manager.Complete(Deploy, null);
  assert.deepEqual(Dispatched, [Running, Elsewhere, Waiting]);
  await DrainAll(Manager);
});
