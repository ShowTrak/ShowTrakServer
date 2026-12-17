// What an authenticated Web UI session may do: the actions, RPCs and requests
// the namespace dispatches or refuses according to the access settings and the
// show mode. Split out of server.test.js; the helpers are in
// test-support/webui-namespace-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadWebUi, makeUiIo, connectUiSocket } = require('../test-support/webui-namespace-harness');

test('Web UI namespace dispatches script and WOL actions when permitted', async () => {
  const dispatched = [];
  const waked = [];
  const handlers = {
    ExecuteScript: async (_e, scriptId, targets) => {
      dispatched.push({ scriptId, targets });
      return [null, { queued: targets.length }];
    },
    WakeOnLan: async (_e, targets) => {
      waked.push(targets);
      return [null, 'ok'];
    },
  };
  const { SetupWebUiNamespace } = loadWebUi(
    {
      WEBUI_ENABLED: true,
      WEBUI_PASSWORD_PROTECTION_ENABLED: false,
      WEBUI_ALLOW_REMOTE_SCRIPT_EXECUTION: true,
      SYSTEM_ALLOW_WOL: true,
    },
    { handlers }
  );

  const io = makeUiIo();
  SetupWebUiNamespace(io, {});

  // No password required -> already authed, initial state sent.
  const socket = await connectUiSocket(io);
  assert.ok(socket.emitted.some((e) => e.event === 'SetFullClientList'));

  let resp;
  await socket.trigger('rpc', 'ExecuteScript', ['s1', ['u1'], true], (r) => (resp = r));
  assert.deepEqual(resp, { result: [null, { queued: 1 }] });
  assert.deepEqual(dispatched[0], { scriptId: 's1', targets: ['u1'] });

  await socket.trigger('rpc', 'WakeOnLan', [['u1']], (r) => (resp = r));
  assert.deepEqual(resp, { result: [null, 'ok'] });
  assert.deepEqual(waked[0], ['u1']);

  // config:get returns the public config.
  await socket.trigger('config:get', (r) => (resp = r));
  assert.equal(resp.data.Version, '9.9.9');
});

test('Web UI namespace blocks script + WOL actions when the settings forbid them', async () => {
  const handlers = { ExecuteScript: async () => [null, {}], WakeOnLan: async () => [null, 'ok'] };
  const { SetupWebUiNamespace } = loadWebUi(
    {
      WEBUI_ENABLED: true,
      WEBUI_PASSWORD_PROTECTION_ENABLED: false,
      WEBUI_ALLOW_REMOTE_SCRIPT_EXECUTION: false,
      SYSTEM_ALLOW_WOL: false,
    },
    { handlers }
  );
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  let resp;
  await socket.trigger('rpc', 'ExecuteScript', ['s1', ['u1']], (r) => (resp = r));
  assert.equal(resp.error, 'forbidden');
  await socket.trigger('rpc', 'WakeOnLan', [['u1']], (r) => (resp = r));
  assert.equal(resp.error, 'forbidden');
});

test('Web UI namespace dispatches integrated events when permitted', async () => {
  const triggered = [];
  const handlers = {
    TriggerIntegratedEvent: async (_e, eventId, targets) => {
      triggered.push({ eventId, targets });
      return [null, { failed: [] }];
    },
  };
  const { SetupWebUiNamespace } = loadWebUi(
    {
      WEBUI_ENABLED: true,
      WEBUI_PASSWORD_PROTECTION_ENABLED: false,
      WEBUI_ALLOW_REMOTE_SCRIPT_EXECUTION: true,
      SYSTEM_ALLOW_WOL: false,
    },
    { handlers }
  );

  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  const result = await new Promise((resolve) => {
    socket.trigger('rpc', 'TriggerIntegratedEvent', ['SetBoxBlue', ['u1']], resolve);
  });

  assert.deepEqual(result, { result: [null, { failed: [] }] });
  assert.deepEqual(triggered, [{ eventId: 'SetBoxBlue', targets: ['u1'] }]);
});

test('Web UI namespace enforces edit-mode and refuses mode/alert toggles by default', async () => {
  const handlers = {
    CreateGroup: async (_e, title) => [null, { GroupID: 2, Title: title }],
    'Mode:Set': async () => 'EDIT',
    'AlertActionsEnabled:Set': async () => false,
  };

  // SHOW mode: edit mutations are blocked; mode/alert toggles need permissions
  // that default OFF.
  const showIo = makeUiIo();
  const { SetupWebUiNamespace: SetupShow } = loadWebUi(
    { WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false },
    { mode: 'SHOW', handlers }
  );
  SetupShow(showIo, {});
  const s1 = await connectUiSocket(showIo);

  let resp;
  await s1.trigger('rpc', 'CreateGroup', ['G'], (r) => (resp = r));
  assert.equal(resp.error, 'edit_mode_required');
  await s1.trigger('rpc', 'Mode:Set', ['EDIT'], (r) => (resp = r));
  assert.equal(resp.error, 'forbidden');
  await s1.trigger('rpc', 'AlertActionsEnabled:Set', [false], (r) => (resp = r));
  assert.equal(resp.error, 'forbidden');

  // EDIT mode: the same mutation is now permitted.
  const editIo = makeUiIo();
  const { SetupWebUiNamespace: SetupEdit } = loadWebUi(
    { WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false },
    { mode: 'EDIT', handlers }
  );
  SetupEdit(editIo, {});
  const s2 = await connectUiSocket(editIo);
  await s2.trigger('rpc', 'CreateGroup', ['G'], (r) => (resp = r));
  assert.deepEqual(resp, { result: [null, { GroupID: 2, Title: 'G' }] });
});

test('Web UI namespace allows mode/alert toggles once permitted, from SHOW mode', async () => {
  const calls = [];
  const handlers = {
    'Mode:Set': async (_e, mode) => {
      calls.push(['Mode:Set', mode]);
      return mode;
    },
    'AlertActionsEnabled:Set': async (_e, enabled) => {
      calls.push(['AlertActionsEnabled:Set', enabled]);
      return enabled;
    },
  };
  const io = makeUiIo();
  const { SetupWebUiNamespace } = loadWebUi(
    {
      WEBUI_ENABLED: true,
      WEBUI_PASSWORD_PROTECTION_ENABLED: false,
      WEBUI_ALLOW_MODE_CHANGE: true,
      WEBUI_ALLOW_ALERT_ACTIONS_TOGGLE: true,
    },
    { mode: 'SHOW', handlers }
  );
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  // The greeting tells the browser to enable both controls.
  const hello = socket.emitted.find((e) => e.event === 'hello');
  assert.equal(hello.args[0].AllowModeChange, true);
  assert.equal(hello.args[0].AllowAlertActionsToggle, true);

  let resp;
  await socket.trigger('rpc', 'Mode:Set', ['EDIT'], (r) => (resp = r));
  assert.deepEqual(resp, { result: 'EDIT' });
  await socket.trigger('rpc', 'AlertActionsEnabled:Set', [false], (r) => (resp = r));
  assert.deepEqual(resp, { result: false });
  assert.deepEqual(calls, [
    ['Mode:Set', 'EDIT'],
    ['AlertActionsEnabled:Set', false],
  ]);
});

test('Web UI greeting tells the browser which entities it may edit', async () => {
  // The view modals only go editable when these are on. Both default ON (they
  // were "allowed while in Edit mode" before the toggles existed); `showCogs`,
  // which is always false on the web, must not be what decides it.
  const DefaultIo = makeUiIo();
  loadWebUi({ WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false }).SetupWebUiNamespace(
    DefaultIo,
    {}
  );
  const DefaultHello = (await connectUiSocket(DefaultIo)).emitted.find((e) => e.event === 'hello');
  assert.equal(DefaultHello.args[0].AllowClientManagement, true);
  assert.equal(DefaultHello.args[0].AllowMonitoringManagement, true);

  const DeniedIo = makeUiIo();
  loadWebUi({
    WEBUI_ENABLED: true,
    WEBUI_PASSWORD_PROTECTION_ENABLED: false,
    WEBUI_ALLOW_CLIENT_MANAGEMENT: false,
    WEBUI_ALLOW_MONITORING_MANAGEMENT: false,
  }).SetupWebUiNamespace(DeniedIo, {});
  const DeniedHello = (await connectUiSocket(DeniedIo)).emitted.find((e) => e.event === 'hello');
  assert.equal(DeniedHello.args[0].AllowClientManagement, false);
  assert.equal(DeniedHello.args[0].AllowMonitoringManagement, false);
});

test('Web UI namespace allows Identify in SHOW mode', async () => {
  const handlers = {
    IdentifyClient: async (_e, uuid) => [null, { UUID: uuid }],
    StopIdentifyingClient: async (_e, uuid) => [null, { UUID: uuid }],
  };
  const { SetupWebUiNamespace } = loadWebUi(
    { WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false },
    { mode: 'SHOW', handlers }
  );
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  let resp;
  await socket.trigger('rpc', 'IdentifyClient', ['u1'], (r) => (resp = r));
  assert.deepEqual(resp, { result: [null, { UUID: 'u1' }] });
  await socket.trigger('rpc', 'StopIdentifyingClient', ['u1'], (r) => (resp = r));
  assert.deepEqual(resp, { result: [null, { UUID: 'u1' }] });
});

test('Web UI namespace denies a management category when its permission is off', async () => {
  const handlers = { CreateGroup: async (_e, title) => [null, { GroupID: 2, Title: title }] };
  // EDIT mode satisfies the master gate, but group management is explicitly denied.
  const { SetupWebUiNamespace } = loadWebUi(
    {
      WEBUI_ENABLED: true,
      WEBUI_PASSWORD_PROTECTION_ENABLED: false,
      WEBUI_ALLOW_GROUP_MANAGEMENT: false,
    },
    { mode: 'EDIT', handlers }
  );
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  let resp;
  await socket.trigger('rpc', 'CreateGroup', ['G'], (r) => (resp = r));
  assert.equal(resp.error, 'forbidden');
});

test('Web UI namespace denies Identify when the identify permission is off', async () => {
  const handlers = { IdentifyClient: async (_e, uuid) => [null, { UUID: uuid }] };
  const { SetupWebUiNamespace } = loadWebUi(
    { WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false, WEBUI_ALLOW_IDENTIFY: false },
    { mode: 'SHOW', handlers }
  );
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  let resp;
  await socket.trigger('rpc', 'IdentifyClient', ['u1'], (r) => (resp = r));
  assert.equal(resp.error, 'forbidden');
});

test('Web UI namespace gates WOL on the dedicated Web UI WOL permission', async () => {
  const handlers = { WakeOnLan: async () => [null, 'ok'] };
  // Global WOL is on and scripts are OFF: WOL must still be allowed because it no
  // longer depends on script execution, only on the dedicated Web UI WOL toggle.
  const allowed = loadWebUi(
    {
      WEBUI_ENABLED: true,
      WEBUI_PASSWORD_PROTECTION_ENABLED: false,
      WEBUI_ALLOW_REMOTE_SCRIPT_EXECUTION: false,
      SYSTEM_ALLOW_WOL: true,
      WEBUI_ALLOW_WOL: true,
    },
    { handlers }
  );
  const io1 = makeUiIo();
  allowed.SetupWebUiNamespace(io1, {});
  const s1 = await connectUiSocket(io1);
  let resp;
  await s1.trigger('rpc', 'WakeOnLan', [['u1']], (r) => (resp = r));
  assert.deepEqual(resp, { result: [null, 'ok'] });

  // Web UI WOL permission off: denied even though the global feature is enabled.
  const denied = loadWebUi(
    {
      WEBUI_ENABLED: true,
      WEBUI_PASSWORD_PROTECTION_ENABLED: false,
      SYSTEM_ALLOW_WOL: true,
      WEBUI_ALLOW_WOL: false,
    },
    { handlers }
  );
  const io2 = makeUiIo();
  denied.SetupWebUiNamespace(io2, {});
  const s2 = await connectUiSocket(io2);
  await s2.trigger('rpc', 'WakeOnLan', [['u1']], (r) => (resp = r));
  assert.equal(resp.error, 'forbidden');
});

test('Web UI namespace gates unassigned client creation on mode, feature and permission', async () => {
  const handlers = { CreateUnassignedClients: async () => [null, 2] };
  const Base = { WEBUI_ENABLED: true, WEBUI_PASSWORD_PROTECTION_ENABLED: false };
  const Call = async (settings, opts) => {
    const io = makeUiIo();
    loadWebUi({ ...Base, ...settings }, { handlers, ...opts }).SetupWebUiNamespace(io, {});
    const socket = await connectUiSocket(io);
    let resp;
    await socket.trigger('rpc', 'CreateUnassignedClients', [{ Name: 'S', Count: 2 }], (r) => {
      resp = r;
    });
    return resp;
  };

  // EDIT mode + global feature + Web UI permission: allowed.
  assert.deepEqual(
    await Call(
      { SYSTEM_ALLOW_UNASSIGNED_CLIENTS: true, WEBUI_ALLOW_UNASSIGNED_CLIENTS: true },
      { mode: 'EDIT' }
    ),
    { result: [null, 2] }
  );

  // Web UI permission off: denied even though the global feature is on.
  assert.equal(
    (
      await Call(
        { SYSTEM_ALLOW_UNASSIGNED_CLIENTS: true, WEBUI_ALLOW_UNASSIGNED_CLIENTS: false },
        { mode: 'EDIT' }
      )
    ).error,
    'forbidden'
  );

  // Global feature off: denied even though the Web UI permission is on.
  assert.equal(
    (
      await Call(
        { SYSTEM_ALLOW_UNASSIGNED_CLIENTS: false, WEBUI_ALLOW_UNASSIGNED_CLIENTS: true },
        { mode: 'EDIT' }
      )
    ).error,
    'forbidden'
  );

  // SHOW mode: creating slots is a management mutation, so the mode gate applies.
  assert.equal(
    (
      await Call(
        { SYSTEM_ALLOW_UNASSIGNED_CLIENTS: true, WEBUI_ALLOW_UNASSIGNED_CLIENTS: true },
        { mode: 'SHOW' }
      )
    ).error,
    'edit_mode_required'
  );
});

test('Web UI hello advertises unassigned clients only when feature and permission are both on', async () => {
  // The browser cannot read settings, so this hint is the only thing that lets
  // it decide whether to show the "Create Unassigned Client" entry.
  const Hint = async (settings) => {
    const io = makeUiIo();
    loadWebUi({
      WEBUI_ENABLED: true,
      WEBUI_PASSWORD_PROTECTION_ENABLED: false,
      ...settings,
    }).SetupWebUiNamespace(io, {});
    const socket = await connectUiSocket(io);
    return socket.emitted.find((e) => e.event === 'hello').args[0].UnassignedClientsEnabled;
  };

  assert.equal(
    await Hint({ SYSTEM_ALLOW_UNASSIGNED_CLIENTS: true, WEBUI_ALLOW_UNASSIGNED_CLIENTS: true }),
    true
  );
  assert.equal(
    await Hint({ SYSTEM_ALLOW_UNASSIGNED_CLIENTS: true, WEBUI_ALLOW_UNASSIGNED_CLIENTS: false }),
    false
  );
  assert.equal(
    await Hint({ SYSTEM_ALLOW_UNASSIGNED_CLIENTS: false, WEBUI_ALLOW_UNASSIGNED_CLIENTS: true }),
    false
  );
  // Feature off by default -> hidden unless deliberately enabled.
  assert.equal(await Hint({}), false);
});
