// The ControlService command surface behind the SDK API: how each command
// resolves its target, what it dispatches and what it refuses. The stubbed
// managers and loadControlService are in test-support/control-service-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadControlService } = require('../test-support/control-service-harness');

// Identify is the one command here that is safe in SHOW mode and mutates
// nothing; it exists for the operator standing at a rack with a phone, working
// out which machine is which. It resolves a slug to a UUID because that is what
// IdentifyManager addresses.
test('Identify resolves a client slug and identifies by UUID', async () => {
  const { ControlService, identifyCalls } = loadControlService();
  const result = await ControlService.Identify('stage-left');
  assert.equal(result.ok, true);
  assert.deepEqual(identifyCalls, [['Identify', 'good']]);
});

test('StopIdentify resolves a client slug and stops by UUID', async () => {
  const { ControlService, identifyCalls } = loadControlService();
  const result = await ControlService.StopIdentify('stage-left');
  assert.equal(result.ok, true);
  assert.deepEqual(identifyCalls, [['Stop', 'good']]);
});

test('Identify with an unknown slug fails without touching the manager', async () => {
  const { ControlService, identifyCalls } = loadControlService();
  const result = await ControlService.Identify('nope');
  assert.equal(result.ok, false);
  assert.match(result.detail, /Invalid Client/);
  assert.deepEqual(identifyCalls, []);
});

// A manager refusal (offline client, agent too old, integrated client) has to
// surface as a failed command with the manager's own reason, not a bare "ok".
test('Identify surfaces the manager error', async () => {
  const { ControlService } = loadControlService({ __identifyResult: ['Client is offline.', null] });
  const result = await ControlService.Identify('stage-left');
  assert.equal(result.ok, false);
  assert.equal(result.detail, 'Client is offline.');
});

test('OpenClientModal resolves a client slug and emits OpenClientModal', async () => {
  const { ControlService, broadcastEvents } = loadControlService();
  const result = await ControlService.OpenClientModal('stage-left');
  assert.equal(result.ok, true);
  const bulk = broadcastEvents.find(
    ([e, action]) => e === 'OSCBulkAction' && action === 'OpenClientModal'
  );
  assert.ok(bulk);
  assert.deepEqual(bulk[2], ['good']);
});

test('OpenClientModal with an invalid slug fails', async () => {
  const { ControlService, broadcastEvents } = loadControlService();
  const result = await ControlService.OpenClientModal('nope');
  assert.equal(result.ok, false);
  assert.ok(!broadcastEvents.some(([e]) => e === 'OSCBulkAction'));
});

test('OpenClientModal refuses non-ShowTrak (integrated) clients', async () => {
  const { ControlService, broadcastEvents } = loadControlService();
  const result = await ControlService.OpenClientModal('qlab');
  assert.equal(result.ok, false);
  assert.ok(!broadcastEvents.some(([e]) => e === 'OSCBulkAction'));
});

test('OpenClientModal resolves a monitor slug and tags it as a monitor', async () => {
  const { ControlService, broadcastEvents } = loadControlService();
  const result = await ControlService.OpenClientModal('ping-foh');
  assert.equal(result.ok, true);
  const bulk = broadcastEvents.find(
    ([e, action]) => e === 'OSCBulkAction' && action === 'OpenClientModal'
  );
  assert.ok(bulk);
  assert.deepEqual(bulk[2], ['7']); // TargetID, stringified
  assert.equal(bulk[3], 'monitor'); // entity type carried in Args
});

test('OpenClientModal resolves a dummy slug and tags it as a dummy', async () => {
  const { ControlService, broadcastEvents } = loadControlService();
  const result = await ControlService.OpenClientModal('spare-1');
  assert.equal(result.ok, true);
  const bulk = broadcastEvents.find(
    ([e, action]) => e === 'OSCBulkAction' && action === 'OpenClientModal'
  );
  assert.ok(bulk);
  assert.deepEqual(bulk[2], ['dummy-uuid-1']);
  assert.equal(bulk[3], 'dummy');
});

test('CloseModals emits a targetless CloseModals bulk action', async () => {
  const { ControlService, broadcastEvents } = loadControlService();
  const result = await ControlService.CloseModals();
  assert.equal(result.ok, true);
  const bulk = broadcastEvents.find(
    ([e, action]) => e === 'OSCBulkAction' && action === 'CloseModals'
  );
  assert.ok(bulk);
  assert.deepEqual(bulk[2], []);
});

// The modal actions drive the operator's own desktop window; the web namespace
// must drop them so a Companion press does not open/close modals in every
// logged-in browser as well.
test('the modal bulk actions are suppressed on the web push', () => {
  const { WEB_SUPPRESSED_BULK_ACTIONS, WEB_PUSH_ALLOWLIST } = require(
    path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'webui-namespace.js')
  );
  assert.ok(WEB_PUSH_ALLOWLIST.has('OSCBulkAction'));
  assert.ok(WEB_SUPPRESSED_BULK_ACTIONS.has('OpenClientModal'));
  assert.ok(WEB_SUPPRESSED_BULK_ACTIONS.has('CloseModals'));
  // Carried out by whoever receives them: a browser would do it a second time.
  assert.ok(WEB_SUPPRESSED_BULK_ACTIONS.has('ExecuteScript'));
  assert.ok(WEB_SUPPRESSED_BULK_ACTIONS.has('WOL'));
  // Actions that are legitimate server-wide state stay on the web push.
  for (const action of ['Select', 'Deselect']) {
    assert.ok(!WEB_SUPPRESSED_BULK_ACTIONS.has(action));
  }
});

test('RunScriptOnClient validates script and dispatches ExecuteScript', async () => {
  const { ControlService, handlerCalls } = loadControlService();
  const result = await ControlService.RunScriptOnClient('stage-left', 'reboot');
  assert.equal(result.ok, true);
  const call = handlerCalls.find(([c]) => c === 'ExecuteScript');
  assert.ok(call);
  // [channel, event(null), scriptSlug, uuids, resetList]
  assert.equal(call[2], 'reboot');
  assert.deepEqual(call[3], ['good']);
  assert.equal(call[4], false);
});

test('RunScriptOnClient rejects an unknown script', async () => {
  const { ControlService, handlerCalls } = loadControlService();
  const result = await ControlService.RunScriptOnClient('stage-left', 'missing');
  assert.equal(result.ok, false);
  assert.ok(!handlerCalls.some(([c]) => c === 'ExecuteScript'));
});

test('WakeClient dispatches the WakeOnLan handler', async () => {
  const { ControlService, handlerCalls } = loadControlService();
  await ControlService.WakeClient('stage-left');
  const call = handlerCalls.find(([c]) => c === 'WakeOnLan');
  assert.ok(call);
  assert.deepEqual(call[2], ['good']);
});

test('every wol.* command reports the Wake on LAN preference being off, as a failed command', async () => {
  // The SDK's commands send through the shared WakeOnLan handler, which is
  // where the preference is enforced: its refusal is the command's answer.
  const Refusal = 'Wake on LAN is turned off in ShowTrak Preferences';
  const { ControlService } = loadControlService({
    '../../main/handler-registry': {
      GetHandler: (channel) => (channel === 'WakeOnLan' ? async () => [Refusal, null] : undefined),
    },
  });
  for (const Command of [
    () => ControlService.WakeAll(),
    () => ControlService.WakeClient('stage-left'),
    () => ControlService.WakeGroup('main'),
    () => ControlService.WakeTag('foh'),
  ]) {
    assert.deepEqual(await Command(), { ok: false, detail: Refusal });
  }
});

test('TriggerEventOnGroup targets only integrated members', async () => {
  const { ControlService, handlerCalls } = loadControlService();
  const result = await ControlService.TriggerEventOnGroup('main', 'go');
  assert.equal(result.ok, true);
  const call = handlerCalls.find(([c]) => c === 'TriggerIntegratedEvent');
  assert.ok(call);
  assert.equal(call[2], 'go');
  assert.deepEqual(call[3], ['b']); // only b is integrated
});

test('SetMode sets the mode manager', async () => {
  const { ControlService, modeCalls } = loadControlService();
  await ControlService.SetMode('edit');
  assert.deepEqual(modeCalls, ['EDIT']);
});

test('SetAlertsEnabled toggles the alerts manager', async () => {
  const { ControlService, alertCalls } = loadControlService();
  await ControlService.SetAlertsEnabled(false);
  assert.deepEqual(alertCalls, [false]);
});

test('OpenClientModal emits an OSCBulkAction OpenClientModal', async () => {
  const { ControlService, broadcastEvents } = loadControlService();
  await ControlService.OpenClientModal('stage-left');
  const bulk = broadcastEvents.find(
    ([e, action]) => e === 'OSCBulkAction' && action === 'OpenClientModal'
  );
  assert.ok(bulk);
  assert.deepEqual(bulk[2], ['good']);
});

test('SaveShow dispatches the Show:Save handler and notifies', async () => {
  const { ControlService, handlerCalls, broadcastEvents } = loadControlService();
  const result = await ControlService.SaveShow();
  assert.equal(result.ok, true);
  assert.ok(handlerCalls.some(([c]) => c === 'Show:Save'));
  assert.ok(
    broadcastEvents.some(
      ([e, msg, type]) => e === 'Notify' && type === 'success' && /saved/i.test(String(msg))
    )
  );
});

// --- Client-list layout -------------------------------------------------------

const bulkOf = (events, type) =>
  events.find(([event, action]) => event === 'OSCBulkAction' && action === type);

test('SetView names the layout to show', async () => {
  for (const Mode of ['grid', 'compact', 'list', 'LIST']) {
    const { ControlService, broadcastEvents } = loadControlService();
    const result = await ControlService.SetView(Mode);
    assert.equal(result.ok, true);
    assert.deepEqual(bulkOf(broadcastEvents, 'SetViewMode').slice(2), [[], Mode.toLowerCase()]);
  }
});

// SDKs before 1.8 send { compact: boolean } and nothing else. The command was
// declared from the first release but never reached the renderer until now, so
// those SDKs' enterCompactView / enterExpandedView start working unchanged.
test('SetView still understands the compact flag older SDKs send', async () => {
  const On = loadControlService();
  await On.ControlService.SetView(undefined, true);
  assert.equal(bulkOf(On.broadcastEvents, 'SetViewMode')[3], 'compact');
  const Off = loadControlService();
  await Off.ControlService.SetView(undefined, false);
  assert.equal(bulkOf(Off.broadcastEvents, 'SetViewMode')[3], 'grid');
});

test('SetView refuses a layout it does not know', async () => {
  const { ControlService, broadcastEvents } = loadControlService();
  const result = await ControlService.SetView('carousel', true);
  assert.equal(result.ok, false);
  assert.match(result.detail, /Unknown view "carousel"/);
  assert.deepEqual(broadcastEvents, []);
});

test('ToggleCompactView emits the toggle the renderer already handles', async () => {
  const { ControlService, broadcastEvents } = loadControlService();
  const result = await ControlService.ToggleCompactView();
  assert.equal(result.ok, true);
  assert.ok(bulkOf(broadcastEvents, 'ToggleCompactView'));
});

// The renderer applies the layout switches wherever it runs; only the modal
// actions are kept off the Web UI.
test('the view switches are not suppressed on the web push', () => {
  const { WEB_SUPPRESSED_BULK_ACTIONS } = require(
    path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'webui-namespace.js')
  );
  for (const action of ['SetViewMode', 'SetCompactView', 'ToggleCompactView']) {
    assert.ok(!WEB_SUPPRESSED_BULK_ACTIONS.has(action), action);
  }
});

// --- Monitoring check actions -------------------------------------------------

test('RunMonitorAction runs an action on a monitor addressed by slug', async () => {
  const { ControlService, actionCalls } = loadControlService();
  const result = await ControlService.RunMonitorAction('proj-sl', 'pjlink', 'power.on');
  assert.equal(result.ok, true);
  assert.match(result.detail, /Power On sent to "proj-sl"/);
  assert.deepEqual(actionCalls, [[[4], 'pjlink', 'power.on', {}]]);
});

test("RunMonitorAction fills the action's first parameter from the value", async () => {
  const { ControlService, actionCalls } = loadControlService();
  await ControlService.RunMonitorAction('proj-sl', 'pjlink', 'input.set', 31);
  assert.deepEqual(actionCalls, [[[4], 'pjlink', 'input.set', { Input: '31' }]]);
});

test('RunMonitorAction takes named parameters, which win over the value', async () => {
  const { ControlService, actionCalls } = loadControlService();
  await ControlService.RunMonitorAction('proj-sl', 'pjlink', 'input.set', '11', {
    Input: '31',
    Delay: '2',
    Smuggled: 'x',
  });
  // Normalised against the action's own schema: undeclared keys are dropped.
  assert.deepEqual(actionCalls, [[[4], 'pjlink', 'input.set', { Input: '31', Delay: '2' }]]);
});

test('RunMonitorAction treats a blank value as no value', async () => {
  const { ControlService, actionCalls } = loadControlService();
  const result = await ControlService.RunMonitorAction('proj-sl', 'pjlink', 'power.on', '  ');
  assert.equal(result.ok, true);
  assert.deepEqual(actionCalls, [[[4], 'pjlink', 'power.on', {}]]);
});

test('RunMonitorAction refuses unknown monitors, actions and stray values without touching a device', async () => {
  const { ControlService, actionCalls } = loadControlService();
  const Cases = [
    [['nope', 'pjlink', 'power.on'], /Invalid Monitor "nope"/],
    [['proj-sl', 'pjlink', 'not-an-action'], /Unknown action "pjlink\/not-an-action"/],
    [['proj-sl', 'not-a-method', 'power.on'], /Unknown action/],
    [['proj-sl', 'pjlink', 'power.on', '31'], /takes no value/],
    [['proj-sl', 'pjlink', 'input.set', null, ['31']], /must be an object/],
  ];
  for (const [Args, Pattern] of Cases) {
    const result = await ControlService.RunMonitorAction(...Args);
    assert.equal(result.ok, false, JSON.stringify(Args));
    assert.match(result.detail, Pattern);
  }
  assert.deepEqual(actionCalls, []);
});

test("RunMonitorAction surfaces the device's own refusal", async () => {
  const { ControlService } = loadControlService();
  const result = await ControlService.RunMonitorAction('proj-sl', 'pjlink', 'power.off');
  assert.equal(result.ok, false);
  assert.match(result.detail, /Power Off on "proj-sl": ERR3 - the projector is busy/);
});

// --- FreeKiosk terminal commands ----------------------------------------------

test('FreeKioskCommandOnTerminal sends a command to a terminal addressed by slug', async () => {
  const { ControlService, kioskCalls } = loadControlService();
  const result = await ControlService.FreeKioskCommandOnTerminal('lobby', 'reboot');
  assert.equal(result.ok, true);
  assert.deepEqual(kioskCalls, [[['kiosk-uuid-1'], 'reboot', {}]]);
});

test('a FreeKiosk level goes through the real validator', async () => {
  const { ControlService, kioskCalls } = loadControlService();
  await ControlService.FreeKioskCommandOnTerminal('lobby', 'brightness', '40.6');
  await ControlService.FreeKioskCommandOnTerminal('lobby', 'volume', 20);
  assert.deepEqual(kioskCalls, [
    [['kiosk-uuid-1'], 'brightness', { value: 41 }],
    [['kiosk-uuid-1'], 'volume', { value: 20 }],
  ]);
});

test('FreeKiosk commands refuse bad values and commands off the allowlist', async () => {
  const { ControlService, kioskCalls } = loadControlService();
  const Cases = [
    [['lobby', 'volume', '150'], /between 0 and 100/],
    [['lobby', 'volume', ''], /needs a value/],
    [['lobby', 'reboot', 'now'], /takes no value/],
    // /api/js runs arbitrary JavaScript in the kiosk WebView: never reachable.
    [['lobby', 'js'], /Unknown FreeKiosk command "js"/],
    [['nope', 'reboot'], /Invalid FreeKiosk Terminal "nope"/],
  ];
  for (const [Args, Pattern] of Cases) {
    const result = await ControlService.FreeKioskCommandOnTerminal(...Args);
    assert.equal(result.ok, false, JSON.stringify(Args));
    assert.match(result.detail, Pattern);
  }
  assert.deepEqual(kioskCalls, []);
});

test('FreeKiosk group, tag and all commands reach exactly the terminals they cover', async () => {
  const { ControlService, kioskCalls } = loadControlService();
  assert.equal((await ControlService.FreeKioskCommandOnGroup('main', 'reboot')).ok, true);
  assert.equal((await ControlService.FreeKioskCommandOnGroup('1', 'wake')).ok, true);
  assert.equal((await ControlService.FreeKioskCommandOnTag('foh', 'screen.off')).ok, true);
  assert.equal((await ControlService.FreeKioskCommandOnAll('brightness', 40)).ok, true);
  assert.deepEqual(kioskCalls, [
    [['kiosk-uuid-1', 'kiosk-2'], 'reboot', {}],
    [['kiosk-uuid-1', 'kiosk-2'], 'wake', {}],
    [['kiosk-uuid-1', 'kiosk-2'], 'screen.off', {}],
    [['kiosk-uuid-1', 'kiosk-2', 'kiosk-3'], 'brightness', { value: 40 }],
  ]);
});

test('FreeKiosk group and tag commands refuse unknown targets', async () => {
  const { ControlService, kioskCalls } = loadControlService();
  const Group = await ControlService.FreeKioskCommandOnGroup('nope', 'reboot');
  const Tag = await ControlService.FreeKioskCommandOnTag('nope', 'reboot');
  assert.match(Group.detail, /Invalid Group "nope"/);
  assert.match(Tag.detail, /Invalid Tag "nope"/);
  assert.deepEqual(kioskCalls, []);
});

test("a FreeKiosk command names each terminal's own refusal", async () => {
  const { ControlService } = loadControlService();
  const result = await ControlService.FreeKioskCommandOnGroup('main', 'lock');
  assert.equal(result.ok, false);
  assert.match(result.detail, /\(1 failed\): "lobby": Needs Device Owner/);
});

// --- Dummy clients ------------------------------------------------------------

test('DummyHeartbeat delivers a heartbeat without recording the relay as the IP', async () => {
  const { ControlService, heartbeatCalls } = loadControlService();
  const result = await ControlService.DummyHeartbeat('spare-1');
  assert.equal(result.ok, true);
  assert.deepEqual(heartbeatCalls, [['spare-1', null]]);
});

test('DummyHeartbeat surfaces an unknown dummy', async () => {
  const { ControlService } = loadControlService();
  const result = await ControlService.DummyHeartbeat('nope');
  assert.equal(result.ok, false);
  assert.match(result.detail, /Unknown Dummy ID "nope"/);
});

// --- Script executions --------------------------------------------------------

function execution(RequestID, Status, Extra = {}) {
  return {
    RequestID,
    Status,
    Internal: false,
    Client: { UUID: 'good' },
    Script: { ID: 'reboot', Name: 'Reboot' },
    ...Extra,
  };
}

test('RetryFailedExecutions retries only the failures the panel could retry', async () => {
  const { ControlService, handlerCalls } = loadControlService({
    __executions: [
      execution('11111111-1111-4111-8111-111111111111', 'Failed'),
      execution('22222222-2222-4222-8222-222222222222', 'Completed'),
      execution('33333333-3333-4333-8333-333333333333', 'Pending'),
      // A deployment: internal and not an integrated event, so not retryable.
      execution('44444444-4444-4444-8444-444444444444', 'Failed', {
        Internal: true,
        Script: { ID: 'deploy', Name: 'Deploy Scripts' },
      }),
      // An integrated event failure is retryable.
      execution('55555555-5555-4555-8555-555555555555', 'Failed', {
        Internal: true,
        Script: { ID: 'x', Name: 'Integrated Event: go' },
      }),
    ],
  });
  const result = await ControlService.RetryFailedExecutions();
  assert.equal(result.ok, true);
  assert.equal(result.detail, 'Retried 2 failed executions');
  const Call = handlerCalls.find(([c]) => c === 'Scripts:RetryExecutions');
  assert.deepEqual(Call[2], [
    '11111111-1111-4111-8111-111111111111',
    '55555555-5555-4555-8555-555555555555',
  ]);
});

test('RetryFailedExecutions with nothing to retry succeeds without calling the handler', async () => {
  const { ControlService, handlerCalls } = loadControlService({
    __executions: [execution('22222222-2222-4222-8222-222222222222', 'Completed')],
  });
  const result = await ControlService.RetryFailedExecutions();
  assert.equal(result.ok, true);
  assert.match(result.detail, /No failed executions/);
  assert.deepEqual(handlerCalls, []);
});

test('ClearSettledExecutions clears the finished rows through the shared handler', async () => {
  const { ControlService, handlerCalls } = loadControlService();
  const result = await ControlService.ClearSettledExecutions();
  assert.equal(result.ok, true);
  assert.ok(handlerCalls.some(([c]) => c === 'Scripts:ClearSettledExecutions'));
});
