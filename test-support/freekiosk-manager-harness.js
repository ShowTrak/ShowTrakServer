// Loads the compiled FreeKioskManager with its DB, Broadcast and Logger stubbed,
// for the freekiosk-manager*.test.js files. `withManager(run, rows)` hands a
// test a freshly loaded, initialised manager, the DB stub (whose `rows` array
// is the FreeKioskTerminals table) and the broadcast events, and shuts the
// manager down afterwards.
//
// The DB stub is in-memory and matches on SQL prefixes, the same shape the
// dummy-client manager tests use.
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

function createLoggerStub() {
  return { debug: () => {}, error: () => {}, log: () => {}, warn: () => {} };
}

function createDbStub(rows = []) {
  return {
    rows,
    Manager: {
      All: async (sql) => {
        const text = String(sql);
        if (text.includes('FROM FreeKioskTerminals')) {
          return [null, rows.map((r) => ({ ...r }))];
        }
        // The slug service sweeps every client-namespace table; the rest are empty.
        return [null, []];
      },
      Run: async (sql, params) => {
        const text = String(sql);
        if (text.startsWith('INSERT INTO FreeKioskTerminals')) {
          rows.push({
            UUID: params[0],
            Nickname: params[1],
            Address: params[2],
            Port: params[3],
            ApiKey: params[4],
            Interval: params[5],
            TimeoutMs: params[6],
            Settings: params[7],
            GroupID: params[8],
            Weight: params[9],
            Slug: params[10],
            Timestamp: params[11],
          });
        } else if (text.startsWith('UPDATE FreeKioskTerminals SET Nickname')) {
          const row = rows.find((r) => r.UUID === params[7]);
          if (row) {
            row.Nickname = params[0];
            row.Address = params[1];
            row.Port = params[2];
            row.Interval = params[3];
            row.TimeoutMs = params[4];
            row.Settings = params[5];
            row.GroupID = params[6];
          }
        } else if (text.startsWith('UPDATE FreeKioskTerminals SET ApiKey')) {
          const row = rows.find((r) => r.UUID === params[1]);
          if (row) row.ApiKey = params[0];
        } else if (text.startsWith('UPDATE FreeKioskTerminals SET Slug')) {
          const row = rows.find((r) => r.UUID === params[1]);
          if (row) row.Slug = params[0];
        } else if (text.startsWith('UPDATE FreeKioskTerminals SET GroupID = ?, Weight')) {
          const row = rows.find((r) => r.UUID === params[2]);
          if (row) {
            row.GroupID = params[0];
            row.Weight = params[1];
          }
        } else if (text.startsWith('UPDATE FreeKioskTerminals SET GroupID = ? WHERE')) {
          const row = rows.find((r) => r.UUID === params[1]);
          if (row) row.GroupID = null;
        } else if (text.startsWith('DELETE FROM FreeKioskTerminals')) {
          const idx = rows.findIndex((r) => r.UUID === params[0]);
          if (idx !== -1) rows.splice(idx, 1);
        }
        return [null, { changes: 1 }];
      },
      RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
    },
  };
}

function loadManager(dbStub, events) {
  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'FreeKioskManager', 'index.js');
  // The Slug service lives in a sibling module, so loadWithMocks (which only
  // clears the target module's own directory) will not reset it. Clear it here
  // so it re-binds to THIS test's DB stub rather than one an earlier test left.
  delete require.cache[require.resolve('../dist/Modules/Slug/index.js')];
  return loadWithMocks(modulePath, {
    '../Logger': { CreateLogger: () => createLoggerStub() },
    '../DB': dbStub,
    '../Broadcast': { Manager: { emit: (...args) => events.push(args) } },
    '../Utils': require('../dist/Modules/Utils'),
  }).Manager;
}

async function withManager(run, rows = []) {
  const db = createDbStub(rows);
  const events = [];
  const Manager = loadManager(db, events);
  await Manager.Init();
  try {
    return await run(Manager, db, events);
  } finally {
    await Manager.Shutdown();
  }
}

module.exports = { withManager };
