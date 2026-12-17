// How the OSC module's WakeOnLAN routes follow the "Wake on LAN" preference.
// Split out of osc.test.js; the shared loader is in test-support/osc-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadOSC } = require('../test-support/osc-harness');

// --- The Wake on LAN preference ---------------------------------------------
//
// With "Wake on LAN" off in ShowTrak Preferences the desktop, Web UI and Remote
// hide it. The routes used to carry on: they queued the wake for the window to
// send and answered "queued".

const WOL_OFF_MESSAGE = 'Wake on LAN is turned off in ShowTrak Preferences';
const WOL_ROUTES = [
  '/API/Client/good/WakeOnLAN',
  '/API/Client/stage-left/WakeOnLAN',
  '/API/Group/main/WakeOnLAN',
  '/API/Tag/foh/WakeOnLAN',
  '/API/All/WakeOnLAN',
];

for (const Path of WOL_ROUTES) {
  test(`with Wake on LAN turned off, ${Path} queues nothing and says why`, async () => {
    const { handlers, broadcastEvents } = loadOSC({}, { WakeOnLan: false });
    await handlers.message([Path]);

    assert.ok(
      !broadcastEvents.some(([event]) => event === 'OSCBulkAction'),
      'nothing may be queued for the window to send'
    );
    // Reported the way any refused command is: an invalid entry in the OSC/API
    // Debug Terminal carrying the reason, and an error notification.
    const Entry = broadcastEvents.find(([event]) => event === 'DebugTrafficEntry')[1];
    assert.equal(Entry.valid, false);
    assert.equal(Entry.summary, Path);
    assert.equal(Entry.detail, WOL_OFF_MESSAGE);
    assert.ok(
      broadcastEvents.some(
        ([event, message, level]) =>
          event === 'Notify' && level === 'error' && message === `OSC - ${WOL_OFF_MESSAGE}`
      )
    );
    assert.ok(
      !broadcastEvents.some(([event, message]) => event === 'Notify' && /Success/.test(message))
    );
  });
}

test('the WakeOnLAN route callbacks answer a refusal the HTTP side turns into a 400', async () => {
  // The HTTP API calls each route's callback directly (Server/index.ts) and
  // answers 400 OSC_ROUTE_FAILED with the detail whenever `ok` is false.
  const { OSC, broadcastEvents } = loadOSC({}, { WakeOnLan: false });
  const Params = { Slug: 'main' };
  for (const Route of OSC.GetRoutes().filter((R) => R.Path.endsWith('/WakeOnLAN'))) {
    assert.deepEqual(await Route.Callback(Params, { IP: '10.0.0.9' }), {
      ok: false,
      detail: WOL_OFF_MESSAGE,
    });
  }
  assert.ok(!broadcastEvents.some(([event]) => event === 'OSCBulkAction'));
});

test('a preference that was never stored reads as off, as it does everywhere else', async () => {
  for (const Value of [null, 0, '']) {
    const { handlers, broadcastEvents } = loadOSC({}, { WakeOnLan: Value });
    await handlers.message(['/API/All/WakeOnLAN']);
    assert.ok(!broadcastEvents.some(([event]) => event === 'OSCBulkAction'), String(Value));
  }
});

test('turning Wake on LAN off leaves every other route working', async () => {
  const { handlers, broadcastEvents } = loadOSC({}, { WakeOnLan: false });
  await handlers.message(['/API/Client/good/RunScript/script1']);
  assert.ok(
    broadcastEvents.some(
      ([event, action]) => event === 'OSCBulkAction' && action === 'ExecuteScript'
    )
  );
});

test('the WakeOnLAN addresses stay in the OSC/API Reference when the preference is off', () => {
  const { OSC } = loadOSC({}, { WakeOnLan: false });
  const Paths = OSC.GetRoutes().map((Route) => Route.Path);
  for (const Path of [
    '/API/Client/:Slug/WakeOnLAN',
    '/API/Group/:Slug/WakeOnLAN',
    '/API/Tag/:Slug/WakeOnLAN',
    '/API/All/WakeOnLAN',
  ]) {
    assert.ok(Paths.includes(Path), Path);
  }
});

test('the preference is read on every request, so a change applies at once', async () => {
  let Allowed = false;
  const { handlers, broadcastEvents } = loadOSC({
    '../SettingsManager': {
      Manager: { GetValue: async (Key) => (Key === 'SYSTEM_ALLOW_WOL' ? Allowed : null) },
    },
  });
  await handlers.message(['/API/All/WakeOnLAN']);
  assert.ok(!broadcastEvents.some(([event]) => event === 'OSCBulkAction'));
  Allowed = true;
  await handlers.message(['/API/All/WakeOnLAN']);
  assert.ok(
    broadcastEvents.some(([event, action]) => event === 'OSCBulkAction' && action === 'WOL')
  );
});
