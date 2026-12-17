// AlertsManager: which changes raise an alert at all. A client's degraded state
// alerts only on a transition, an unassigned client slot never alerts for being
// offline, and a failed script is announced once however many execution updates
// repeat it.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

test('AlertsManager fires client degraded only on state transitions', async () => {
  const executeCalls = [];

  const rules = [
    {
      RuleID: 1,
      Title: 'Client Degraded Workspace',
      Scope: JSON.stringify({ Workspace: true, Groups: [], Clients: [] }),
      TriggerType: 'CLIENT_DEGRADED',
      TriggerConfig: JSON.stringify({ Source: 'client' }),
      Actions: JSON.stringify([{ Type: 'http-api', Settings: { Route: '/client-degraded' } }]),
      Enabled: 1,
      Timestamp: 1,
      UpdatedAt: 1,
    },
  ];

  const dbMock = {
    Manager: {
      All: async () => [null, rules],
      Run: async () => [null, { changes: 1 }],
      RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
    },
  };

  const actionsMock = {
    Manager: {
      GetAll: () => [],
      Execute: async (action, context) => {
        executeCalls.push({ action, context });
        return { Success: true };
      },
    },
  };

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'AlertsManager', 'index.js');
  const { Manager } = loadWithMocks(modulePath, {
    '../Logger': { CreateLogger: () => ({ error: () => {} }) },
    '../DB': dbMock,
    '../AlertActions': actionsMock,
    '../Broadcast': { Manager: { emit: () => {} } },
    '../Utils': require('../dist/Modules/Utils'),
  });

  await Manager.Init();

  // First sighting: already degraded. This is what a server restart looks like
  // to the alert engine, and it must NOT alert: the fault predates us, so
  // announcing it as fresh would bury the real ones under a start-up wave.
  await Manager.HandleClientUpdated({
    UUID: 'client-10',
    Online: true,
    Degraded: true,
    Nickname: 'Client 10',
    GroupID: 1,
    IP: '10.0.0.20',
  });
  assert.equal(executeCalls.length, 0);

  await Manager.HandleClientUpdated({
    UUID: 'client-10',
    Online: true,
    Degraded: true,
    Nickname: 'Client 10',
    GroupID: 1,
    IP: '10.0.0.20',
  });
  await Manager.HandleClientUpdated({
    UUID: 'client-10',
    Online: true,
    Degraded: false,
    Nickname: 'Client 10',
    GroupID: 1,
    IP: '10.0.0.20',
  });
  await Manager.HandleClientUpdated({
    UUID: 'client-10',
    Online: true,
    Degraded: true,
    Nickname: 'Client 10',
    GroupID: 1,
    IP: '10.0.0.20',
  });
  await Manager.HandleClientUpdated({
    UUID: 'client-10',
    Online: false,
    Degraded: true,
    Nickname: 'Client 10',
    GroupID: 1,
    IP: '10.0.0.20',
  });
  await Manager.HandleClientUpdated({
    UUID: 'client-10',
    Online: true,
    Degraded: true,
    Nickname: 'Client 10',
    GroupID: 1,
    IP: '10.0.0.20',
  });

  // Two: the recovery-then-degrade, and the reconnect-still-degraded. The
  // opening snapshot seeded the baseline and the repeat of it changed nothing.
  const degradedCalls = executeCalls.filter(
    (c) => c.context.TriggerType === 'CLIENT_DEGRADED' && c.context.EntityType === 'client'
  );
  assert.equal(degradedCalls.length, 2);
});

// An unassigned client is a reserved slot with no hardware behind it, so it is
// offline permanently by design. A workspace-scoped CLIENT_OFFLINE rule would
// otherwise fire on every such slot, which is noise rather than a fault.
test('AlertsManager suppresses offline alerts for unassigned client slots', async () => {
  const executeCalls = [];

  const rules = [
    {
      RuleID: 1,
      Title: 'Anything Offline',
      Scope: JSON.stringify({ Workspace: true, Groups: [], Clients: [] }),
      TriggerType: 'CLIENT_OFFLINE',
      TriggerConfig: JSON.stringify({}),
      Actions: JSON.stringify([{ Type: 'http-api', Settings: { Route: '/offline' } }]),
      Enabled: 1,
      Timestamp: 1,
      UpdatedAt: 1,
    },
  ];

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'AlertsManager', 'index.js');
  const { Manager } = loadWithMocks(modulePath, {
    '../Logger': { CreateLogger: () => ({ error: () => {} }) },
    '../DB': {
      Manager: {
        All: async () => [null, rules],
        Run: async () => [null, { changes: 1 }],
        RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
      },
    },
    '../AlertActions': {
      Manager: {
        GetAll: () => [],
        Execute: async (action, context) => {
          executeCalls.push(context.EntityName);
          return { Success: true };
        },
      },
    },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../Utils': require('../dist/Modules/Utils'),
  });

  await Manager.Init();

  const fired = () => executeCalls.slice();

  // A real client transitioning online -> offline still alerts (control case:
  // proves the rule and the harness work).
  await Manager.HandleClientUpdated({ UUID: 'real-1', Online: true, Nickname: 'Real PC' });
  await Manager.HandleClientUpdated({ UUID: 'real-1', Online: false, Nickname: 'Real PC' });
  assert.deepEqual(fired(), ['Real PC']);

  // A slot churning while offline stays silent.
  const slot = { UUID: 'slot-1', Online: false, Nickname: 'Empty Slot', Unassigned: true };
  await Manager.HandleClientUpdated(slot);
  await Manager.HandleClientUpdated(slot);
  assert.deepEqual(fired(), ['Real PC']);

  // Even a flagged slot that somehow reports online then drops stays silent.
  await Manager.HandleClientUpdated({
    UUID: 'slot-2',
    Online: true,
    Nickname: 'Odd Slot',
    Unassigned: true,
  });
  await Manager.HandleClientUpdated({
    UUID: 'slot-2',
    Online: false,
    Nickname: 'Odd Slot',
    Unassigned: true,
  });
  assert.deepEqual(fired(), ['Real PC']);

  // Filling slot-1 clears the flag. It is still offline, and its tracked
  // baseline was already false, so no alert fires for the promotion itself...
  await Manager.HandleClientUpdated({
    UUID: 'slot-1',
    Online: false,
    Nickname: 'Now Real',
    Unassigned: false,
  });
  assert.deepEqual(fired(), ['Real PC']);

  // ...but once it is an ordinary client, a genuine drop alerts as normal.
  await Manager.HandleClientUpdated({
    UUID: 'slot-1',
    Online: true,
    Nickname: 'Now Real',
    Unassigned: false,
  });
  await Manager.HandleClientUpdated({
    UUID: 'slot-1',
    Online: false,
    Nickname: 'Now Real',
    Unassigned: false,
  });
  assert.deepEqual(fired(), ['Real PC', 'Now Real']);
});

test('a script failure is alerted once, however many execution updates repeat it', async () => {
  // Every ScriptExecutionUpdated carries the WHOLE list, and a failed entry
  // stays in it until cleared. Each later update used to re-announce it.
  const executeCalls = [];
  const events = [];
  const rules = [
    {
      RuleID: 1,
      Title: 'Script Failure',
      Scope: JSON.stringify({ Workspace: true, Groups: [], Clients: [] }),
      TriggerType: 'SCRIPT_EXECUTION_FAILED',
      TriggerConfig: JSON.stringify({}),
      Actions: JSON.stringify([{ Type: 'osc-trigger', Settings: {} }]),
      Enabled: 1,
      Timestamp: 1,
      UpdatedAt: 1,
    },
  ];
  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'AlertsManager', 'index.js');
  const { Manager } = loadWithMocks(modulePath, {
    '../Logger': { CreateLogger: () => ({ error: () => {} }) },
    '../DB': {
      Manager: {
        All: async () => [null, rules],
        Run: async () => [null, { changes: 1 }],
        RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
      },
    },
    '../AlertActions': {
      Manager: {
        GetAll: () => [],
        Execute: async (action, context) => {
          executeCalls.push({ action, context });
          return { Success: true };
        },
      },
    },
    '../Broadcast': { Manager: { emit: (event, payload) => events.push([event, payload]) } },
    '../Utils': require('../dist/Modules/Utils'),
  });
  await Manager.Init();

  const Client = { UUID: 'client-1', GroupID: 1, Nickname: 'Booth 1', IP: '10.0.0.1' };
  const Failed = (RequestID) => ({
    RequestID,
    Status: 'Failed',
    Client,
    Script: { ID: 's', Name: 'Deploy' },
    Error: 'Crash',
  });
  const Pending = (RequestID) => ({ RequestID, Status: 'Pending', Client, Script: { ID: 's' } });
  const Alerts = () => events.filter(([E]) => E === 'AlertTriggered').length;

  await Manager.HandleScriptExecutionUpdated([Failed('r1'), Pending('r2')]);
  await Manager.HandleScriptExecutionUpdated([Failed('r1'), Pending('r2')]);
  await Manager.HandleScriptExecutionUpdated([Failed('r1'), Pending('r2'), Pending('r3')]);
  assert.equal(Alerts(), 1, 'the same failure is announced once');
  assert.equal(executeCalls.length, 1);

  await Manager.HandleScriptExecutionUpdated([Failed('r1'), Failed('r2'), Pending('r3')]);
  assert.equal(Alerts(), 2, 'a new failure is still announced');

  // Entries without a RequestID cannot be told apart, so keep the old rule.
  const Anonymous = { ...Failed(undefined) };
  delete Anonymous.RequestID;
  await Manager.HandleScriptExecutionUpdated([Anonymous]);
  await Manager.HandleScriptExecutionUpdated([Anonymous]);
  assert.equal(Alerts(), 4);
});
