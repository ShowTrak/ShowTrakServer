// Alerts and resource alarms while the clock is set back.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { ALERT_BASELINE_SETTLE_MS } = require('../dist/Modules/Config/constants');
const T0 = 1_800_000_000_000;
const HOUR = 3600_000;
async function alertsRig(t) {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const raised = [];
  const rule = (RuleID, Type) => ({
    RuleID,
    Title: Type,
    Scope: JSON.stringify({ Workspace: true, Groups: [], Clients: [] }),
    TriggerType: JSON.stringify([Type]),
    TriggerConfig: '{}',
    Actions: JSON.stringify([{ Type: 'http-api', Settings: {} }]),
    Enabled: 1,
    Timestamp: 1,
    UpdatedAt: 1,
  });
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'AlertsManager', 'index.js'),
    {
      '../Logger': { CreateLogger: () => ({ error: () => {}, warn: () => {}, log: () => {} }) },
      '../DB': {
        Manager: {
          All: async () => [null, [rule(1, 'CPU_USAGE_HIGH'), rule(2, 'CLIENT_OFFLINE')]],
          Run: async () => [null, { changes: 1 }],
          RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
        },
      },
      '../AlertActions': {
        Manager: {
          GetAll: () => [],
          Execute: async (_a, c) => (raised.push(c.TriggerType), { Success: true }),
        },
      },
      '../Broadcast': { Manager: { emit: () => {} } },
    }
  );
  await Manager.Init();
  const Off = [{ UUID: 'off', Nickname: 'Never on', Online: false }];
  // Real seconds since start, on a clock that is Step ms off.
  const sweepUntil = async (From, To, Step) => {
    for (let S = From; S <= To; S += 30) {
      t.mock.timers.setTime(T0 + S * 1000 + Step);
      await Manager.FlushSettledBaselineFaults(ALERT_BASELINE_SETTLE_MS, Off);
    }
  };
  const cpuHigh = () =>
    Manager.HandleClientHealthEvent(
      { UUID: 'c1', Nickname: 'Media' },
      {
        TriggerTypes: ['CPU_USAGE_HIGH'],
        Severity: 'warning',
        Details: {},
        Condition: { Key: 'resource:cpu', Active: true },
      }
    );
  return { raised, sweepUntil, cpuHigh };
}

test('a clock set back an hour after start-up holds alerts for the settle period, not the hour', async (t) => {
  const Rig = await alertsRig(t);
  await Rig.sweepUntil(30, 60, 0);
  await Rig.sweepUntil(90, 300, -HOUR);
  assert.deepEqual(Rig.raised, ['CLIENT_OFFLINE'], 'the machine that was off all along');
  await Rig.cpuHigh();
  assert.deepEqual(Rig.raised, ['CLIENT_OFFLINE', 'CPU_USAGE_HIGH'], 'announced at once again');
});

test('a fault held when the clock is set back is announced after the settle period', async (t) => {
  const Rig = await alertsRig(t);
  await Rig.cpuHigh();
  await Rig.sweepUntil(30, 60, 0);
  await Rig.sweepUntil(90, 240, -HOUR);
  assert.deepEqual(Rig.raised, [], 'still settling');
  await Rig.sweepUntil(270, 300, -HOUR);
  assert.deepEqual(Rig.raised.sort(), ['CLIENT_OFFLINE', 'CPU_USAGE_HIGH']);
});

test('a resource alarm raises and clears on time when the clock is set back meanwhile', () => {
  const { StepResourceAlarm } = require('../dist/Modules/ClientManager/health');
  const Track = { Active: null, BreachingSince: null, ClearingSince: null };
  const beats = (Breaching, From, Count) => {
    for (let I = 0; I < Count; I++) {
      const Outcome = StepResourceAlarm(Track, 'cpu', Breaching, 99, 90, 30_000, From + I * 1000);
      if (Outcome) return [Outcome, I];
    }
    return null;
  };
  assert.equal(beats(true, T0, 10), null);
  assert.deepEqual(beats(true, T0 - HOUR, 120), ['raised', 30]);
  assert.equal(beats(false, T0, 10), null);
  assert.deepEqual(beats(false, T0 - HOUR, 120), ['cleared', 30]);
});
