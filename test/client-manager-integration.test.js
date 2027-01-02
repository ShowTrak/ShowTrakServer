// ClientManager against a real SQLite database in a throwaway directory
// (test-support/client-manager-harness.js): creating, fetching, updating and
// deleting clients, heartbeats, groups and ordering, and timeouts.
//
// The other integration tests are split by topic:
//   client-manager-integration-usb-displays.test.js  USB devices and displays
//   client-manager-integration-startup.test.js       the start-up window
//   client-manager-integration-replace.test.js       ReplaceClient and unassigned slots
//   client-manager-integration-telemetry.test.js     incremental telemetry
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadClientManager } = require('../test-support/client-manager-harness');

test('ClientManager creates, fetches, updates, and deletes clients', async () => {
  const { Manager, DB, events } = await loadClientManager();

  // Create a client and confirm it lands in cache + DB.
  const [createErr] = await Manager.Create('uuid-1');
  assert.equal(createErr, null);
  assert.equal(await Manager.Exists('uuid-1'), true);

  // Duplicate create is rejected.
  const [dupErr] = await Manager.Create('uuid-1');
  assert.match(String(dupErr), /already exists/i);

  // Get returns a Client object.
  const [getErr, client] = await Manager.Get('uuid-1');
  assert.equal(getErr, null);
  assert.equal(client.UUID, 'uuid-1');

  // Update applies nickname + group changes.
  const [updErr, updated] = await Manager.Update('uuid-1', { Nickname: 'Booth PC', GroupID: null });
  assert.equal(updErr, null);
  assert.equal(updated.Nickname, 'Booth PC');

  // Updating a missing client fails.
  await Manager.Update('uuid-1', { MultiviewScreen: 2, RemoteDesktopScreen: 3 });
  await Manager.Update('uuid-1', { RemoteDesktopScreen: null });
  const [, rows] = await DB.All('SELECT MultiviewScreen, RemoteDesktopScreen FROM Clients');
  assert.deepEqual({ ...rows[0] }, { MultiviewScreen: 2, RemoteDesktopScreen: null });

  // Whether its screen can be seen is kept, as far as the client itself has said so.
  const Seen = async (RemoteDesktop, Remember) => {
    assert.deepEqual(await Manager.SetRemoteDesktop('uuid-1', RemoteDesktop, Remember), [
      null,
      true,
    ]);
    return (await DB.All('SELECT RemoteDesktopSeen AS Seen FROM Clients'))[1][0].Seen;
  };
  assert.equal(await Seen({ Available: true }, true), 1);
  assert.equal(await Seen({ Available: false, Reason: 'client-disabled' }, false), 1);
  assert.equal(await Seen(null, false), 1);
  assert.equal(await Seen({ Available: false, Reason: 'client-disabled' }, true), 0);

  const [missErr] = await Manager.Update('nope', { Nickname: 'x' });
  assert.match(String(missErr), /not found/i);

  // Delete removes from cache + DB.
  const [delErr] = await Manager.Delete('uuid-1');
  assert.equal(delErr, null);
  assert.equal(await Manager.Exists('uuid-1'), false);

  assert.ok(events.includes('ClientListChanged'));
});

test('ClientManager hydrates a heartbeat from the database when uncached', async () => {
  const { Manager, DB } = await loadClientManager();

  // Insert directly into the DB (not via cache) then send a heartbeat.
  await DB.Run('INSERT INTO Clients (UUID, Hostname, Timestamp) VALUES (?, ?, ?)', [
    'hb-1',
    'host',
    Date.now(),
  ]);

  const [err, msg] = await Manager.Heartbeat(
    'hb-1',
    { Version: '2.0', Vitals: { CPU: {} } },
    '10.0.0.5'
  );
  assert.equal(err, null);
  assert.match(msg, /processed/i);

  const [, client] = await Manager.Get('hb-1');
  assert.equal(client.Online, true);
  assert.equal(client.IP, '10.0.0.5');
  assert.equal(client.Version, '2.0');

  // Heartbeat for a totally unknown client reports invalid.
  const [, invalidMsg] = await Manager.Heartbeat('ghost', { Vitals: {} }, '1.1.1.1');
  assert.equal(invalidMsg, null);
});

test('ClientManager manages groups, ordering, and reconciliation', async () => {
  const { Manager, DB } = await loadClientManager();
  await Manager.Create('c1');
  await Manager.Create('c2');

  // Assign both to a group via direct DB + cache update.
  const [, c1] = await Manager.Get('c1');
  const [, c2] = await Manager.Get('c2');
  await c1.SetGroupID(7);
  await c2.SetGroupID(7);

  const inGroup = await Manager.GetClientsInGroup(7);
  assert.equal(inGroup.length, 2);

  // MoveGroupToNoGroup clears the assignment.
  const [moveErr, moved] = await Manager.MoveGroupToNoGroup(7);
  assert.equal(moveErr, null);
  assert.equal(moved, 2);
  assert.equal((await Manager.GetClientsInGroup(7)).length, 0);

  // Invalid GroupID is rejected.
  assert.match(String((await Manager.MoveGroupToNoGroup('abc'))[0]), /invalid/i);

  // Reassign and reconcile orphans (only group 7 valid -> others to null).
  // Re-fetch from the cache since MoveGroupToNoGroup may have rebuilt it.
  const [, c1c] = await Manager.Get('c1');
  const [, c2c] = await Manager.Get('c2');
  await c1c.SetGroupID(7);
  await c2c.SetGroupID(99);
  const [, changed] = await Manager.ReconcileOrphanedGroups([7]);
  assert.equal(changed, 1);

  // SetGroupOrder assigns increasing weights.
  const [orderErr] = await Manager.SetGroupOrder(7, ['c1', 'c2']);
  assert.equal(orderErr, null);
  const [, c1b] = await Manager.Get('c1');
  const [, c2b] = await Manager.Get('c2');
  assert.equal(c1b.Weight < c2b.Weight, true);

  // SetGroupOrderWithWeights honors explicit weights and validates input.
  const [weightErr] = await Manager.SetGroupOrderWithWeights(7, ['c1', 'c2'], [50, 60]);
  assert.equal(weightErr, null);
  assert.match(String((await Manager.SetGroupOrderWithWeights(7, ['c1'], [1, 2]))[0]), /mismatch/i);
  assert.match(String((await Manager.SetGroupOrder(7, 'bad'))[0]), /invalid/i);

  // GetAll returns the cached clients.
  const [, all] = await Manager.GetAll();
  assert.equal(all.length, 2);

  await Manager.ClearCache();
  void DB;
});

test('moving several clients at once announces the list change once', async () => {
  // Each ClientListChanged re-sends the whole list to every renderer; a drag
  // of K clients used to send it K+1 times.
  const { Manager, events } = await loadClientManager();
  for (const UUID of ['m1', 'm2', 'm3', 'm4']) await Manager.Create(UUID);
  // Loaded first: a first load announces the list itself, which is not under test.
  await Manager.GetAll();
  const ListChanges = () => events.filter((E) => E === 'ClientListChanged').length;

  let Before = ListChanges();
  await Manager.SetGroupOrder(3, ['m1', 'm2', 'm3', 'm4']);
  assert.equal(ListChanges() - Before, 1, 'SetGroupOrder');
  for (const UUID of ['m1', 'm2', 'm3', 'm4'])
    assert.equal((await Manager.Get(UUID))[1].GroupID, 3);

  Before = ListChanges();
  await Manager.SetGroupOrderWithWeights(4, ['m1', 'm2', 'm3'], [5, 6, 7]);
  assert.equal(ListChanges() - Before, 1, 'SetGroupOrderWithWeights');

  Before = ListChanges();
  const [, Changed] = await Manager.ReconcileOrphanedGroups([3]);
  assert.equal(Changed, 3);
  assert.equal(ListChanges() - Before, 1, 'ReconcileOrphanedGroups');

  Before = ListChanges();
  await Manager.ReconcileOrphanedGroups([3]);
  assert.equal(ListChanges() - Before, 0, 'nothing to reconcile, nothing announced');

  // A single, direct move still announces itself.
  Before = ListChanges();
  await (await Manager.Get('m1'))[1].SetGroupID(9);
  assert.equal(ListChanges() - Before, 1);
  await Manager.ClearCache();
});

test('ClientManager.Timeout marks a client offline', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('t1');
  const [, client] = await Manager.Get('t1');
  client.SetOnline(true);
  await Manager.Timeout('t1');
  assert.equal(client.Online, false);

  // Timeout on a missing client is a no-op (no throw).
  await Manager.Timeout('does-not-exist');
});

test('ClientManager.Delete removes the client and every critical row atomically', async () => {
  const { Manager, DB } = await loadClientManager();

  await Manager.Create('purge-me');
  await Manager.SetUSBDeviceList('purge-me', [
    { SerialNumber: 'SER-1', ManufacturerName: 'Acme', ProductName: 'Drive' },
  ]);
  await Manager.MarkUSBDeviceCritical('purge-me', { SerialNumber: 'SER-1' });
  await Manager.MarkUSBNameCritical('purge-me', { ManufacturerName: 'Acme', ProductName: 'Drive' });
  await Manager.MarkApplicationCritical('purge-me', { Name: 'Spotify' });
  await Manager.MarkDisplayCritical('purge-me', { DisplayID: 'DISP-1' });

  const [delErr] = await Manager.Delete('purge-me');
  assert.equal(delErr, null);
  assert.equal(await Manager.Exists('purge-me'), false);

  // The client row and all four critical tables must be clear for this UUID.
  for (const table of [
    'Clients',
    'CriticalUSBDevices',
    'CriticalUSBDeviceNames',
    'CriticalApplications',
    'CriticalDisplays',
  ]) {
    const [, row] = await DB.Get(`SELECT UUID FROM ${table} WHERE UUID = ?`, ['purge-me']);
    assert.equal(row, undefined, `${table} should have no rows left for the deleted client`);
  }
});

test('ClientManager.Get adopts an uncached client into the cache so callers share one instance', async () => {
  const { Manager, DB } = await loadClientManager();

  // Insert straight into the DB so the client is absent from the cache.
  await DB.Run('INSERT INTO Clients (UUID, Hostname, Timestamp) VALUES (?, ?, ?)', [
    'adopt-1',
    'host',
    Date.now(),
  ]);

  const [firstErr, first] = await Manager.Get('adopt-1');
  assert.equal(firstErr, null);

  // Runtime-only mutation on the hydrated instance.
  first.SetOnline(true);

  // A second Get must return the same adopted instance, carrying the mutation,
  // proving Get cached the hydrated client rather than returning a fresh orphan.
  const [secondErr, second] = await Manager.Get('adopt-1');
  assert.equal(secondErr, null);
  assert.equal(second, first);
  assert.equal(second.Online, true);
});
