// What a connected `/sdk` socket can drive (src/Modules/Server/sdk-namespace.ts):
// the `rpc` management bridge, the published command map and its `command`
// event, and a monitor's live levels. Split out of sdk-namespace.test.js, whose
// header explains why this surface is tested hard; the shared stubs are in
// test-support/sdk-namespace-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CONTROL_METHODS,
  createSdkNamespaceHarness,
  deviceSocket,
  fakeNamespace,
  fakeSocket,
  handshake,
} = require('../test-support/sdk-namespace-harness');

let state;
const { freshState, loadSdk, boot } = createSdkNamespaceHarness(() => state);

test.beforeEach(() => {
  state = freshState();
});

// --- The management bridge (`rpc`) ------------------------------------------
//
// Dispatches to the SAME shared IPC handlers the desktop uses, behind the SAME
// capability model as the Web UI. The security-relevant half is who may reach
// it at all: an API key was handed out to fire cues and sits in plaintext in a
// Companion config file, so widening every existing key to "can delete every
// group" would be privilege escalation for integrations that never asked for it.

/** Connect a socket, run an rpc through it, and hand back the ack payload. */
async function rpc(NS, Socket, channel, args) {
  await handshake(NS, Socket);
  await NS.connectionHandler(Socket);
  return new Promise((resolve) => {
    Socket.handlers.rpc(channel, args, resolve);
  });
}

test('a paired device reaches the shared IPC handler', async () => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  state.settings.SYSTEM_ALLOW_WOL = 1;
  state.mode = 'EDIT';
  const { NS } = boot();

  const Ack = await rpc(NS, deviceSocket(), 'UpdateClient', ['client-1', { Nickname: 'FOH' }]);

  assert.deepEqual(Ack, { result: [null, true] });
  // The leading null is the IPC event placeholder the desktop handlers expect:
  // the same shape the Web UI's rpc bridge passes, because it is the same
  // handler being called.
  assert.deepEqual(state.rpcCalls, [['UpdateClient', null, 'client-1', { Nickname: 'FOH' }]]);
});

test('an API key session cannot use rpc at all', async () => {
  // The Companion regression guard. If this ever passes, every deployed API key
  // silently gained the ability to mutate the workspace.
  state = freshState();
  state.mode = 'EDIT';
  const { NS } = boot();

  const Ack = await rpc(NS, fakeSocket({ apiKey: 'a'.repeat(48) }), 'UpdateClient', ['client-1']);

  assert.deepEqual(Ack, { error: 'forbidden' });
  assert.deepEqual(state.rpcCalls, [], 'an API key session reached a handler');
});

test('an API key session keeps every ControlService command', async () => {
  // The other half of the same guard: locking API keys out of rpc must not cost
  // Companion the surface it already had.
  state = freshState();
  const { NS } = boot();
  const Socket = fakeSocket({ apiKey: 'a'.repeat(48) });
  await handshake(NS, Socket);
  await NS.connectionHandler(Socket);

  const Ack = await new Promise((resolve) => {
    Socket.handlers.command('wol.all', {}, resolve);
  });
  assert.equal(Ack.ok, true);
  assert.deepEqual(state.controlCalls, [['WakeAll']]);
});

test('rpc refuses a channel outside the allowlist', async () => {
  // Settings are the case that matters: they hold the SDK API key and the
  // workspace PIN, so a surface that could read them could mint its own access.
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  state.mode = 'EDIT';
  const { NS } = boot();

  const Ack = await rpc(NS, deviceSocket(), 'SetSetting', ['SDK_API_KEY', 'mine-now']);

  assert.deepEqual(Ack, { error: 'forbidden' });
  assert.deepEqual(state.rpcCalls, []);
});

test('rpc reports the edit-mode requirement distinctly from a permission refusal', async () => {
  // One the operator can fix in a tap; the other needs someone at the desk.
  // Collapsing them into "forbidden" sends them to the wrong place.
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  state.mode = 'SHOW';
  const { NS } = boot();

  const Ack = await rpc(NS, deviceSocket(), 'CreateGroup', ['Front of House']);

  assert.deepEqual(Ack, { error: 'edit_mode_required' });
  assert.deepEqual(state.rpcCalls, []);
});

test('rpc refuses a category whose permission is off', async () => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  state.settings.REMOTE_ALLOW_GROUP_MANAGEMENT = 0;
  state.mode = 'EDIT';
  const { NS } = boot();

  const Ack = await rpc(NS, deviceSocket(), 'CreateGroup', ['Front of House']);

  assert.deepEqual(Ack, { error: 'forbidden' });
});

test('a device with no permissions can still read', async () => {
  // Reads sit above the permission model: a session that may connect may look.
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  for (const Key of [
    'REMOTE_ALLOW_IDENTIFY',
    'REMOTE_ALLOW_CLIENT_MANAGEMENT',
    'REMOTE_ALLOW_GROUP_MANAGEMENT',
    'REMOTE_ALLOW_MONITORING_MANAGEMENT',
    'REMOTE_ALLOW_ALERT_MANAGEMENT',
    'REMOTE_ALLOW_WOL',
  ]) {
    state.settings[Key] = 0;
  }
  const { NS } = boot();

  const Ack = await rpc(NS, deviceSocket(), 'GetClient', ['client-1']);
  assert.deepEqual(Ack, { result: [null, { UUID: 'client-1' }] });
});

test('a command from a paired device obeys the permission of the same thing over rpc', async () => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  const { NS } = boot();
  const Device = deviceSocket();
  const Integration = fakeSocket({ id: 'sock-2', apiKey: 'a'.repeat(48) });
  for (const Socket of [Device, Integration]) {
    await handshake(NS, Socket);
    await NS.connectionHandler(Socket);
  }
  const Send = async (Socket, name) => {
    state.controlCalls = [];
    const Ack = await new Promise((resolve) => Socket.handlers.command(name, {}, resolve));
    assert.equal(state.controlCalls.length, Ack.ok ? 1 : 0, `${name}: ${Ack.detail}`);
    return Ack;
  };

  // [command, the setting that allows it, its default]
  const Gated = [
    ['script.client', 'REMOTE_ALLOW_REMOTE_SCRIPT_EXECUTION', false],
    ['event.all', 'REMOTE_ALLOW_REMOTE_SCRIPT_EXECUTION', false],
    ['executions.retryFailed', 'REMOTE_ALLOW_REMOTE_SCRIPT_EXECUTION', false],
    ['wol.group', 'REMOTE_ALLOW_WOL', true],
    ['monitor.action', 'REMOTE_ALLOW_MONITORING_ACTIONS', true],
    ['identify.client', 'REMOTE_ALLOW_IDENTIFY', true],
    ['mode.toggle', 'REMOTE_ALLOW_MODE_CHANGE', true],
    ['alerts.set', 'REMOTE_ALLOW_ALERT_ACTIONS_TOGGLE', true],
  ];
  state.settings.SYSTEM_ALLOW_WOL = 1;
  for (const [Name, Setting, Default] of Gated) {
    assert.equal((await Send(Device, Name)).ok, Default, `${Name} by default`);
    state.settings[Setting] = 0;
    assert.match((await Send(Device, Name)).detail, /Not allowed for ShowTrak Remote/, Name);
    assert.equal((await Send(Integration, Name)).ok, true, `${Name} with an API key`);
    state.settings[Setting] = 1;
    assert.equal((await Send(Device, Name)).ok, true, `${Name} allowed`);
    delete state.settings[Setting];
  }

  assert.match((await Send(Device, 'freekiosk.all')).detail, /Edit mode/);
  state.mode = 'EDIT';
  assert.equal((await Send(Device, 'freekiosk.all')).ok, true);

  assert.match((await Send(Device, 'system.shutdown')).detail, /cannot shut/);
  assert.equal((await Send(Integration, 'system.shutdown')).ok, true);
  assert.equal((await Send(Device, 'show.save')).ok, true);
  assert.match((await Send(Device, 'toString')).detail, /Unknown command/);
});

test('a non-string channel is rejected before anything is resolved', async () => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  const { NS } = boot();

  assert.deepEqual(await rpc(NS, deviceSocket(), { evil: true }, []), {
    error: 'invalid_channel',
  });
  assert.deepEqual(state.rpcCalls, []);
});

test('an allowlisted channel with no registered handler is reported, not silently ok', async () => {
  // Reachable if a channel is allowlisted before its registrar exists. Acking a
  // success for a mutation that never ran is the worst possible answer.
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  state.mode = 'EDIT';
  delete state.handlers.CreateGroup;
  const { NS } = boot();

  assert.deepEqual(await rpc(NS, deviceSocket(), 'CreateGroup', []), {
    error: 'unknown_channel',
  });
});

test('a throwing handler acknowledges a failure rather than hanging the caller', async () => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  state.mode = 'EDIT';
  state.handlers.UpdateClient = () => {
    throw new Error('sqlite is on fire');
  };
  const { NS } = boot();

  const Ack = await rpc(NS, deviceSocket(), 'UpdateClient', ['client-1']);
  assert.deepEqual(Ack, { error: 'failed' });
});

test('the internal error detail is not leaked through rpc', async () => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  state.mode = 'EDIT';
  state.handlers.UpdateClient = () => {
    throw new Error('/Users/tom/secret/path leaked');
  };
  const { NS } = boot();

  const Ack = await rpc(NS, deviceSocket(), 'UpdateClient', ['client-1']);
  assert.equal(JSON.stringify(Ack).includes('secret'), false);
});

test('a non-array args payload becomes an empty argument list', async () => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  state.mode = 'EDIT';
  const { NS } = boot();

  await rpc(NS, deviceSocket(), 'UpdateClient', { nope: true });
  assert.deepEqual(state.rpcCalls, [['UpdateClient', null]]);
});

// --- Command dispatch -------------------------------------------------------

test('every published command maps to its ControlService call', async () => {
  const { Mod } = loadSdk();

  const Cases = [
    ['wol.all', {}, ['WakeAll']],
    ['wol.client', { slug: 'foh' }, ['WakeClient', 'foh']],
    ['wol.group', { slug: 'front' }, ['WakeGroup', 'front']],
    ['wol.tag', { slug: 'critical' }, ['WakeTag', 'critical']],
    ['script.all', { scriptSlug: 'restart' }, ['RunScriptOnAll', 'restart']],
    [
      'script.client',
      { slug: 'foh', scriptSlug: 'restart' },
      ['RunScriptOnClient', 'foh', 'restart'],
    ],
    [
      'script.group',
      { slug: 'front', scriptSlug: 'restart' },
      ['RunScriptOnGroup', 'front', 'restart'],
    ],
    [
      'script.tag',
      { slug: 'critical', scriptSlug: 'restart' },
      ['RunScriptOnTag', 'critical', 'restart'],
    ],
    ['event.all', { eventSlug: 'go' }, ['TriggerEventOnAll', 'go']],
    ['event.client', { slug: 'foh', eventSlug: 'go' }, ['TriggerEventOnClient', 'foh', 'go']],
    ['event.group', { slug: 'front', eventSlug: 'go' }, ['TriggerEventOnGroup', 'front', 'go']],
    ['event.tag', { slug: 'critical', eventSlug: 'go' }, ['TriggerEventOnTag', 'critical', 'go']],
    ['alerts.set', { enabled: true }, ['SetAlertsEnabled', true]],
    ['alerts.toggle', {}, ['ToggleAlerts']],
    ['mode.set', { mode: 'EDIT' }, ['SetMode', 'EDIT']],
    ['mode.toggle', {}, ['ToggleMode']],
    ['identify.client', { slug: 'foh' }, ['Identify', 'foh']],
    ['identify.stop', { slug: 'foh' }, ['StopIdentify', 'foh']],
    ['modal.openClient', { slug: 'foh' }, ['OpenClientModal', 'foh']],
    ['modal.closeAll', {}, ['CloseModals']],
    ['view.set', { mode: 'list' }, ['SetView', 'list', undefined]],
    ['view.toggle', {}, ['ToggleCompactView']],
    [
      'monitor.action',
      { slug: 'proj', method: 'pjlink', actionId: 'input.set', value: '31' },
      ['RunMonitorAction', 'proj', 'pjlink', 'input.set', '31', undefined],
    ],
    [
      'freekiosk.terminal',
      { slug: 'lobby', commandId: 'brightness', value: 40 },
      ['FreeKioskCommandOnTerminal', 'lobby', 'brightness', 40],
    ],
    [
      'freekiosk.group',
      { slug: 'front', commandId: 'reboot' },
      ['FreeKioskCommandOnGroup', 'front', 'reboot', undefined],
    ],
    [
      'freekiosk.tag',
      { slug: 'critical', commandId: 'wake' },
      ['FreeKioskCommandOnTag', 'critical', 'wake', undefined],
    ],
    [
      'freekiosk.all',
      { commandId: 'volume', value: '20' },
      ['FreeKioskCommandOnAll', 'volume', '20'],
    ],
    ['dummy.heartbeat', { slug: 'proj' }, ['DummyHeartbeat', 'proj']],
    ['executions.retryFailed', {}, ['RetryFailedExecutions']],
    ['executions.clearSettled', {}, ['ClearSettledExecutions']],
    ['show.save', {}, ['SaveShow']],
    ['system.shutdown', {}, ['Shutdown']],
    ['system.shutdownForce', {}, ['ShutdownForce']],
  ];

  for (const [Name, Args, Expected] of Cases) {
    state.controlCalls = [];
    await Mod.DispatchCommand(Name, Args);
    assert.deepEqual(state.controlCalls, [Expected], `command "${Name}" dispatched wrongly`);
  }

  // Every ControlService method the namespace can reach is covered above; if one
  // is added without a command, this fails.
  assert.equal(new Set(Cases.map((C) => C[2][0])).size, CONTROL_METHODS.length);
});

test('an unknown command is reported, not silently ignored', async () => {
  const { Mod } = loadSdk();
  const Result = await Mod.DispatchCommand('system.rm-rf', {});
  assert.equal(Result.ok, false);
  assert.match(Result.detail, /Unknown command "system\.rm-rf"/);
  assert.deepEqual(state.controlCalls, []);
});

test('a non-object args payload does not crash the dispatcher', async () => {
  // The wire is untrusted: a caller can send anything in the args slot.
  const { Mod } = loadSdk();
  for (const Args of [null, undefined, 'string', 42, true, []]) {
    state.controlCalls = [];
    await Mod.DispatchCommand('wol.client', Args);
    assert.deepEqual(state.controlCalls, [['WakeClient', '']], `args ${JSON.stringify(Args)}`);
  }
});

test('missing slug fields become empty strings for the resolver to reject', async () => {
  // ControlService validates the slug; the dispatcher's job is only to make sure
  // it always receives a string, never undefined.
  const { Mod } = loadSdk();
  await Mod.DispatchCommand('script.client', {});
  assert.deepEqual(state.controlCalls, [['RunScriptOnClient', '', '']]);
});

test('alerts.set coerces any truthy value to a real boolean', async () => {
  // The mid-show alert kill switch: a string 'false' must not read as enabled.
  const { Mod } = loadSdk();
  for (const [Input, Expected] of [
    [true, true],
    [1, true],
    ['yes', true],
    [false, false],
    [0, false],
    [undefined, false],
    [null, false],
  ]) {
    state.controlCalls = [];
    await Mod.DispatchCommand('alerts.set', { enabled: Input });
    assert.equal(state.controlCalls[0][1], Expected, `enabled: ${JSON.stringify(Input)}`);
  }
});

test('mode.set defaults to SHOW when no mode is supplied', async () => {
  // The safe direction: SHOW is the locked-down mode, EDIT is the permissive one.
  const { Mod } = loadSdk();
  await Mod.DispatchCommand('mode.set', {});
  assert.deepEqual(state.controlCalls, [['SetMode', 'SHOW']]);
});

// --- The command event ------------------------------------------------------

async function connectAndCommand(NS, name, args, { withAck = true } = {}) {
  const Socket = fakeSocket();
  await NS.connectionHandler(Socket);

  const Acked = [];
  const Ack = withAck ? (R) => Acked.push(R) : undefined;
  Socket.handlers.command(name, args, Ack);
  await new Promise((R) => setImmediate(R));
  return { Socket, Acked };
}

test('a command is acknowledged with its result', async () => {
  const { NS } = boot();
  const { Acked } = await connectAndCommand(NS, 'wol.all', {});
  assert.deepEqual(Acked, [{ ok: true, detail: 'done' }]);
});

test('a failing command acknowledges a failure rather than hanging the caller', async () => {
  // The SDK awaits the ack; without one, an integration's await never settles.
  state = freshState();
  state.controlThrows = true;
  const { NS } = boot();
  const { Acked } = await connectAndCommand(NS, 'wol.all', {});
  assert.deepEqual(Acked, [{ ok: false, detail: 'Command failed' }]);
});

test('the internal error detail is not leaked to the caller', async () => {
  state = freshState();
  state.controlThrows = true;
  const { NS } = boot();
  const { Acked } = await connectAndCommand(NS, 'wol.all', {});
  assert.doesNotMatch(String(Acked[0].detail), /blew up/);
});

test('a command sent without an ack callback does not throw', async () => {
  // Socket.IO omits the ack argument entirely when the caller used emit().
  const { NS } = boot();
  await assert.doesNotReject(() => connectAndCommand(NS, 'wol.all', {}, { withAck: false }));
  assert.deepEqual(state.controlCalls, [['WakeAll']]);
});

test('SetupSdkNamespace wires the namespace it returns', () => {
  const { Mod, NS } = (() => {
    const Loaded = loadSdk();
    const Namespace = fakeNamespace();
    const Returned = Loaded.Mod.SetupSdkNamespace({ of: () => Namespace });
    return { Mod: Returned, NS: Namespace };
  })();

  assert.equal(Mod, NS);
  assert.equal(typeof NS.middleware, 'function');
  assert.equal(typeof NS.connectionHandler, 'function');
});

// --- Live levels (`monitorlive:open` / `monitorlive:close`) -------------------
//
// A monitor's audio meters stream to the one socket that opened them. Device
// sessions only, like rpc, and the stream must never outlive the socket: a held
// stream can keep a device's only control connection busy.

async function openLive(NS, Socket, TargetID) {
  await handshake(NS, Socket);
  await NS.connectionHandler(Socket);
  return new Promise((resolve) => {
    Socket.handlers['monitorlive:open'](TargetID, resolve);
  });
}

test("a paired device opens a monitor's live levels and receives its frames", async () => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  const { NS } = boot();
  const Socket = deviceSocket({ id: 'phone-1' });

  const Ack = await openLive(NS, Socket, 7);

  assert.deepEqual(Ack, { result: { TargetID: 7, Checks: [] } });
  assert.equal(state.liveOpened.length, 1);
  assert.equal(state.liveOpened[0].Key, 'sdk:phone-1');
  // Frames go to this socket, on the same event name the Web UI receives.
  const Frame = { TargetID: 7, Checks: [{ CheckID: 1, Channels: [] }] };
  state.liveOpened[0].Send(Frame);
  assert.deepEqual(Socket.emitted.at(-1), ['MonitorLiveLevels:Frames', Frame]);
});

test('an API key session cannot open live levels', async () => {
  state = freshState();
  const { NS } = boot();

  const Ack = await openLive(NS, fakeSocket({ apiKey: 'a'.repeat(48) }), 7);

  assert.deepEqual(Ack, { error: 'forbidden' });
  assert.deepEqual(state.liveOpened, [], 'an integration opened a stream');
});

test('live levels stop on close and on disconnect', async () => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  const { NS } = boot();
  const Socket = deviceSocket({ id: 'phone-2' });
  await openLive(NS, Socket, 7);

  Socket.handlers['monitorlive:close']();
  Socket.handlers.disconnect();

  assert.deepEqual(state.liveClosed, ['sdk:phone-2', 'sdk:phone-2']);
});
