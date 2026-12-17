// The OSC module's FreeKiosk routes (send an allowlisted command to a terminal,
// a group, a tag or all of them) and the values the OSC/API Reference documents
// for each route. Split out of osc.test.js; the shared loader is in
// test-support/osc-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadOSC } = require('../test-support/osc-harness');

// --- FreeKiosk commands -------------------------------------------------------

const successNotified = (events) =>
  events.some(([event, , level]) => event === 'Notify' && level === 'success');
const errorNotices = (events) =>
  events.filter(([event, , level]) => event === 'Notify' && level === 'error');

test('OSC reboots a FreeKiosk terminal addressed by slug', async () => {
  const { handlers, kioskCalls, broadcastEvents } = loadOSC();
  await handlers.message(['/API/FreeKiosk/lobby-tablet/reboot']);
  assert.deepEqual(kioskCalls, [[['kiosk-1'], 'reboot', {}]]);
  assert.ok(successNotified(broadcastEvents));
});

test('OSC fills a FreeKiosk level from the trailing value, through the real validator', async () => {
  const { handlers, kioskCalls } = loadOSC();
  await handlers.message(['/API/FreeKiosk/lobby-tablet/brightness/40.6']);
  // The validator rounds and types it exactly as it does for the view modal.
  assert.deepEqual(kioskCalls, [[['kiosk-1'], 'brightness', { value: 41 }]]);
});

test('OSC refuses an out-of-range or missing FreeKiosk level without touching the device', async () => {
  const { handlers, kioskCalls, broadcastEvents } = loadOSC();
  await handlers.message(['/API/FreeKiosk/lobby-tablet/volume/150']);
  await handlers.message(['/API/FreeKiosk/lobby-tablet/volume/loud']);
  await handlers.message(['/API/FreeKiosk/lobby-tablet/volume']);
  assert.deepEqual(kioskCalls, []);
  const errors = errorNotices(broadcastEvents);
  assert.equal(errors.length, 3);
  assert.match(String(errors[0][1]), /between 0 and 100/);
  assert.match(String(errors[2][1]), /needs a value/);
});

test('OSC rejects a value sent to a FreeKiosk command that takes none', async () => {
  const { handlers, kioskCalls, broadcastEvents } = loadOSC();
  await handlers.message(['/API/FreeKiosk/lobby-tablet/reboot/now']);
  assert.deepEqual(kioskCalls, []);
  assert.match(String(errorNotices(broadcastEvents)[0][1]), /takes no value/);
});

test('OSC only sends FreeKiosk commands on the allowlist', async () => {
  // /api/js would run arbitrary JavaScript in the kiosk WebView; it must stay
  // unreachable by any spelling, exactly as it is from the UI.
  const { handlers, kioskCalls, broadcastEvents } = loadOSC();
  await handlers.message(['/API/FreeKiosk/lobby-tablet/js']);
  await handlers.message(['/API/FreeKiosk/lobby-tablet/api/js']);
  await handlers.message(['/API/FreeKiosk/nope/reboot']);
  assert.deepEqual(kioskCalls, []);
  // `api/js` lands on the value route as command "api", which is refused too.
  assert.equal(errorNotices(broadcastEvents).length, 3);
});

test("OSC surfaces the terminal's own refusal of a FreeKiosk command", async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/FreeKiosk/lobby-tablet/lock']);
  const [error] = errorNotices(broadcastEvents);
  assert.ok(error, 'a refusal must be reported');
  assert.match(String(error[1]), /Device Owner/);
  assert.ok(!successNotified(broadcastEvents));
});

test('OSC sends a FreeKiosk command to every terminal in a group, and only those', async () => {
  const { handlers, kioskCalls, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Group/main/FreeKiosk/reboot']);
  await handlers.message(['/API/Group/1/FreeKiosk/brightness/40']);
  assert.deepEqual(kioskCalls, [
    [['kiosk-1', 'kiosk-2'], 'reboot', {}],
    [['kiosk-1', 'kiosk-2'], 'brightness', { value: 40 }],
  ]);
  assert.ok(successNotified(broadcastEvents));
});

test('OSC sends a FreeKiosk command to every terminal a tag covers', async () => {
  const { handlers, kioskCalls } = loadOSC();
  // "foh" scopes group 1, which holds kiosk-1 and kiosk-2.
  await handlers.message(['/API/Tag/foh/FreeKiosk/screen.off']);
  await handlers.message(['/API/Tag/5/FreeKiosk/volume/20']);
  assert.deepEqual(kioskCalls, [
    [['kiosk-1', 'kiosk-2'], 'screen.off', {}],
    [['kiosk-1', 'kiosk-2'], 'volume', { value: 20 }],
  ]);
});

test('OSC sends a FreeKiosk command to every terminal over the All route', async () => {
  const { handlers, kioskCalls, broadcastEvents } = loadOSC();
  await handlers.message(['/API/All/FreeKiosk/wake']);
  await handlers.message(['/API/All/FreeKiosk/brightness/40']);
  assert.deepEqual(kioskCalls, [
    [['kiosk-1', 'kiosk-2', 'kiosk-3'], 'wake', {}],
    [['kiosk-1', 'kiosk-2', 'kiosk-3'], 'brightness', { value: 40 }],
  ]);
  assert.ok(successNotified(broadcastEvents));
});

test('OSC All/FreeKiosk refuses when there are no terminals', async () => {
  const { handlers, kioskCalls, broadcastEvents } = loadOSC({
    '../FreeKioskManager': {
      Manager: {
        GetAll: async () => [null, []],
        SendCommand: async () => [null, { Total: 0, Succeeded: 0, Failed: 0, Results: [] }],
      },
    },
  });
  await handlers.message(['/API/All/FreeKiosk/reboot']);
  assert.deepEqual(kioskCalls, []);
  assert.match(String(errorNotices(broadcastEvents)[0][1]), /No FreeKiosk terminals$/);
});

test('OSC group/tag FreeKiosk routes refuse unknown targets, bad commands and empty sets', async () => {
  const { handlers, kioskCalls, broadcastEvents } = loadOSC({
    '../GroupManager': {
      Manager: {
        Get: async () => [null, null],
        GetBySlug: async (slug) =>
          slug === 'empty' ? { GroupID: 9, Title: 'Empty', Slug: 'empty' } : null,
      },
    },
  });
  await handlers.message(['/API/Group/nope/FreeKiosk/reboot']);
  await handlers.message(['/API/Tag/nope/FreeKiosk/reboot']);
  await handlers.message(['/API/Tag/foh/FreeKiosk/js']);
  await handlers.message(['/API/Tag/foh/FreeKiosk/volume/150']);
  await handlers.message(['/API/Group/empty/FreeKiosk/reboot']);
  assert.deepEqual(kioskCalls, []);
  const errors = errorNotices(broadcastEvents).map(([, detail]) => String(detail));
  assert.equal(errors.length, 5);
  assert.match(errors[0], /Invalid Group "nope"/);
  assert.match(errors[1], /Invalid Tag "nope"/);
  assert.match(errors[2], /Unknown FreeKiosk command/);
  assert.match(errors[3], /between 0 and 100/);
  assert.match(errors[4], /No FreeKiosk terminals in group "Empty"/);
});

test('OSC names each refusing terminal when a group FreeKiosk command partly fails', async () => {
  const { handlers, broadcastEvents } = loadOSC();
  await handlers.message(['/API/Group/main/FreeKiosk/lock']);
  const [error] = errorNotices(broadcastEvents);
  assert.ok(error, 'a partial failure must be reported');
  assert.match(String(error[1]), /2 FreeKiosk terminals in group "Main" \(main\) \(1 failed\)/);
  assert.match(String(error[1]), /"lobby-tablet": Needs Device Owner/);
  assert.doesNotMatch(String(error[1]), /bar-tablet/);
});

// --- Documented values --------------------------------------------------------

test('the FreeKiosk routes document every allowlisted command, split by whether it takes a value', () => {
  const { OSC } = loadOSC();
  const { FREEKIOSK_COMMANDS } = require('../dist/Modules/FreeKiosk/commands');
  const byPath = new Map(OSC.GetRoutes().map((r) => [r.Path, r]));
  const bare = byPath.get('/API/FreeKiosk/:Slug/:CommandID').Values;
  const valued = byPath.get('/API/FreeKiosk/:Slug/:CommandID/:Value').Values;

  // The plain route takes every command (a value can ride as an OSC argument);
  // the path-value route only those that take one.
  assert.deepEqual(
    bare.Entries.map((e) => e.Value).sort(),
    FREEKIOSK_COMMANDS.map((c) => c.ID).sort()
  );
  assert.deepEqual(
    valued.Entries.map((e) => e.Value.split('/')[0]).sort(),
    FREEKIOSK_COMMANDS.filter((c) => c.Params && c.Params.length)
      .map((c) => c.ID)
      .sort()
  );
  assert.ok(bare.Entries.some((e) => e.Value === 'reboot'));
  assert.ok(valued.Entries.some((e) => e.Value === 'brightness/<0-100>'));
  assert.match(bare.Entries.find((e) => e.Value === 'brightness').Note, /OSC argument: <0-100>/);
  // A WebView-only command says so, since it is refused in the other modes.
  assert.match(bare.Entries.find((e) => e.Value === 'reload').Note, /WebView mode only/);
});

test('the Monitor routes document every declared action from the method catalogue', () => {
  const { OSC } = loadOSC();
  const byPath = new Map(OSC.GetRoutes().map((r) => [r.Path, r]));
  assert.deepEqual(
    byPath.get('/API/Monitor/:Slug/:Method/:ActionID').Values.Entries.map((e) => e.Value),
    ['pjlink/power.on', 'pjlink/input.set', 'pjlink/snapshot.load']
  );
  assert.deepEqual(
    byPath.get('/API/Monitor/:Slug/:Method/:ActionID/:Value').Values.Entries.map((e) => e.Value),
    ['pjlink/input.set/<Input>', 'pjlink/snapshot.load/<Bank>']
  );
});

test('route value catalogues survive the JSON clone that ships them to the renderer', () => {
  const { OSC } = loadOSC();
  const cloned = JSON.parse(JSON.stringify(OSC.GetRoutes()));
  const kiosk = cloned.find((r) => r.Path === '/API/FreeKiosk/:Slug/:CommandID');
  assert.ok(kiosk.Values.Entries.length > 0);
  // Routes whose values are the operator's own data carry no catalogue.
  assert.equal(cloned.find((r) => r.Path === '/API/All/WakeOnLAN').Values, undefined);
});

test('OSC takes a FreeKiosk value from the first OSC argument', async () => {
  const { handlers, kioskCalls } = loadOSC();
  await handlers.message(['/API/FreeKiosk/lobby-tablet/brightness', 40]);
  await handlers.message(['/API/Group/main/FreeKiosk/volume', '25']);
  assert.deepEqual(kioskCalls, [
    [['kiosk-1'], 'brightness', { value: 40 }],
    [['kiosk-1', 'kiosk-2'], 'volume', { value: 25 }],
  ]);
});

test('OSC prefers the FreeKiosk path value over an argument, and a no-value command ignores arguments', async () => {
  const { handlers, kioskCalls } = loadOSC();
  await handlers.message(['/API/FreeKiosk/lobby-tablet/brightness/60', 10]);
  await handlers.message(['/API/FreeKiosk/lobby-tablet/reboot', 1]);
  assert.deepEqual(kioskCalls, [
    [['kiosk-1'], 'brightness', { value: 60 }],
    [['kiosk-1'], 'reboot', {}],
  ]);
});
