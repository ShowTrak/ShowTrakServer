// AlertsManager: the start-up baseline. A fault an entity already has when the
// server first sees it is a state the server inherited, not an event, so it is
// filed rather than announced; the settle sweep (FlushSettledBaselineFaults)
// later announces anything still faulty, once.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

// The start-up case that made monitors the loudest source of false alerts: the
// rig is still coming up, so the first tick of a multi-check target finds the
// projector answering and the show-control app not yet listening. That is a
// state we inherited, not an event; the tile shows it, and the alert waits for
// something to actually change.
test('AlertsManager treats a monitor found degraded on its first tick as a baseline', async () => {
  const executeCalls = [];

  const rules = [
    {
      RuleID: 1,
      Title: 'Monitor Degraded Workspace',
      Scope: JSON.stringify({ Workspace: true, Groups: [], Clients: ['check:7'] }),
      TriggerType: 'CLIENT_DEGRADED',
      TriggerConfig: JSON.stringify({ Source: 'monitor' }),
      Actions: JSON.stringify([{ Type: 'http-api', Settings: { Route: '/degraded' } }]),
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
    '../Broadcast': { Manager: { emit: () => {} } },
    '../Utils': require('../dist/Modules/Utils'),
  });

  await Manager.Init();

  const target = (degraded) => ({
    TargetID: 3,
    LastChecked: 1,
    Online: true,
    Degraded: degraded,
    Nickname: 'Stage Rack',
    Address: '10.0.0.30',
    GroupID: null,
    LastError: degraded ? 'Check down' : null,
    Checks: [
      {
        CheckID: 7,
        LastChecked: 1,
        Name: 'QLab',
        Method: 'qlab',
        Online: true,
        Degraded: degraded,
      },
      { CheckID: 8, LastChecked: 1, Name: 'Ping', Method: 'ping', Online: true, Degraded: false },
    ],
  });

  await Manager.HandleMonitoringTargetUpdated(target(true));
  assert.equal(
    executeCalls.length,
    0,
    'the first tick establishes the baseline, it does not alert'
  );

  // Still degraded on the next tick: nothing changed, so nothing new to say.
  await Manager.HandleMonitoringTargetUpdated(target(true));
  assert.equal(executeCalls.length, 0);

  // It recovers as the rig finishes booting, then genuinely fails later in the
  // show. That transition is a real fault and alerts at both levels.
  await Manager.HandleMonitoringTargetUpdated(target(false));
  await Manager.HandleMonitoringTargetUpdated(target(true));
  const entityTypes = executeCalls.map((c) => c.context.EntityType).sort();
  assert.deepEqual(entityTypes, ['monitor', 'monitor-check']);
});

// The other side of the baseline rule: a fault that predates the server is not
// announced as it is found, but it is not forgotten either. Anything still
// faulty once the settle period has passed gets exactly one alert, so a device
// that was genuinely dead at start-up is not discoverable only by looking at
// the screen.
test('AlertsManager announces start-up faults that outlast the settle period', async () => {
  const executeCalls = [];

  const rules = [
    {
      RuleID: 1,
      Title: 'Anything Offline Or Degraded',
      Scope: JSON.stringify({ Workspace: true, Groups: [], Clients: [] }),
      TriggerType: JSON.stringify(['CLIENT_OFFLINE', 'CLIENT_DEGRADED']),
      TriggerConfig: JSON.stringify({ Source: 'any' }),
      Actions: JSON.stringify([{ Type: 'http-api', Settings: { Route: '/fault' } }]),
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
    '../Broadcast': { Manager: { emit: () => {} } },
    '../Utils': require('../dist/Modules/Utils'),
  });

  await Manager.Init();

  // Target 1 is dead when we first look and stays dead. Target 2 is down on its
  // first tick because its device is mid-boot, and comes up.
  await Manager.HandleMonitoringTargetUpdated({
    TargetID: 1,
    LastChecked: 1,
    Online: false,
    Nickname: 'Dead Projector',
    Address: '10.0.0.1',
    LastError: 'Timed out',
  });
  await Manager.HandleMonitoringTargetUpdated({
    TargetID: 2,
    LastChecked: 1,
    Online: false,
    Nickname: 'Booting Rack',
    Address: '10.0.0.2',
  });
  await Manager.HandleMonitoringTargetUpdated({
    TargetID: 2,
    LastChecked: 1,
    Online: true,
    Nickname: 'Booting Rack',
    Address: '10.0.0.2',
  });
  assert.equal(executeCalls.length, 0, 'nothing is announced while the rig comes up');

  // MinAge 0: everything still pending has outlasted the period.
  const Raised = await Manager.FlushSettledBaselineFaults(0, [
    // Never reported at all: a machine that was off when the server started.
    { UUID: 'client-off', Nickname: 'Booth 3', Online: false },
    // A reserved slot is offline by definition and is never a fault.
    { UUID: 'client-slot', Nickname: 'Spare', Online: false, Unassigned: true },
    { UUID: 'client-up', Nickname: 'Booth 1', Online: true },
  ]);

  assert.equal(Raised, 2);
  const announced = executeCalls.map((c) => c.context.EntityName).sort();
  assert.deepEqual(announced, ['Booth 3', 'Dead Projector']);
  assert.ok(
    executeCalls.every((c) => c.context.TriggerType === 'CLIENT_OFFLINE'),
    'both are offline faults, not degraded ones'
  );

  // Announced once and once only, however often the sweep runs.
  const Again = await Manager.FlushSettledBaselineFaults(0, [
    { UUID: 'client-off', Nickname: 'Booth 3', Online: false },
  ]);
  assert.equal(Again, 0);
  assert.equal(executeCalls.length, 2);

  // And the entity is now tracked, so its recovery is a normal transition.
  await Manager.HandleMonitoringTargetUpdated({
    TargetID: 1,
    LastChecked: 1,
    Online: true,
    Nickname: 'Dead Projector',
    Address: '10.0.0.1',
  });
  await Manager.HandleMonitoringTargetUpdated({
    TargetID: 1,
    LastChecked: 1,
    Online: false,
    Nickname: 'Dead Projector',
    Address: '10.0.0.1',
    LastError: 'Timed out',
  });
  assert.equal(executeCalls.length, 3, 'a genuine outage after start-up still alerts immediately');
});

// A slow action (an unreachable webhook) must not hold up every other alert:
// the sweep raises its faults together, and the rules matching one event run
// side by side.
test('AlertsManager raises swept faults and matching rules concurrently', async () => {
  const started = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const rule = (RuleID, Route) => ({
    RuleID,
    Title: `Rule ${RuleID}`,
    Scope: JSON.stringify({ Workspace: true, Groups: [], Clients: [] }),
    TriggerType: JSON.stringify(['CLIENT_OFFLINE']),
    TriggerConfig: JSON.stringify({}),
    Actions: JSON.stringify([{ Type: 'http-api', Settings: { Route } }]),
    Enabled: 1,
    Timestamp: 1,
    UpdatedAt: 1,
  });
  const rules = [rule(1, '/a'), rule(2, '/b')];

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
          started.push(`${context.EntityName} ${action.Settings.Route}`);
          await gate;
          return { Success: true };
        },
      },
    },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../Utils': require('../dist/Modules/Utils'),
  });
  await Manager.Init();

  const Sweep = Manager.FlushSettledBaselineFaults(0, [
    { UUID: 'c1', Nickname: 'Booth 1', Online: false },
    { UUID: 'c2', Nickname: 'Booth 2', Online: false },
    { UUID: 'c3', Nickname: 'Booth 3', Online: false },
  ]);
  // Let every queued evaluation reach its actions while none can finish.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started.sort(), [
    'Booth 1 /a',
    'Booth 1 /b',
    'Booth 2 /a',
    'Booth 2 /b',
    'Booth 3 /a',
    'Booth 3 /b',
  ]);
  release();
  assert.equal(await Sweep, 3);
});

test('AlertsManager holds a start-up fault until the settle period has actually passed', async () => {
  const executeCalls = [];

  const rules = [
    {
      RuleID: 1,
      Title: 'Offline Workspace',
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
          executeCalls.push({ action, context });
          return { Success: true };
        },
      },
    },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../Utils': require('../dist/Modules/Utils'),
  });

  await Manager.Init();
  await Manager.HandleMonitoringTargetUpdated({
    TargetID: 9,
    LastChecked: 1,
    Online: false,
    Nickname: 'Rack',
    Address: '10.0.0.9',
  });

  // A sweep that runs before the period is up announces nothing, including for
  // clients that never reported, which is what stops a sweep landing seconds
  // after boot from alerting for every machine still powering on.
  const Early = await Manager.FlushSettledBaselineFaults(60_000, [
    { UUID: 'client-off', Nickname: 'Booth 3', Online: false },
  ]);
  assert.equal(Early, 0);
  assert.equal(executeCalls.length, 0);
});

// A check inside its failure threshold on first contact has run but has no
// verdict (LastChecked null). That is "unknown", not "down": it must not be
// filed as a start-up fault, or a device that drops one packet while the server
// boots would page someone three minutes later.
test('AlertsManager ignores a monitor that has not reached a verdict yet', async () => {
  const executeCalls = [];

  const rules = [
    {
      RuleID: 1,
      Title: 'Offline Workspace',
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
          executeCalls.push({ action, context });
          return { Success: true };
        },
      },
    },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../Utils': require('../dist/Modules/Utils'),
  });

  await Manager.Init();

  const pending = {
    TargetID: 5,
    LastChecked: null,
    Online: false,
    Nickname: 'Projector',
    Address: '10.0.0.5',
    Checks: [{ CheckID: 50, LastChecked: null, Online: false, Degraded: false }],
  };
  await Manager.HandleMonitoringTargetUpdated(pending);
  await Manager.HandleMonitoringTargetUpdated(pending);

  const Raised = await Manager.FlushSettledBaselineFaults(0, []);
  assert.equal(Raised, 0, 'an unknown monitor is not a start-up fault');
  assert.equal(executeCalls.length, 0);

  // Its first real verdict is the baseline, exactly as if it had just booted,
  // so a confirmed outage found that way is filed, not announced on the spot.
  await Manager.HandleMonitoringTargetUpdated({
    ...pending,
    LastChecked: 1,
    Checks: [{ CheckID: 50, LastChecked: 1, Online: false, Degraded: false }],
  });
  assert.equal(executeCalls.length, 0);
  assert.equal(await Manager.FlushSettledBaselineFaults(0, []), 2, 'target and check');
});
