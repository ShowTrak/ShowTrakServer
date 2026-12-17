// FreeKioskManager: CRUD, the API key, slugs and group ordering. Commands,
// captures and polling against a fake device are in
// freekiosk-manager-commands.test.js.
//
// Backed by an in-memory DB stub matching on SQL prefixes, the same shape the
// dummy-client manager tests use (test-support/freekiosk-manager-harness.js).
const test = require('node:test');
const assert = require('node:assert/strict');

const { withManager } = require('../test-support/freekiosk-manager-harness');

// ---- Creation -------------------------------------------------------------

test('creates a terminal with sensible defaults', async () => {
  await withManager(async (Manager, db) => {
    const [err, terminal] = await Manager.Create({ Address: '192.168.1.50' });
    assert.equal(err, null);
    assert.equal(terminal.Address, '192.168.1.50');
    assert.equal(terminal.Port, 8080);
    assert.equal(terminal.Interval, 30000);
    assert.equal(terminal.TimeoutMs, 5000);
    assert.equal(terminal.Type, 'freekiosk');
    assert.equal(terminal.Version, 'FreeKiosk');
    // Unknown, not offline: nothing has been polled yet.
    assert.equal(terminal.State, 'IDLE');
    assert.equal(terminal.Online, false);
    assert.equal(db.rows.length, 1);
  });
});

test('a new terminal arms the not-displaying-content alarm and nothing else', async () => {
  await withManager(async (Manager) => {
    const [, terminal] = await Manager.Create({ Address: '10.0.0.5' });
    // A_ only: G_ keys are the per-section monitoring switches, and several are
    // on by default.
    const armed = Object.entries(terminal.Settings).filter(
      ([key, value]) => key.startsWith('A_') && key.endsWith('_On') && value === true
    );
    assert.deepEqual(
      armed.map(([key]) => key),
      ['A_content_displaying_On']
    );
  });
});

test('an address pasted out of a browser is reduced to a bare host', async () => {
  await withManager(async (Manager) => {
    const [err, terminal] = await Manager.Create({ Address: 'http://10.0.0.5:9999/kiosk' });
    assert.equal(err, null);
    // The scheme, the embedded port and the path all have to go: the port has
    // its own field, and a path left on the host corrupts every request line.
    assert.equal(terminal.Address, '10.0.0.5');
    assert.equal(terminal.Port, 8080);
  });
});

test('an unusable address is refused rather than stored', async () => {
  await withManager(async (Manager, db) => {
    for (const address of ['', '   ', 'not a host', 'http://']) {
      const [err] = await Manager.Create({ Address: address });
      assert.match(String(err), /valid IP address or hostname/i, JSON.stringify(address));
    }
    assert.equal(db.rows.length, 0);
  });
});

test('port, interval and timeout are clamped into their supported ranges', async () => {
  await withManager(async (Manager) => {
    const [, low] = await Manager.Create({
      Address: '10.0.0.1',
      Port: 0,
      Interval: 1,
      TimeoutMs: 1,
    });
    assert.equal(low.Port, 8080);
    assert.equal(low.Interval, 5000);
    assert.equal(low.TimeoutMs, 1000);

    const [, high] = await Manager.Create({
      Address: '10.0.0.2',
      Port: 999999,
      Interval: 10 ** 9,
      TimeoutMs: 10 ** 9,
    });
    assert.equal(high.Port, 8080);
    assert.equal(high.Interval, 300000);
    assert.equal(high.TimeoutMs, 30000);
  });
});

// ---- The API key ----------------------------------------------------------

test('the API key is stored but never broadcast', async () => {
  // The snapshot crosses to the Web UI and is stringified into alert history, so
  // a key in it would leak far beyond the machine that holds the show file.
  await withManager(async (Manager, db) => {
    const [, terminal] = await Manager.Create({ Address: '10.0.0.5', ApiKey: 'secret-key' });
    assert.equal(terminal.HasApiKey, true);
    assert.equal(db.rows[0].ApiKey, 'secret-key');
    assert.ok(!JSON.stringify(terminal).includes('secret-key'));
  });
});

test('only the editor read carries the key, and only for one terminal at a time', async () => {
  // The editor has to show the key it is about to let you change, so GetForEditor
  // is the one deliberate exception to the rule above. It has to stay an
  // exception: Get and GetAll feed the tiles and the Web UI push.
  await withManager(async (Manager) => {
    const [, created] = await Manager.Create({ Address: '10.0.0.5', ApiKey: 'secret-key' });

    const [err, forEditor] = await Manager.GetForEditor(created.UUID);
    assert.equal(err, null);
    assert.equal(forEditor.ApiKey, 'secret-key');
    assert.equal(forEditor.HasApiKey, true);

    const [, plain] = await Manager.Get(created.UUID);
    assert.equal('ApiKey' in plain, false);
    const [, all] = await Manager.GetAll();
    assert.ok(!JSON.stringify(all).includes('secret-key'));

    const [missing, none] = await Manager.GetForEditor('no-such-uuid');
    assert.ok(missing);
    assert.equal(none, null);
  });
});

test('an edit that omits the API key leaves it alone', async () => {
  // The editor always sends the field, so this path is what protects any other
  // caller (the SDK, a future bulk edit) from wiping a key it never asked about.
  await withManager(async (Manager, db) => {
    const [, created] = await Manager.Create({ Address: '10.0.0.5', ApiKey: 'secret-key' });
    const [err, updated] = await Manager.Update(created.UUID, { Nickname: 'Renamed' });
    assert.equal(err, null);
    assert.equal(updated.Nickname, 'Renamed');
    assert.equal(updated.HasApiKey, true);
    assert.equal(db.rows[0].ApiKey, 'secret-key');
  });
});

test('clearing the API key takes an explicit flag', async () => {
  await withManager(async (Manager, db) => {
    const [, created] = await Manager.Create({ Address: '10.0.0.5', ApiKey: 'secret-key' });
    const [err, updated] = await Manager.Update(created.UUID, { ClearApiKey: true });
    assert.equal(err, null);
    assert.equal(updated.HasApiKey, false);
    assert.equal(db.rows[0].ApiKey, null);
  });
});

// ---- Slugs ----------------------------------------------------------------

test('a generated slug is derived from the nickname', async () => {
  await withManager(async (Manager) => {
    const [, terminal] = await Manager.Create({ Address: '10.0.0.5', Nickname: 'Lobby Kiosk' });
    assert.equal(terminal.Slug, 'Lobby-Kiosk');
  });
});

test('slugs stay unique within the shared client namespace', async () => {
  await withManager(async (Manager) => {
    const [, first] = await Manager.Create({ Address: '10.0.0.5', Nickname: 'Kiosk' });
    const [, second] = await Manager.Create({ Address: '10.0.0.6', Nickname: 'Kiosk' });
    assert.equal(first.Slug, 'Kiosk');
    assert.equal(second.Slug, 'Kiosk-2');

    const [err] = await Manager.Create({ Address: '10.0.0.7', Slug: 'Kiosk' });
    assert.match(String(err), /already in use/i);
  });
});

test('renaming a terminal to its own slug is not a collision', async () => {
  await withManager(async (Manager) => {
    const [, terminal] = await Manager.Create({ Address: '10.0.0.5', Nickname: 'Kiosk' });
    const [err, updated] = await Manager.Update(terminal.UUID, { Slug: 'Kiosk' });
    assert.equal(err, null);
    assert.equal(updated.Slug, 'Kiosk');
  });
});

test('terminals are addressable by slug, case-insensitively', async () => {
  await withManager(async (Manager) => {
    await Manager.Create({ Address: '10.0.0.5', Nickname: 'Lobby' });
    const found = await Manager.GetBySlug('lobby');
    assert.ok(found);
    assert.equal(found.Nickname, 'Lobby');
    assert.equal(await Manager.GetBySlug('nope'), null);
  });
});

test('rows without a slug are back-filled at boot', async () => {
  const rows = [
    {
      UUID: 'uuid-legacy',
      Nickname: 'Old Kiosk',
      Address: '10.0.0.9',
      Port: 8080,
      ApiKey: null,
      Interval: 30000,
      TimeoutMs: 5000,
      Settings: '{}',
      GroupID: null,
      Weight: 100,
      Slug: null,
      Timestamp: 1,
    },
  ];
  await withManager(async (Manager, db) => {
    await Manager.BackfillSlugs();
    assert.equal(db.rows[0].Slug, 'Old-Kiosk');
  }, rows);
});

// ---- Update / delete ------------------------------------------------------

test('settings round-trip through an update', async () => {
  await withManager(async (Manager) => {
    const [, created] = await Manager.Create({ Address: '10.0.0.5' });
    const [err, updated] = await Manager.Update(created.UUID, {
      Settings: { A_battery_level_On: true, A_battery_level_Op: 'below', A_battery_level_V: 25 },
    });
    assert.equal(err, null);
    assert.equal(updated.Settings.A_battery_level_On, true);
    assert.equal(updated.Settings.A_battery_level_V, 25);
    // A key the alarm schema does not declare must not be carried forward.
    assert.equal('A_not_a_metric_On' in updated.Settings, false);
  });
});

test('deleting removes the row and stops its loop', async () => {
  await withManager(async (Manager, db, events) => {
    const [, created] = await Manager.Create({ Address: '10.0.0.5' });
    const [err, ok] = await Manager.Delete(created.UUID);
    assert.equal(err, null);
    assert.equal(ok, true);
    assert.equal(db.rows.length, 0);
    const [, list] = await Manager.GetAll();
    assert.equal(list.length, 0);
    assert.ok(events.some(([name]) => name === 'FreeKioskTerminalListChanged'));
  });
});

test('operations on an unknown terminal fail cleanly', async () => {
  await withManager(async (Manager) => {
    for (const call of [
      () => Manager.Update('nope', {}),
      () => Manager.Delete('nope'),
      () => Manager.Capture('nope', 'screenshot'),
      () => Manager.GetCameraList('nope'),
    ]) {
      const [err] = await call();
      assert.match(String(err), /not found/i);
    }
    const [getErr, value] = await Manager.Get('nope');
    assert.match(String(getErr), /not found/i);
    assert.equal(value, null);
  });
});

// ---- Group ordering -------------------------------------------------------

test('terminals move between groups on the shared weight scale', async () => {
  await withManager(async (Manager, db) => {
    const [, created] = await Manager.Create({ Address: '10.0.0.5' });
    const [err] = await Manager.SetGroupAndWeight(created.UUID, 3, 20);
    assert.equal(err, null);
    assert.equal(db.rows[0].GroupID, 3);
    assert.equal(db.rows[0].Weight, 20);

    await Manager.MoveGroupToNoGroup(3);
    assert.equal(db.rows[0].GroupID, null);
  });
});

test('a terminal pointing at a deleted group is reconciled to no group', async () => {
  await withManager(async (Manager, db) => {
    const [, created] = await Manager.Create({ Address: '10.0.0.5' });
    await Manager.SetGroupAndWeight(created.UUID, 99, 10);
    await Manager.ReconcileOrphanedGroups([1, 2, 3]);
    assert.equal(db.rows[0].GroupID, null);
  });
});
