// The OSC module (dist/Modules/OSC): its built-in routes and how they dispatch
// to clients, groups, tags, scripts and monitors, including values sent as OSC
// arguments. FreeKiosk commands and the documented route values are in
// osc-freekiosk.test.js, the Wake on LAN preference in osc-wake-on-lan.test.js,
// and the shared loader in test-support/osc-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadOSC } = require('../test-support/osc-harness');

test('OSC registers the built-in routes', () => {
  const { OSC } = loadOSC();
  const routes = OSC.GetRoutes().map((r) => r.Path);
  assert.ok(routes.includes('/API/Shutdown'));
  assert.ok(routes.includes('/API/Shutdown/Force'));
  // Clients and groups are addressed by slug (UUID/GroupID still resolve as a
  // fallback, but the route param leads with the slug).
  assert.ok(routes.includes('/API/Client/:Slug/WakeOnLAN'));
  assert.ok(routes.includes('/API/Client/:Slug/RunScript/:ScriptID'));
  assert.ok(routes.includes('/API/Group/:Slug/WakeOnLAN'));
  assert.ok(routes.includes('/API/Group/:Slug/RunScript/:ScriptID'));
  // Tags mirror the group actions, addressed by slug (TagID resolves as a fallback).
  assert.ok(routes.includes('/API/Tag/:Slug/WakeOnLAN'));
  assert.ok(routes.includes('/API/Tag/:Slug/RunScript/:ScriptID'));
  assert.ok(routes.includes('/API/All/WakeOnLAN'));
  assert.ok(routes.includes('/API/All/RunScript/:ScriptID'));
  // Integrated events mirror the script actions across all four scopes.
  assert.ok(routes.includes('/API/Client/:Slug/TriggerEvent/:EventID'));
  assert.ok(routes.includes('/API/Group/:Slug/TriggerEvent/:EventID'));
  assert.ok(routes.includes('/API/Tag/:Slug/TriggerEvent/:EventID'));
  assert.ok(routes.includes('/API/All/TriggerEvent/:EventID'));
  assert.ok(routes.includes('/API/Dummy/:Slug/Heartbeat'));
  // Check actions name the method that owns them, so every check type shares
  // one route shape and a new one needs no route of its own.
  assert.ok(routes.includes('/API/Monitor/:Slug/:Method/:ActionID'));
  assert.ok(routes.includes('/API/Monitor/:Slug/:Method/:ActionID/:Value'));
  assert.ok(routes.includes('/API/FreeKiosk/:Slug/:CommandID'));
  assert.ok(routes.includes('/API/FreeKiosk/:Slug/:CommandID/:Value'));
  assert.ok(routes.includes('/API/Group/:Slug/FreeKiosk/:CommandID'));
  assert.ok(routes.includes('/API/Group/:Slug/FreeKiosk/:CommandID/:Value'));
  assert.ok(routes.includes('/API/Tag/:Slug/FreeKiosk/:CommandID'));
  assert.ok(routes.includes('/API/Tag/:Slug/FreeKiosk/:CommandID/:Value'));
  assert.ok(routes.includes('/API/All/FreeKiosk/:CommandID'));
  assert.ok(routes.includes('/API/All/FreeKiosk/:CommandID/:Value'));
});

test('OSC TriggerEvent routes delegate to ControlService for every scope', async () => {
  const { handlers, controlCalls } = loadOSC();
  await handlers.message(['/API/Client/stage-left/TriggerEvent/go']);
  await handlers.message(['/API/Group/main/TriggerEvent/go']);
  await handlers.message(['/API/Tag/foh/TriggerEvent/go']);
  await handlers.message(['/API/All/TriggerEvent/go']);
  assert.deepEqual(controlCalls, [
    ['client', 'stage-left', 'go'],
    ['group', 'main', 'go'],
    ['tag', 'foh', 'go'],
    ['all', 'go'],
  ]);
});

test('OSC TriggerEvent surfaces a ControlService failure as an error notification', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Client/bad/TriggerEvent/go']);
  assert.ok(broadcastEvents.some(([event, , level]) => event === 'Notify' && level === 'error'));
});

// Selection was deprecated and removed: the OSC module no longer keeps a
// selection set, so no route may reintroduce one. The HTTP surface is generated
// from this same table (Server/index.ts), so this covers both protocols.
test('OSC exposes no selection routes', () => {
  const { OSC } = loadOSC();
  const routes = OSC.GetRoutes().map((r) => r.Path);
  const selectionRoutes = routes.filter((p) => /\/(?:De)?Select$|^\/API\/Selection\//i.test(p));
  assert.deepEqual(selectionRoutes, [], 'selection routes were deprecated and must stay removed');
});

// node-osc reports an undecodable datagram as an 'error' on the Server, always
// carrying the sender's remote-info. It must stay a warning: one malformed UDP
// packet from anywhere on the network cannot be allowed to take OSC down.
test('OSC absorbs a malformed inbound packet without tearing the server down', () => {
  const { broadcastEvents, handlers } = loadOSC();
  handlers.error(new Error("can't decode incoming message"), { address: '10.0.0.9', port: 5000 });
  assert.deepEqual(
    broadcastEvents.filter(([event]) => event === 'Notify'),
    []
  );
});

// Since node-osc 11 the Server re-emits underlying socket errors too, with no
// remote-info. The `_sock` listener already reports those, so the Server handler
// must not also mislabel them as a bad packet: one socket error, one report.
test('OSC reports a socket error once when the dgram socket is reachable', () => {
  const { broadcastEvents, handlers, socketHandlers } = loadOSC();
  const Err = Object.assign(new Error('bind EADDRINUSE 0.0.0.0:57121'), { code: 'EADDRINUSE' });
  socketHandlers.error(Err);
  handlers.error(Err);
  assert.equal(
    broadcastEvents.filter(([event, , level]) => event === 'Notify' && level === 'error').length,
    1
  );
});

// ...and if a future node-osc drops `_sock`, the Server handler is the only path
// left, so it has to take over rather than swallow the error silently.
test('OSC falls back to the Server error event when the dgram socket is hidden', () => {
  const { broadcastEvents, handlers } = loadOSC({}, { WithSocket: false });
  handlers.error(Object.assign(new Error('bind EADDRINUSE 0.0.0.0:57121'), { code: 'EADDRINUSE' }));
  assert.equal(
    broadcastEvents.filter(([event, , level]) => event === 'Notify' && level === 'error').length,
    1
  );
});

test('OSC force shutdown route emits ShutdownForce broadcast', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Shutdown/Force']);
  assert.ok(broadcastEvents.some(([event]) => event === 'ShutdownForce'));
});

test('with shutdown over OSC and HTTP turned off, neither shutdown route closes the server', async () => {
  const { OSC, handlers, broadcastEvents } = loadOSC({}, { Shutdown: false });
  await handlers.message(['/API/Shutdown']);
  await handlers.message(['/API/Shutdown/Force']);
  assert.ok(!broadcastEvents.some(([event]) => event.startsWith('Shutdown')));
  // The HTTP API answers with what the route says.
  const Route = OSC.GetRoutes().find(({ Path }) => Path === '/API/Shutdown');
  const Answer = await Route.Callback({});
  assert.match(JSON.stringify(Answer), /turned off in ShowTrak Preferences, under Network/);
});

test('OSC dispatches a client route with a valid UUID', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Client/good/WakeOnLAN']);
  assert.ok(
    broadcastEvents.some(
      ([event, action, uuids]) =>
        event === 'OSCBulkAction' && action === 'WOL' && uuids[0] === 'good'
    )
  );
});

test('OSC reports an error notification for an invalid UUID', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Client/bad/WakeOnLAN']);
  assert.ok(broadcastEvents.some(([event, , level]) => event === 'Notify' && level === 'error'));
});

test('OSC dispatches a client route addressed by slug', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  // "stage-left" is not a UUID (Get fails); it resolves via GetBySlug.
  await handlers.message(['/API/Client/stage-left/WakeOnLAN']);
  assert.ok(
    broadcastEvents.some(
      ([event, action, uuids]) =>
        event === 'OSCBulkAction' && action === 'WOL' && uuids[0] === 'good'
    )
  );
});

test('OSC dispatches a tag route addressed by slug', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  // "foh" resolves via the tag slug; its scope (group 1) expands to clients a + b.
  await handlers.message(['/API/Tag/foh/WakeOnLAN']);
  const bulk = broadcastEvents.find(
    ([event, action]) => event === 'OSCBulkAction' && action === 'WOL'
  );
  assert.ok(bulk, 'expected an OSCBulkAction WOL for the tag');
  assert.deepEqual(bulk[2], ['a', 'b']);
});

test('OSC reports an error notification for an invalid tag', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Tag/nope/WakeOnLAN']);
  assert.ok(broadcastEvents.some(([event, , level]) => event === 'Notify' && level === 'error'));
});

test('OSC Tag/RunScript validates script and tag membership', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Tag/foh/RunScript/script1']);
  const bulk = broadcastEvents.find(
    ([event, action]) => event === 'OSCBulkAction' && action === 'ExecuteScript'
  );
  assert.ok(bulk, 'expected an ExecuteScript bulk action');
  assert.deepEqual(bulk[2], ['a', 'b']);
  assert.equal(bulk[3], 'script1');
});

test('OSC dispatches a group route addressed by slug', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  // "main" is non-numeric, so it resolves via the group slug, not GroupID.
  await handlers.message(['/API/Group/main/WakeOnLAN']);
  assert.ok(
    broadcastEvents.some(([event, action]) => event === 'OSCBulkAction' && action === 'WOL')
  );
});

test('OSC RunScript route validates both UUID and script', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Client/good/RunScript/script1']);
  assert.ok(
    broadcastEvents.some(
      ([event, action, uuids, scriptId]) =>
        event === 'OSCBulkAction' &&
        action === 'ExecuteScript' &&
        uuids[0] === 'good' &&
        scriptId === 'script1'
    )
  );

  broadcastEvents.length = 0;
  await handlers.message(['/API/Client/good/RunScript/missing']);
  assert.ok(broadcastEvents.some(([event, , level]) => event === 'Notify' && level === 'error'));
});

test('OSC All/WakeOnLAN broadcasts to every client', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/All/WakeOnLAN']);
  const wol = broadcastEvents.find(
    ([event, action]) => event === 'OSCBulkAction' && action === 'WOL'
  );
  assert.ok(wol);
  assert.deepEqual(wol[2], ['a', 'b', 'c']);
});

test('OSC Group route broadcasts only matching group clients', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  // Numeric "1" resolves as a GroupID (the transitional fallback) and expands to
  // just that group's members, not the whole workspace.
  await handlers.message(['/API/Group/1/WakeOnLAN']);
  const wol = broadcastEvents.find(
    ([event, action]) => event === 'OSCBulkAction' && action === 'WOL'
  );
  assert.ok(wol);
  assert.deepEqual(wol[2], ['a', 'b']);
});

test('OSC Group/RunScript validates script and group', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Group/1/RunScript/script1']);
  assert.ok(
    broadcastEvents.some(
      ([event, action, uuids, scriptId]) =>
        event === 'OSCBulkAction' &&
        action === 'ExecuteScript' &&
        scriptId === 'script1' &&
        Array.isArray(uuids) &&
        uuids.length === 2
    )
  );

  broadcastEvents.length = 0;
  await handlers.message(['/API/Group/999/WakeOnLAN']);
  assert.ok(broadcastEvents.some(([event, , level]) => event === 'Notify' && level === 'error'));
});

test('OSC ignores routes that do not match any registered path', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/Unknown/Route']);
  assert.ok(
    !broadcastEvents.some(
      ([event]) => event === 'OSCBulkAction' || event === 'Notify' || event === 'Shutdown'
    )
  );
});

test('OSC.CreateRoute registers custom routes', () => {
  const { OSC } = loadOSC();
  const before = OSC.GetRoutes().length;
  OSC.CreateRoute('/Custom/:Value', async () => true, 'Custom route');
  assert.equal(OSC.GetRoutes().length, before + 1);
});

test('OSC runs a check action on a monitoring target addressed by slug', async () => {
  const { handlers, actionCalls, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/power.on']);
  assert.deepEqual(actionCalls, [[[4], 'pjlink', 'power.on', {}]]);
  assert.ok(broadcastEvents.some(([event, , level]) => event === 'Notify' && level === 'success'));
});

test('OSC fills an action parameter from the trailing path value', async () => {
  const { handlers, actionCalls } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/input.set/31']);
  // The value lands on the action's FIRST declared parameter, the only one a
  // single-value route can address unambiguously.
  assert.deepEqual(actionCalls, [[[4], 'pjlink', 'input.set', { Input: '31' }]]);
});

test('OSC rejects a value sent to an action that takes none', async () => {
  const { handlers, actionCalls, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/power.on/31']);
  assert.deepEqual(actionCalls, [], 'nothing should reach the device');
  assert.ok(
    broadcastEvents.every(([event, , level]) => !(event === 'Notify' && level === 'success'))
  );
});

test('OSC reports an unknown target or action without touching a device', async () => {
  const { handlers, actionCalls, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Monitor/nope/pjlink/power.on']);
  await handlers.message(['/API/Monitor/proj-sl/pjlink/not-an-action']);
  await handlers.message(['/API/Monitor/proj-sl/not-a-method/power.on']);
  assert.deepEqual(actionCalls, []);
  const errors = broadcastEvents.filter(
    ([event, , level]) => event === 'Notify' && level === 'error'
  );
  assert.equal(errors.length, 3);
});

test("OSC surfaces the projector's own refusal rather than a bare failure", async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/power.off']);
  const error = broadcastEvents.find(([event, , level]) => event === 'Notify' && level === 'error');
  assert.ok(error, 'a refusal must be reported');
  assert.match(String(error[1]), /busy/i);
});

// --- Values as OSC arguments ---------------------------------------------------
// The router dispatches on the address alone; routes that take values also read
// the message's OSC arguments, in the action's declared parameter order. The
// original path-value form keeps working and fills the first parameter.

test('OSC fills every parameter of a multi-value action from OSC arguments', async () => {
  const { handlers, actionCalls, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/snapshot.load', 'Main Show', 3, 2.5]);
  assert.deepEqual(actionCalls, [
    [[4], 'pjlink', 'snapshot.load', { Bank: 'Main Show', Snapshot: 3, Ramp: 2.5 }],
  ]);
  assert.ok(broadcastEvents.some(([event, , level]) => event === 'Notify' && level === 'success'));
});

test('OSC combines a path value with arguments for the parameters after it', async () => {
  const { handlers, actionCalls } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/snapshot.load/Show', 3]);
  assert.deepEqual(actionCalls, [[[4], 'pjlink', 'snapshot.load', { Bank: 'Show', Snapshot: 3 }]]);
});

test('OSC treats an empty-string argument as "use the default"', async () => {
  const { handlers, actionCalls } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/snapshot.load', 'Show', 3, '']);
  assert.deepEqual(actionCalls, [[[4], 'pjlink', 'snapshot.load', { Bank: 'Show', Snapshot: 3 }]]);
});

test('OSC refuses a multi-value action missing a required value', async () => {
  const { handlers, actionCalls, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/snapshot.load/Show']);
  await handlers.message(['/API/Monitor/proj-sl/pjlink/snapshot.load']);
  assert.deepEqual(actionCalls, [], 'nothing should reach the device');
  const errors = broadcastEvents.filter(
    ([event, , level]) => event === 'Notify' && level === 'error'
  );
  assert.equal(errors.length, 2);
  assert.match(String(errors[0][1]), /needs a value for Snapshot/);
  assert.match(String(errors[1][1]), /needs a value for Bank/);
});

test('OSC gathers a trailing list parameter from the remaining arguments', async () => {
  const { handlers, actionCalls } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/memory.program', 4, 1, 2]);
  await handlers.message(['/API/Monitor/proj-sl/pjlink/memory.program', 4, '1, 3']);
  await handlers.message(['/API/Monitor/proj-sl/pjlink/memory.program', 4]);
  assert.deepEqual(actionCalls, [
    [[4], 'pjlink', 'memory.program', { Memory: 4, Screens: [1, 2] }],
    [[4], 'pjlink', 'memory.program', { Memory: 4, Screens: ['1', '3'] }],
    [[4], 'pjlink', 'memory.program', { Memory: 4 }],
  ]);
});

test('OSC fills a single-value action from an argument as well as from the path', async () => {
  const { handlers, actionCalls } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/input.set', 'HDMI 1']);
  await handlers.message(['/API/Monitor/proj-sl/pjlink/input.set/31']);
  assert.deepEqual(actionCalls, [
    [[4], 'pjlink', 'input.set', { Input: 'HDMI 1' }],
    [[4], 'pjlink', 'input.set', { Input: '31' }],
  ]);
});

test('OSC still ignores arguments sent to an action that takes no value', async () => {
  const { handlers, actionCalls } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/power.on', 1, 'extra']);
  assert.deepEqual(actionCalls, [[[4], 'pjlink', 'power.on', {}]]);
});

test("OSC ignores surplus arguments beyond an action's parameters", async () => {
  const { handlers, actionCalls } = loadOSC();
  await handlers.message(['/API/Monitor/proj-sl/pjlink/input.set', '31', 'surplus']);
  assert.deepEqual(actionCalls, [[[4], 'pjlink', 'input.set', { Input: '31' }]]);
});

test('OSC reference lists every action on the plain Monitor route with its argument form', () => {
  const { OSC } = loadOSC();
  const route = OSC.GetRoutes().find((r) => r.Path === '/API/Monitor/:Slug/:Method/:ActionID');
  const values = route.Values.Entries.map((e) => e.Value);
  assert.deepEqual(values, ['pjlink/power.on', 'pjlink/input.set', 'pjlink/snapshot.load']);
  const snapshot = route.Values.Entries.find((e) => e.Value === 'pjlink/snapshot.load');
  assert.match(snapshot.Note, /OSC arguments: <Bank> <Snapshot> \[Ramp\]/);
  const withValue = OSC.GetRoutes().find(
    (r) => r.Path === '/API/Monitor/:Slug/:Method/:ActionID/:Value'
  );
  assert.deepEqual(
    withValue.Values.Entries.map((e) => e.Value),
    ['pjlink/input.set/<Input>', 'pjlink/snapshot.load/<Bank>']
  );
});
