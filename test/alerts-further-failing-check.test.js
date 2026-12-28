// A monitor that is already degraded and gets worse. It has no state change left
// to alert on, so the check that newly went wrong is announced by name.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

const MODULE = path.join(__dirname, '..', 'dist', 'Modules', 'AlertsManager', 'index.js');

async function load(t) {
  const said = [];
  const rule = {
    RuleID: 1,
    Title: 'Anything degraded',
    Scope: JSON.stringify({ Workspace: true, Groups: [], Clients: [] }),
    TriggerType: 'CLIENT_DEGRADED',
    TriggerConfig: JSON.stringify({ Source: 'monitor' }),
    Actions: JSON.stringify([{ Type: 'http-api', Settings: { Route: '/x' } }]),
    Enabled: 1,
    Timestamp: 1,
    UpdatedAt: 1,
  };
  const Run = async () => [null, { changes: 1 }];
  const { Manager } = loadWithMocks(MODULE, {
    '../Logger': { CreateLogger: () => ({ error: () => {} }) },
    '../DB': { Manager: { All: async () => [null, [rule]], Run, RunWithoutDirtyTracking: Run } },
    '../AlertActions': {
      Manager: {
        GetAll: () => [],
        Execute: async (action, context) => {
          said.push(context.Description);
          return { Success: true };
        },
      },
    },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../Utils': require('../dist/Modules/Utils'),
  });
  await Manager.Init();
  t.after(() => Manager.Terminate && Manager.Terminate());

  // One update of a rack's three checks: 'ok', 'slow' or 'down' each.
  return async (...states) => {
    said.length = 0;
    const Checks = states.map((state, i) => ({
      CheckID: i + 1,
      Name: ['Switch', 'Backup link', 'DNS server'][i],
      LastChecked: 1,
      Online: state !== 'down',
      Degraded: state === 'slow',
      LastLatencyMs: state === 'down' ? null : 840,
      LastError: state === 'down' ? 'Connection timed out' : null,
    }));
    await Manager.HandleMonitoringTargetUpdated({
      TargetID: 7,
      Nickname: 'Rack',
      LastChecked: 1,
      Online: states.some((s) => s !== 'down'),
      Degraded: states.some((s) => s !== 'down') && states.some((s) => s !== 'ok'),
      LastError: 'Check down',
      Checks,
    });
    return said.slice();
  };
}

test('a further failing check on a degraded monitor alerts once and is named', async (t) => {
  const update = await load(t);
  assert.deepEqual(await update('ok', 'ok', 'ok'), []);
  assert.deepEqual(await update('down', 'ok', 'ok'), ['Rack degraded (Check down)']);
  assert.deepEqual(await update('down', 'down', 'ok'), ['Rack degraded (Backup link: Offline)']);
  assert.deepEqual(await update('down', 'down', 'ok'), [], 'no repeat while it stays down');
  assert.deepEqual(await update('down', 'down', 'slow'), ['Rack degraded (DNS server: 840ms)']);
  assert.deepEqual(await update('down', 'ok', 'slow'), [], 'getting better is not announced');
  assert.deepEqual(await update('down', 'ok', 'down'), ['Rack degraded (DNS server: Offline)']);
  // Everything down is the offline alert, and coming back from it the ordinary one.
  assert.deepEqual(await update('down', 'down', 'down'), []);
  assert.deepEqual(await update('down', 'ok', 'down'), ['Rack degraded (Check down)']);
});

test('checks that were failing at start-up are not announced as new', async (t) => {
  const update = await load(t);
  assert.deepEqual(await update('down', 'down', 'ok'), []);
  assert.deepEqual(await update('down', 'down', 'ok'), []);
  assert.deepEqual(await update('down', 'down', 'down'), []);
  assert.deepEqual(await update('ok', 'down', 'down'), ['Rack degraded (Check down)']);
});
