// MonitoringTargetManager with its DB, Broadcast and MonitoringMethods stubbed
// and timers faked: running a check on demand (RunCheckNow), fanning one action
// across a selection of monitors (RunAction), and moving a check onto another
// monitor (MoveCheck).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const {
  MONITORING_TARGET_MANAGER_PATH,
  withFakeTimers,
} = require('../test-support/monitoring-target-manager-harness');

test('MonitoringTargetManager.RunCheckNow runs a check, broadcasts, and returns fresh debug', async () => {
  await withFakeTimers(async () => {
    const events = [];
    const untrackedRunCalls = [];

    const dbMock = {
      Manager: {
        All: async (sql) => {
          if (String(sql).includes('MonitoringChecks')) {
            return [
              null,
              [
                {
                  CheckID: 55,
                  TargetID: 9,
                  Name: 'Ping',
                  Address: '10.0.0.9',
                  Method: 'ping',
                  Settings: JSON.stringify({}),
                  DegradedThresholdMs: 0,
                  Weight: 100,
                  LastSuccessAt: null,
                  Timestamp: 1,
                },
              ],
            ];
          }
          return [
            null,
            [
              {
                TargetID: 9,
                Nickname: 'Node',
                Address: '10.0.0.9',
                Method: 'ping',
                Interval: 5000,
                Settings: JSON.stringify({}),
                GroupID: null,
                Weight: 100,
                LastSuccessAt: null,
                DegradedThresholdMs: 0,
                Timestamp: 1,
              },
            ],
          ];
        },
        Run: async () => [null, { changes: 1 }],
        RunWithoutDirtyTracking: async (sql, params) => {
          untrackedRunCalls.push([sql, params]);
          return [null, { changes: 1 }];
        },
      },
    };

    let runInvocations = 0;
    const monitoringMethodsMock = {
      Manager: {
        GetTileWidget: () => null,
        Has: () => true,
        NormalizeSettings: (_id, settings) => settings,
        Run: async () => {
          runInvocations += 1;
          return { Success: true, LatencyMs: 7 };
        },
        BuildDebug: () => '<div>debug-panel</div>',
        GetActionOptions: () => ({}),
        GetSettingOptions: () => ({}),
      },
    };

    const modulePath = path.join(
      __dirname,
      '..',
      'dist',
      'Modules',
      'MonitoringTargetManager',
      'index.js'
    );
    const { Manager } = loadWithMocks(modulePath, {
      '../Logger': { CreateLogger: () => ({ error: () => {}, warn: () => {} }) },
      '../DB': dbMock,
      '../Broadcast': { Manager: { emit: (event, payload) => events.push([event, payload]) } },
      '../MonitoringMethods': monitoringMethodsMock,
      '../Utils': require('../dist/Modules/Utils'),
    });

    await Manager.Init();

    const [err, debug] = await Manager.RunCheckNow(55);
    assert.equal(err, null);
    assert.ok(runInvocations >= 1, 'the probe should have been executed');
    assert.equal(debug.CheckID, 55);
    assert.equal(debug.Method, 'ping');
    assert.equal(debug.Html, '<div>debug-panel</div>');
    assert.equal(debug.Online, true);
    assert.equal(debug.LastLatencyMs, 7);
    // The manual run persists the success timestamp and broadcasts an update.
    assert.ok(
      untrackedRunCalls.some(([sql]) => sql.includes('UPDATE MonitoringChecks SET LastSuccessAt'))
    );
    assert.ok(events.some(([event]) => event === 'MonitoringTargetUpdated'));

    const [missingErr, missingValue] = await Manager.RunCheckNow(999);
    assert.match(missingErr, /not found/i);
    assert.equal(missingValue, null);
  });
});

// Fixture for the RunAction test below. Two targets: a projector with a pjlink
// check, and a plain ping monitor that has nothing the action could act on.
function projectorAndSwitchDb() {
  return {
    Manager: {
      All: async (sql) => {
        if (String(sql).includes('MonitoringChecks')) {
          return [
            null,
            [
              {
                CheckID: 1,
                TargetID: 1,
                Name: 'PJLink',
                Address: '10.0.0.1',
                Method: 'pjlink',
                Settings: JSON.stringify({}),
                DegradedThresholdMs: 0,
                Weight: 100,
                LastSuccessAt: null,
                Timestamp: 1,
              },
              {
                CheckID: 2,
                TargetID: 2,
                Name: 'Ping',
                Address: '10.0.0.2',
                Method: 'ping',
                Settings: JSON.stringify({}),
                DegradedThresholdMs: 0,
                Weight: 100,
                LastSuccessAt: null,
                Timestamp: 1,
              },
            ],
          ];
        }
        return [
          null,
          [
            {
              TargetID: 1,
              Nickname: 'Projector SL',
              Method: 'pjlink',
              Interval: 5000,
              Settings: JSON.stringify({}),
              GroupID: null,
              Weight: 100,
              Timestamp: 1,
            },
            {
              TargetID: 2,
              Nickname: 'Switch',
              Method: 'ping',
              Interval: 5000,
              Settings: JSON.stringify({}),
              GroupID: null,
              Weight: 100,
              Timestamp: 1,
            },
          ],
        ];
      },
      Run: async () => [null, { changes: 1 }],
      RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
    },
  };
}

/**
 * MonitoringMethods that knows pjlink and ping, where only pjlink has an action
 * (power.on). Every probe calls onRun, and every action run is recorded in
 * actionCalls.
 */
function pjlinkPowerOnMethods(actionCalls, onRun) {
  const monitoringMethodsMock = {
    Manager: {
      GetTileWidget: () => null,
      Has: (id) => id === 'pjlink' || id === 'ping',
      NormalizeSettings: (_id, settings) => settings,
      Run: async () => {
        onRun();
        return { Success: true, LatencyMs: 7 };
      },
      BuildDebug: () => '',
      GetActionOptions: () => ({}),
      GetSettingOptions: () => ({}),
      GetAction: (method, actionID) =>
        method === 'pjlink' && actionID === 'power.on'
          ? { ID: 'power.on', Label: 'Power On', Icon: 'power', Group: 'Power' }
          : null,
      RunAction: async (method, check, actionID, params) => {
        actionCalls.push({ method, checkID: check.CheckID, actionID, params });
        return { Success: true, Detail: 'Power on sent' };
      },
    },
  };
  return monitoringMethodsMock;
}

test('MonitoringTargetManager.RunAction fans one action across a mixed selection', async () => {
  await withFakeTimers(async () => {
    const events = [];
    let runInvocations = 0;
    const actionCalls = [];

    const { Manager } = loadWithMocks(MONITORING_TARGET_MANAGER_PATH, {
      '../Logger': { CreateLogger: () => ({ error: () => {}, warn: () => {}, log: () => {} }) },
      '../DB': projectorAndSwitchDb(),
      '../Broadcast': { Manager: { emit: (event, payload) => events.push([event, payload]) } },
      '../MonitoringMethods': pjlinkPowerOnMethods(actionCalls, () => {
        runInvocations += 1;
      }),
      '../Utils': require('../dist/Modules/Utils'),
    });

    await Manager.Init();

    const before = runInvocations;
    const [err, summary] = await Manager.RunAction([1, 2, 999], 'pjlink', 'power.on', {});
    assert.equal(err, null);
    assert.equal(summary.Total, 3);
    assert.equal(summary.Succeeded, 1);
    assert.equal(summary.Failed, 2);

    // Only the projector actually took it.
    assert.deepEqual(actionCalls, [
      { method: 'pjlink', checkID: 1, actionID: 'power.on', params: {} },
    ]);

    // A target with no matching check is reported rather than silently skipped:
    // a selection that quietly did less than expected still has to say so.
    const byTarget = new Map(summary.Results.map((entry) => [entry.TargetID, entry]));
    assert.equal(byTarget.get(1).Success, true);
    assert.equal(byTarget.get(1).Nickname, 'Projector SL');
    assert.equal(byTarget.get(1).Detail, 'Power on sent');
    assert.equal(byTarget.get(2).Success, false);
    assert.match(byTarget.get(2).Error, /No pjlink check/);
    assert.equal(byTarget.get(999).Success, false);
    assert.match(byTarget.get(999).Error, /not found/i);

    // The projector is re-probed so its tile shows the new state at once; the
    // untouched target is left alone.
    assert.ok(runInvocations > before, 'the acted-on target should be re-probed');
    const updates = events.filter(([event]) => event === 'MonitoringTargetUpdated');
    assert.equal(updates.length, 1);
    assert.equal(updates[0][1].TargetID, 1);

    // Unknown method / unknown action never reach a device.
    const [badMethod] = await Manager.RunAction([1], 'nope', 'power.on', {});
    assert.match(badMethod, /Unknown monitoring method/);
    const [badAction] = await Manager.RunAction([1], 'pjlink', 'nope', {});
    assert.match(badAction, /Unknown action/);
    assert.equal(actionCalls.length, 1);

    // Narrowed to checks (the list view's check rows): only those checks run,
    // and a target none of whose selected checks match the method says so
    // rather than falling back to its other checks.
    actionCalls.length = 0;
    const [, notThisCheck] = await Manager.RunAction([1], 'pjlink', 'power.on', {}, [2]);
    assert.equal(notThisCheck.Succeeded, 0);
    assert.match(notThisCheck.Results[0].Error, /None of the selected checks/);
    assert.equal(actionCalls.length, 0);
    const [, thisCheck] = await Manager.RunAction([1], 'pjlink', 'power.on', {}, [1]);
    assert.equal(thisCheck.Succeeded, 1);
    assert.deepEqual(
      actionCalls.map((call) => call.checkID),
      [1]
    );
  });
});

test('MonitoringTargetManager.MoveCheck re-parents a check onto another monitor', async () => {
  await withFakeTimers(async () => {
    const events = [];
    const runCalls = [];
    const CheckRow = (CheckID, TargetID, Weight) => ({
      CheckID,
      TargetID,
      Name: `Check ${CheckID}`,
      Address: '10.0.0.1',
      Method: 'ping',
      Settings: JSON.stringify({}),
      DegradedThresholdMs: 0,
      Weight,
      LastSuccessAt: null,
      Timestamp: 1,
    });
    const TargetRow = (TargetID, Nickname) => ({
      TargetID,
      Nickname,
      Address: '',
      Method: 'ping',
      Interval: 5000,
      Settings: JSON.stringify({}),
      GroupID: null,
      Weight: 100,
      LastSuccessAt: null,
      DegradedThresholdMs: 0,
      Timestamp: 1,
    });

    const dbMock = {
      Manager: {
        All: async (sql) =>
          String(sql).includes('MonitoringChecks')
            ? [null, [CheckRow(10, 1, 100), CheckRow(11, 1, 110), CheckRow(20, 2, 100)]]
            : [null, [TargetRow(1, 'Source'), TargetRow(2, 'Destination')]],
        Run: async (sql, params) => {
          runCalls.push([sql, params]);
          return [null, { changes: 1 }];
        },
        RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
      },
    };

    const modulePath = path.join(
      __dirname,
      '..',
      'dist',
      'Modules',
      'MonitoringTargetManager',
      'index.js'
    );
    const { Manager } = loadWithMocks(modulePath, {
      '../Logger': { CreateLogger: () => ({ error: () => {}, warn: () => {} }) },
      '../DB': dbMock,
      '../Broadcast': { Manager: { emit: (event, payload) => events.push([event, payload]) } },
      '../MonitoringMethods': {
        Manager: {
          GetTileWidget: () => null,
          Has: () => true,
          Get: () => null,
          NormalizeSettings: (_id, settings) => settings,
          Run: async () => ({ Success: true, LatencyMs: 1 }),
          GetActionOptions: () => ({}),
          GetSettingOptions: () => ({}),
        },
      },
      '../Utils': require('../dist/Modules/Utils'),
    });

    await Manager.Init();
    runCalls.length = 0;

    const [err, moved] = await Manager.MoveCheck(11, 2);
    assert.equal(err, null);
    assert.equal(moved.TargetID, 2);
    // Same CheckID, appended after the destination's existing check.
    assert.deepEqual(
      moved.Checks.map((Check) => Check.CheckID),
      [20, 11]
    );
    assert.deepEqual(runCalls, [
      ['UPDATE MonitoringChecks SET TargetID = ?, Weight = ? WHERE CheckID = ?', [2, 110, 11]],
    ]);
    const [, source] = await Manager.Get(1);
    assert.deepEqual(
      source.Checks.map((Check) => Check.CheckID),
      [10]
    );
    const updated = events.filter(([event]) => event === 'MonitoringTargetUpdated');
    assert.deepEqual(
      updated.map(([, view]) => view.TargetID),
      [1, 2]
    );

    runCalls.length = 0;
    assert.match((await Manager.MoveCheck(10, 1))[0], /already/i);
    assert.match((await Manager.MoveCheck(10, 99))[0], /not found/i);
    assert.match((await Manager.MoveCheck(999, 2))[0], /not found/i);
    assert.equal(runCalls.length, 0);
  });
});
