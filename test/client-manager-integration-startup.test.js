// ClientManager against a real SQLite database: the start-up window. A newly
// connected client holds its critical-hardware guards for
// CLIENT_STARTUP_GRACE_MS, hardware it has not reported yet is unknown rather
// than missing, and an SDK client's own report is never held back.
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadClientManager, markStarted } = require('../test-support/client-manager-harness');
const { CLIENT_STARTUP_GRACE_MS } = require('../dist/Modules/Config/constants');

// The window this covers is the first few seconds of a connection. The client's
// heartbeat lands immediately and its USB, display and application reports
// follow a second apart, so between them the server holds guards for hardware
// it has been told nothing about. Judging that silence as "missing" marked every
// client degraded on connect, and at server start, with the whole rig
// connecting at once, that arrived as a wave of alerts for faults that did not
// exist.
test('hardware a client has not reported yet is unknown, not missing', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('booth-1');

  // Establish the guards from a live report, the way an operator marks them.
  await Manager.SetUSBDeviceList('booth-1', [
    { SerialNumber: 'S1', ManufacturerName: 'Acme', ProductName: 'Dongle' },
  ]);
  await Manager.SetDisplayList('booth-1', [
    { DisplayID: '100', Label: 'Primary', Width: 1920, Height: 1080, RefreshRate: 60 },
  ]);
  await Manager.MarkUSBDeviceCritical('booth-1', { SerialNumber: 'S1' });
  await Manager.MarkDisplayCritical('booth-1', { DisplayID: '100' });

  let [, client] = await Manager.Get('booth-1');
  markStarted(client);
  assert.equal(client.Degraded, false);

  // The server restarts (or the client reconnects): the heartbeat arrives, the
  // hardware reports have not. Started long enough ago that the start-up window
  // is not what is holding the fault back; only the missing evidence is.
  client.SetOnline(false);
  markStarted(client);
  assert.equal(client.Degraded, false, 'silence about a device is not a report that it is gone');
  assert.deepEqual(client.DegradedWarnings, []);
  // Suppressing the fault must not mean lying about the connection: the client
  // is genuinely connected and still says so.
  assert.equal(client.Online, true);

  // Reporting displays proves nothing about USB: the gates are per-domain.
  await Manager.SetDisplayList('booth-1', [
    { DisplayID: '100', Label: 'Primary', Width: 1920, Height: 1080, RefreshRate: 60 },
  ]);
  [, client] = await Manager.Get('booth-1');
  assert.equal(client.Degraded, false);

  // The first real USB report is judged the moment it lands: the dongle really
  // is gone, so this is a fault seconds into the connection, not a missed one.
  await Manager.SetUSBDeviceList('booth-1', []);
  [, client] = await Manager.Get('booth-1');
  assert.equal(client.Degraded, true);
  assert.ok(client.DegradedWarnings.includes('Missing USB Device'));
});

// The other half of the start-up problem. Once a machine's telemetry DOES
// arrive, the report is accurate: the show software genuinely is not running
// yet, because the machine finished booting ten seconds ago. That is a true
// observation of a state that is about to fix itself, and at rig power-up it
// arrives from every machine at once.
test('a critical application missing during the start-up window reads as starting up, not degraded', async () => {
  const { Manager, events } = await loadClientManager();
  await Manager.Create('stage-1');
  await Manager.MarkApplicationCritical('stage-1', { Name: 'QLab' });

  const [, client] = await Manager.Get('stage-1');
  client.SetOnline(true);

  // First successful sample: QLab is not up yet.
  await Manager.SetRunningApplications('stage-1', {
    SampledAt: Date.now(),
    TotalCount: 1,
    Truncated: false,
    Items: [{ Name: 'Finder', Count: 1 }],
    Status: { State: 'ok', Message: null, Platform: 'darwin' },
  });

  assert.equal(client.Initialising, true, 'the machine is still coming up');
  assert.equal(client.Degraded, false, 'so the fault is held rather than published');
  assert.deepEqual(client.DegradedWarnings, []);
  // The connection itself is never in doubt, and is never misreported.
  assert.equal(client.Online, true);

  // QLab launches inside the window: the fault existed, was never announced,
  // and is now simply gone. This is the alert that used to fire at every show
  // start-up for every machine on the rig.
  await Manager.SetRunningApplications('stage-1', {
    SampledAt: Date.now(),
    TotalCount: 2,
    Truncated: false,
    Items: [
      { Name: 'Finder', Count: 1 },
      { Name: 'QLab', Count: 1 },
    ],
    Status: { State: 'ok', Message: null, Platform: 'darwin' },
  });
  assert.equal(client.Initialising, false);
  assert.equal(client.Degraded, false);

  // A machine that is still missing it when the window closes is a real fault,
  // and is published as one; this is the case the window must not swallow.
  await Manager.SetRunningApplications('stage-1', {
    SampledAt: Date.now(),
    TotalCount: 1,
    Truncated: false,
    Items: [{ Name: 'Finder', Count: 1 }],
    Status: { State: 'ok', Message: null, Platform: 'darwin' },
  });
  assert.equal(client.Initialising, true);
  client.OnlineSince = Date.now() - CLIENT_STARTUP_GRACE_MS - 1;
  client._refreshClientHealthState();
  assert.equal(client.Initialising, false);
  assert.equal(client.Degraded, true);
  assert.ok(client.DegradedWarnings.includes('Monitored Application Issue'));
  assert.ok(events.includes('ClientUpdated'));
});

test('an SDK client reporting its own degraded state is never held by the start-up window', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('integrated-1');

  const [, client] = await Manager.Get('integrated-1');
  client.SetOnline(true);

  // Inferred faults are held while a machine boots because we deduced them.
  // This one is not deduced: the client itself is saying so, and it knows.
  const [stateErr] = await Manager.SetIntegratedState(
    'integrated-1',
    'DEGRADED',
    'Show file missing'
  );
  assert.equal(stateErr, null);
  assert.equal(client.Degraded, true);
  assert.equal(client.Initialising, false);
  assert.ok(client.DegradedWarnings.includes('Show file missing'));
});

test('a display topology reported before the client dropped is not reused after it returns', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('booth-2');

  await Manager.SetDisplayList('booth-2', [
    { DisplayID: '100', Label: 'Primary', Width: 1920, Height: 1080, RefreshRate: 60 },
  ]);
  await Manager.MarkDisplayCritical('booth-2', { DisplayID: '100' });

  let [, client] = await Manager.Get('booth-2');
  markStarted(client);
  client.SetOnline(false);
  markStarted(client);

  // The stored list still describes the previous session. It is neither trusted
  // (which would hide a projector unplugged during the reboot) nor treated as
  // absent (which would alert on hardware that is about to report in fine).
  assert.equal(client.Degraded, false);

  await Manager.SetDisplayList('booth-2', []);
  [, client] = await Manager.Get('booth-2');
  assert.equal(client.Degraded, true);
  assert.ok(client.DegradedWarnings.includes('Missing Display'));
});

// A client can connect before the list is first loaded, and stays connected
// while another show is opened. Both replace its entry with one that knows
// nothing of the connection, so whoever holds what a connection said only once
// is told when to put it back.
test('loading the client list says so once the new entries are the ones in use', async () => {
  const { Manager, events } = await loadClientManager();
  await Manager.Create('booth-1');
  const [, Before] = await Manager.Get('booth-1');
  await Manager.SetTransport('booth-1', { Encrypted: true, Block: null });
  assert.equal(Before.Encrypted, true);

  await Manager.ClearCache();
  events.length = 0;
  await Manager.GetAll();
  const [, After] = await Manager.Get('booth-1');
  assert.notEqual(After, Before);
  assert.equal(After.Encrypted, null);
  assert.deepEqual(events, ['ClientListChanged', 'ClientListLoaded']);

  await Manager.SetTransport('booth-1', { Encrypted: true, Block: null });
  const [, Listed] = await Manager.GetAll();
  assert.equal(Listed.find((Entry) => Entry.UUID === 'booth-1').Encrypted, true);

  // Read once, not on every request for the list.
  events.length = 0;
  await Manager.GetAll();
  assert.ok(!events.includes('ClientListLoaded'));
});

test('everybody asking for the client list at once waits for one load of it', async () => {
  const { Manager, events } = await loadClientManager();
  await Manager.Create('booth-1');
  await Manager.ClearCache();
  events.length = 0;
  const [, [, First], [, Second]] = await Promise.all([
    Manager.WhenLoaded(),
    Manager.GetAll(),
    Manager.GetAll(),
  ]);
  assert.equal(First[0], Second[0]);
  assert.equal(events.filter((Event) => Event === 'ClientListLoaded').length, 1);
  // Loaded: nothing to wait for, and nothing is replaced.
  await Manager.WhenLoaded();
  const [, Again] = await Manager.GetAll();
  assert.equal(Again[0], First[0]);
});

test('a load overtaken by another show being opened does not bring the old one back', async () => {
  const { Manager, DB } = await loadClientManager();
  await Manager.Create('old-show');
  await Manager.ClearCache();
  const Overtaken = Manager.GetAll();
  await Manager.ClearCache();
  await DB.Run('DELETE FROM Clients');
  await Overtaken;
  const [, List] = await Manager.GetAll();
  assert.deepEqual(
    List.map((Entry) => Entry.UUID),
    []
  );
});
