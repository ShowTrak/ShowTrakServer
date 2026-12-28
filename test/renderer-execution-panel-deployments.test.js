// A script deployment that failed has to reach the operator: the execution panel
// (client-list-executions.ts) opens for it although nothing else is running, stays
// until it is closed, and does not open for a deployment that went well. A script run
// that waits for a deployment, or was refused after one, is listed with it.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { installJQuery, fakeElement } = require('./helpers/renderer-stubs');
const { loadWithMocks } = require('../test-support/load-with-mocks');
installJQuery();

const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');
const NOT_FOUND = 'Failed to download .env from http://10.0.0.1:3000/a/.env: 404 Not Found';
const TIMED_OUT = 'Script execution timed out after 15000ms';

const row = (RequestID, Name, Status, Error = null) => ({
  RequestID,
  Internal: Name === 'Deploying Scripts',
  Status,
  Progress: Status === 'Completed' ? 100 : 0,
  StatusText: Status,
  Timer: { Start: 1000, End: null, Duration: null },
  Client: { UUID: `u-${RequestID}`, Nickname: `PC ${RequestID}`, Hostname: null },
  Script: { ID: Name, Name },
  Error,
});
const deploy = (RequestID, Status, Error) => row(RequestID, 'Deploying Scripts', Status, Error);

// The push handler with the panel itself replaced by a record of what it was told.
function openPanel() {
  const panel = { open: false, title: null, rendered: null, cleared: 0 };
  let push;
  let dismissed;
  global.window = {
    API: {
      UpdateScriptExecutions: (handler) => (push = handler),
      ClearSettledScriptExecutions: async () => {
        panel.cleared += 1;
      },
    },
  };
  global.document = { getElementById: () => fakeElement() };
  const { InitExecutionPanelPush } = loadWithMocks(path.join(APP, 'client-list-executions.js'), {
    './state': { Settings: [{ Key: 'UI_EXECUTION_PANEL_DWELL_SECONDS', Value: 0 }] },
    './utils': {
      HandleNonFatalError: (_where, error) => {
        throw error;
      },
    },
    './execution-console': { IsExecutionConsoleOpen: () => false },
    './modals': { UpdateManagerHandleExecutions() {} },
    './update-manager': { UPDATE_EXECUTION_SCRIPT_NAME: 'Updating' },
    './selection-init': {
      ShowExecutionToast: (title) => Object.assign(panel, { open: true, title }),
      HideExecutionToast: () => (panel.open = false),
      OnExecutionToastDismissed: (listener) => (dismissed = listener),
      SetExecutionsInProgress() {},
      Notify() {},
    },
    './client-list-execution-rows': {
      RenderExecutionList: (_el, summary, rows, oneScript) =>
        (panel.rendered = { summary, rows, oneScript }),
    },
  });
  InitExecutionPanelPush();
  panel.push = (...rows) => push(rows);
  panel.dismiss = () => {
    panel.open = false;
    dismissed();
  };
  return panel;
}
const afterDwell = () => new Promise((resolve) => setTimeout(resolve, 20));

test('a failed deployment opens the panel with the client and the reason', async () => {
  const panel = openPanel();
  await panel.push(deploy('1', 'Pending'));
  assert.equal(panel.open, false, 'a deployment under way does not take over the screen');
  await panel.push(deploy('1', 'Failed', NOT_FOUND), deploy('2', 'Completed'));
  assert.equal(panel.open, true, 'the operator was not told');
  assert.equal(panel.title, 'Deploying Scripts');
  assert.deepEqual(
    panel.rendered.summary.failed.map((Request) => [Request.Client.Nickname, Request.Error]),
    [['PC 1', NOT_FOUND]]
  );
});

test('the panel does not blink while the other clients are still being deployed to', async () => {
  const panel = openPanel();
  await panel.push(deploy('1', 'Failed', NOT_FOUND), deploy('2', 'Pending'));
  assert.equal(panel.open, true);
});

test('closing the panel clears the failure, and a deployment that works closes it', async () => {
  const panel = openPanel();
  await panel.push(deploy('1', 'Failed', NOT_FOUND));
  panel.dismiss();
  assert.equal(panel.cleared, 1, 'the next update would open the panel on it again');
  await panel.push(deploy('2', 'Failed', NOT_FOUND));
  assert.equal(panel.open, true);
  await panel.push(deploy('3', 'Completed'));
  assert.equal(panel.open, false);
});

test('a failed deployment is not swept away with a script run that went well', async () => {
  const panel = openPanel();
  await panel.push(row('1', 'Lights', 'Completed'), deploy('2', 'Failed', NOT_FOUND));
  await afterDwell();
  assert.equal(panel.open, true);
  assert.equal(panel.cleared, 0);
  await panel.push(row('1', 'Lights', 'Completed'), deploy('2', 'Completed'));
  await afterDwell();
  assert.equal(panel.open, false);
  assert.equal(panel.cleared, 1);
});

const listed = (panel) => panel.rendered.rows.map((Request) => Request.Script.Name);

test('a script run that waits for a deployment is listed with it, not hidden by it', async () => {
  const panel = openPanel();
  const Waiting = {
    ...row('2', 'Lights', 'Pending'),
    StatusText: 'Queued: waiting for script deployment',
  };
  await panel.push(deploy('1', 'Pending'), Waiting);
  assert.equal(panel.open, true);
  assert.deepEqual(listed(panel), ['Deploying Scripts', 'Lights'], 'the run is not shown');
  assert.equal(panel.rendered.rows[1].StatusText, Waiting.StatusText);
  assert.equal(panel.rendered.summary.pending, 1, 'nor is what it waits for');
  // Two kinds of row: the title is not the deployment's, and each row names its own.
  assert.equal(panel.title, 'Script Executions');
  assert.equal(panel.rendered.oneScript, null);
  // The deployment took longer than its own time limit, and the run still waits.
  await panel.push(deploy('1', 'Failed', TIMED_OUT), Waiting);
  assert.deepEqual(listed(panel), ['Deploying Scripts', 'Lights']);
});

test('a script run refused after a failed deployment is listed with it, each with its reason', async () => {
  const panel = openPanel();
  const Refused = row(
    '2',
    'Lights',
    'Failed',
    `Not started: the latest version of this script could not be deployed to this client (${NOT_FOUND})`
  );
  await panel.push(deploy('1', 'Failed', NOT_FOUND), Refused);
  assert.equal(panel.open, true);
  assert.deepEqual(
    panel.rendered.rows.map((Request) => [Request.Script.Name, Request.Status, Request.Error]),
    [
      ['Deploying Scripts', 'Failed', NOT_FOUND],
      ['Lights', 'Failed', Refused.Error],
    ],
    'the refused run is not shown'
  );
  assert.deepEqual(
    panel.rendered.summary.failed.map((Request) => Request.Error),
    [NOT_FOUND],
    "the deployment's own failure stays in view"
  );
  await afterDwell();
  assert.equal(panel.open, true, 'both stay until the operator closes the panel');
});

test('a deployment with no script run beside it is shown as it was', async () => {
  const panel = openPanel();
  await panel.push(deploy('1', 'Failed', NOT_FOUND), deploy('2', 'Completed'));
  assert.equal(panel.title, 'Deploying Scripts');
  assert.deepEqual(listed(panel), ['Deploying Scripts', 'Deploying Scripts']);
  assert.equal(panel.rendered.oneScript, 'Deploying Scripts');
});

test('a deployment without an answer in time does not open the panel: it may still be going', async () => {
  const panel = openPanel();
  await panel.push(deploy('1', 'Failed', TIMED_OUT));
  assert.equal(panel.open, false);
});

test('deployments that went well stay out of the way', async () => {
  const panel = openPanel();
  await panel.push(deploy('1', 'Completed'), deploy('2', 'Completed'));
  assert.equal(panel.open, false);
});

test('the renderer knows the time limit message the server writes', async () => {
  const { IsExecutionTimeout } = require(path.join(APP, 'lib', 'execution-panel.js'));
  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'ScriptExecutionManager', 'index.js'),
    {
      '../Logger': { CreateLogger: () => ({ error() {}, warn() {}, log() {} }) },
      '../Broadcast': { Manager: { on() {}, emit() {} } },
      '../ScriptManager': { Manager: {} },
      '../ClientManager': { Manager: { Get: async (UUID) => [null, { UUID }] } },
    }
  );
  const RequestID = await Manager.AddInternalTaskToQueue('u-1', 'Deploying Scripts');
  Manager.SetTimeout(RequestID, 1);
  await afterDwell();
  const Request = await Manager.GetExecution(RequestID);
  assert.equal(Request.Status, 'Failed');
  assert.equal(IsExecutionTimeout(Request), true, Request.Error);
  assert.equal(IsExecutionTimeout({ Status: 'Failed', Error: NOT_FOUND }), false);
});
