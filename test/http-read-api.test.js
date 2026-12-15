// The read-only HTTP API (GET /API/...): filters, list options, single-entity
// lookups, history, groups, tags, scripts, executions, events, adoption and
// status. Every manager is mocked, so nothing here opens the database.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');

const MODULE = path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'http-read-api.js');

const CLIENTS = [
  {
    UUID: 'r1',
    Slug: 'foh-pc',
    Nickname: 'FOH PC',
    Hostname: 'FOH-PC',
    GroupID: 1,
    OperatingSystem: 'Windows',
    Version: '3.31.2',
    IP: '10.0.1.20',
    Online: true,
    Degraded: false,
    LastSeen: 300,
  },
  {
    UUID: 'r2',
    Slug: 'stage-mac',
    Nickname: 'Stage Mac',
    Hostname: 'stage-mac',
    GroupID: 2,
    OperatingSystem: 'macOS',
    Version: '3.30.0',
    IP: '10.0.2.5',
    Online: true,
    Degraded: true,
    LastSeen: 100,
  },
  {
    UUID: 'r3',
    Slug: 'qlab',
    Nickname: 'QLab',
    Hostname: 'qlab',
    GroupID: null,
    OperatingSystem: 'Integrated',
    Version: '1.8.0',
    IP: '10.0.1.30',
    Online: false,
    Degraded: false,
    Integrated: true,
    LastSeen: 200,
    IntegratedActions: [
      { ID: 'go', Label: 'GO', HasFeedback: true },
      { ID: 'panic', Label: 'Panic', HasFeedback: false },
    ],
  },
];

const MONITORS = [
  {
    TargetID: 10,
    Slug: 'switch',
    Nickname: 'Core Switch',
    GroupID: 1,
    Online: true,
    Degraded: true,
    Address: '10.0.1.1',
    Checks: [
      { CheckID: 100, Name: 'Ping', Method: 'ping' },
      { CheckID: 101, Name: 'HTTP', Method: 'http' },
    ],
  },
];

const DUMMIES = [
  { UUID: 'd1', DummyID: 'cue-light', Nickname: 'Cue Light', GroupID: 2, State: 'IDLE' },
];

const KIOSKS = [
  { UUID: 'k1', Slug: 'lobby', Nickname: 'Lobby', GroupID: null, Online: true, Degraded: false },
];

const GROUPS = [
  { GroupID: 1, Title: 'FOH', Slug: 'foh', Weight: 1 },
  { GroupID: 2, Title: 'Stage', Slug: 'stage', Weight: 2 },
];

const TAGS = [
  {
    TagID: 1,
    Slug: 'foh-kit',
    Colour: 0,
    Icon: 'tag',
    Scope: { Workspace: false, Groups: [1], Clients: [], Tags: [] },
  },
  {
    TagID: 2,
    Slug: 'everything-foh',
    Colour: 1,
    Icon: 'tag',
    // Absorbs foh-kit (tags nest) and names the kiosk directly.
    Scope: { Workspace: false, Groups: [], Clients: ['k1'], Tags: [1] },
  },
];

const SCRIPTS = [
  {
    ID: 'restart-show',
    Name: 'Restart Show',
    Description: 'Restarts the show machine',
    CompatiblePlatforms: ['Windows'],
    isEnabled: true,
    isValid: true,
    Elevated: false,
  },
  {
    ID: 'mac-only',
    Name: 'Mac Only',
    Description: '',
    CompatiblePlatforms: ['macOS'],
    isEnabled: false,
    isValid: true,
    Elevated: true,
  },
];

// mac-only may only run in the Stage group.
const WHITELISTS = {
  'mac-only': { Workspace: false, Groups: [2], Clients: [], Tags: [] },
};

const EXECUTIONS = [
  {
    RequestID: 'x1',
    Status: 'Completed',
    Internal: false,
    Timer: { Start: 1000, End: 2000, Duration: 1000 },
    Client: { UUID: 'r1', Nickname: 'FOH PC', Hostname: 'FOH-PC' },
    Script: { ID: 'restart-show', Name: 'Restart Show' },
    StatusText: 'Done',
    Error: null,
  },
  {
    RequestID: 'x2',
    Status: 'Failed',
    Internal: false,
    Timer: { Start: 5000, End: 6000, Duration: 1000 },
    Client: { UUID: 'r2', Nickname: 'Stage Mac', Hostname: 'stage-mac' },
    Script: { ID: 'mac-only', Name: 'Mac Only' },
    StatusText: 'Failed',
    Error: 'Exit code 1',
  },
  {
    RequestID: 'x3',
    Status: 'Pending',
    Internal: true,
    Timer: { Start: 9000, End: null, Duration: null },
    Client: { UUID: 'r1', Nickname: 'FOH PC', Hostname: 'FOH-PC' },
    Script: { ID: 'Wake on LAN', Name: 'Wake on LAN' },
    StatusText: 'Queued',
    Error: null,
  },
];

const PENDING = [
  {
    State: 'Pending',
    UUID: 'p1',
    Hostname: 'new-pc',
    Version: '3.32.0',
    IP: '10.0.9.9',
    Identifying: false,
  },
  {
    State: 'Adopting',
    UUID: 'p2',
    Hostname: 'other',
    Version: '3.32.0',
    IP: '10.0.9.8',
    Identifying: true,
  },
];

function load({ handlers = {}, overrides = {} } = {}) {
  const calls = [];
  const wrapped = {};
  for (const [channel, fn] of Object.entries(handlers)) {
    wrapped[channel] = (...args) => {
      calls.push({ channel, args });
      return fn(...args);
    };
  }
  const mod = loadWithMocks(MODULE, {
    '../Config': { Config: { Application: { Port: 0, Version: '9.9.9' } } },
    '../ClientManager': { Manager: { GetAll: async () => [null, CLIENTS.map((c) => ({ ...c }))] } },
    '../MonitoringTargetManager': {
      Manager: {
        GetAll: async () => {
          throw new Error('the HTTP API must not read unredacted monitoring targets');
        },
        GetAllRedacted: async () => [null, MONITORS.map((m) => ({ ...m }))],
      },
    },
    '../DummyClientManager': { Manager: { GetAll: async () => [null, DUMMIES] } },
    '../FreeKioskManager': { Manager: { GetAll: async () => [null, KIOSKS] } },
    '../GroupManager': { Manager: { GetAll: async () => [null, GROUPS] } },
    '../TagManager': { Manager: { GetAllViews: async () => TAGS } },
    '../ScriptManager': { Manager: { GetScripts: async () => SCRIPTS } },
    '../ScriptWhitelistManager': {
      Manager: {
        DecorateCatalog: async (scripts) =>
          scripts.map((s) => ({ ...s, Whitelist: WHITELISTS[s.ID] || null })),
      },
    },
    '../ModeManager': { Manager: { Get: () => 'SHOW' } },
    '../AlertsManager': { Manager: { GetActionsEnabled: () => true } },
    '../AdoptionManager': { Manager: { GetClientsPendingAdoption: () => PENDING } },
    '../ScriptExecutionManager': {
      Manager: { GetAllExecutions: async () => EXECUTIONS },
      ToPublicScriptExecution: (x) => ({ ...x }),
    },
    '../../main/handler-registry': { GetHandler: (channel) => wrapped[channel] },
    ...overrides,
  });
  const routes = {};
  mod.RegisterReadRoutes({ get: (p, h) => (routes[p] = h) });

  async function get(routePath, query = {}, params = {}) {
    const out = { status: 200, body: null, locals: {} };
    await routes[routePath](
      { query, params },
      {
        locals: out.locals,
        status(code) {
          out.status = code;
          return this;
        },
        json(body) {
          out.body = body;
          return this;
        },
      }
    );
    return out;
  }
  return { get, routes, calls };
}

const ids = (res) => res.body.Response.Data.map((e) => e.ScopedID);

test('every GET route is registered, and none collides with an action route', () => {
  const { routes } = load();
  for (const p of [
    '/API/Status',
    '/API/Clients',
    '/API/Clients/:Key',
    '/API/Clients/:Key/History',
    '/API/History',
    '/API/Groups',
    '/API/Groups/:Key',
    '/API/Tags',
    '/API/Tags/:Key',
    '/API/Scripts',
    '/API/Scripts/:ID',
    '/API/Executions',
    '/API/Executions/:RequestID',
    '/API/Events',
    '/API/Adoption',
  ]) {
    assert.equal(typeof routes[p], 'function', `${p} registered`);
  }
  // The POST action mirrors use singular segments (/API/Client, /API/Group,
  // /API/Tag); a plural GET must never shadow one.
  for (const p of Object.keys(routes)) {
    assert.doesNotMatch(p, /^\/API\/(Client|Group|Tag|Monitor|Dummy|FreeKiosk|All)\//);
  }
});

test('/API/Clients with no query answers every entity, as it always has', async () => {
  const { get } = load();
  const res = await get('/API/Clients');
  assert.equal(res.status, 200);
  assert.equal(res.body.Error, false);
  assert.deepEqual(ids(res), ['r1', 'r2', 'r3', 'monitor:10', 'd1', 'k1']);
  assert.equal(res.body.Response.Count, 6);
  assert.equal(res.body.Response.Total, 6);
  const [foh] = res.body.Response.Data;
  // The source object is spread as before, with Type, Status and VersionLabel.
  assert.equal(foh.Type, 'Remote');
  assert.equal(foh.Status, 'ONLINE');
  assert.equal(foh.VersionLabel, 'v3.31.2');
  assert.equal(foh.IP, '10.0.1.20');
  const dummy = res.body.Response.Data.find((e) => e.Type === 'Dummy');
  assert.equal(dummy.Status, 'IDLE');
});

test('/API/Clients keeps its original filters and error codes', async () => {
  const { get } = load();
  let res = await get('/API/Clients', { Type: 'Dummy', Status: 'IDLE' });
  assert.deepEqual(ids(res), ['d1']);

  res = await get('/API/Clients', { Type: 'Remote', GroupID: '1', OperatingSystem: 'windows' });
  assert.deepEqual(ids(res), ['r1']);

  res = await get('/API/Clients', { Status: 'BROKEN' });
  assert.equal(res.status, 400);
  assert.equal(res.body.Code, 'INVALID_QUERY_STATUS');
  assert.equal(res.body.Message, 'Invalid Status query');

  res = await get('/API/Clients', { GroupID: 'abc' });
  assert.equal(res.body.Code, 'INVALID_QUERY_GROUPID');

  res = await get('/API/Clients', { Type: 'Toaster' });
  assert.equal(res.body.Code, 'INVALID_QUERY_TYPE');
});

test('/API/Clients filters take lists, any key case, and repeats', async () => {
  const { get } = load();
  let res = await get('/API/Clients', { status: 'online,degraded' });
  assert.deepEqual(ids(res), ['r1', 'r2', 'monitor:10', 'k1']);

  res = await get('/API/Clients', { Type: ['Monitor', 'kiosk'] });
  assert.deepEqual(ids(res), ['monitor:10', 'k1']);

  res = await get('/API/Clients', { GroupID: 'none' });
  assert.deepEqual(ids(res), ['r3', 'k1']);
});

test('/API/Clients filters by group slug, tag (nested) and TagMode', async () => {
  const { get } = load();
  let res = await get('/API/Clients', { Group: 'stage' });
  assert.deepEqual(ids(res), ['r2', 'd1']);

  res = await get('/API/Clients', { Group: 'foh,none' });
  assert.deepEqual(ids(res), ['r1', 'r3', 'monitor:10', 'k1']);

  res = await get('/API/Clients', { Group: 'nowhere' });
  assert.equal(res.status, 400);
  assert.equal(res.body.Code, 'INVALID_QUERY_GROUP');

  // everything-foh absorbs foh-kit (group 1) and adds the kiosk.
  res = await get('/API/Clients', { Tag: 'everything-foh' });
  assert.deepEqual(ids(res), ['r1', 'monitor:10', 'k1']);

  res = await get('/API/Clients', { Tag: 'foh-kit,everything-foh', TagMode: 'All' });
  assert.deepEqual(ids(res), ['r1', 'monitor:10']);

  res = await get('/API/Clients', { Tag: 'missing' });
  assert.equal(res.body.Code, 'INVALID_QUERY_TAG');
});

test('/API/Clients filters by slug, UUID, IP pattern, version prefix, flags and search', async () => {
  const { get } = load();
  assert.deepEqual(ids(await get('/API/Clients', { Slug: 'FOH-PC,cue-light' })), ['r1', 'd1']);
  assert.deepEqual(ids(await get('/API/Clients', { UUID: 'monitor:10' })), ['monitor:10']);
  assert.deepEqual(ids(await get('/API/Clients', { IP: '10.0.1.*' })), ['r1', 'r3', 'monitor:10']);
  assert.deepEqual(ids(await get('/API/Clients', { Version: 'v3.3' })), ['r1', 'r2']);
  assert.deepEqual(ids(await get('/API/Clients', { Integrated: 'true' })), ['r3']);
  assert.deepEqual(ids(await get('/API/Clients', { Type: 'Remote', Online: 'no' })), ['r3']);
  assert.deepEqual(ids(await get('/API/Clients', { Search: 'stage' })), ['r2']);

  const bad = await get('/API/Clients', { Online: 'maybe' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.Code, 'INVALID_QUERY_ONLINE');
});

test('/API/Clients sorts, pages, projects and decorates', async () => {
  const { get } = load();
  let res = await get('/API/Clients', { Type: 'Remote', Sort: '-LastSeen' });
  assert.deepEqual(ids(res), ['r1', 'r3', 'r2']);

  res = await get('/API/Clients', { Type: 'Remote', Sort: 'LastSeen', Order: 'desc' });
  assert.deepEqual(ids(res), ['r1', 'r3', 'r2']);

  res = await get('/API/Clients', { Sort: 'Nickname', Limit: '2', Offset: '1' });
  assert.equal(res.body.Response.Total, 6);
  assert.equal(res.body.Response.Count, 2);
  assert.equal(res.body.Response.Offset, 1);
  assert.equal(res.body.Response.Limit, 2);
  assert.deepEqual(
    res.body.Response.Data.map((e) => e.Nickname),
    ['Cue Light', 'FOH PC']
  );

  res = await get('/API/Clients', { Slug: 'foh-pc', Fields: 'nickname,Status' });
  assert.deepEqual(res.body.Response.Data, [{ Nickname: 'FOH PC', Status: 'ONLINE' }]);

  res = await get('/API/Clients', { Slug: 'foh-pc', View: 'Summary', Include: 'Tags,Group' });
  const [foh] = res.body.Response.Data;
  assert.equal(foh.Version, '3.31.2');
  assert.equal(foh.LastSeen, 300);
  assert.deepEqual(foh.Group, { GroupID: 1, Title: 'FOH', Slug: 'foh' });
  assert.deepEqual(
    foh.Tags.map((t) => t.Slug),
    ['foh-kit', 'everything-foh']
  );

  // Fields keeps the included keys without naming them twice.
  res = await get('/API/Clients', { Slug: 'foh-pc', Fields: 'Nickname', Include: 'Group' });
  assert.deepEqual(Object.keys(res.body.Response.Data[0]).sort(), ['Group', 'Nickname']);

  for (const [query, code] of [
    [{ Limit: '-1' }, 'INVALID_QUERY_LIMIT'],
    [{ Offset: 'x' }, 'INVALID_QUERY_OFFSET'],
    [{ Order: 'sideways' }, 'INVALID_QUERY_ORDER'],
    [{ View: 'Tiny' }, 'INVALID_QUERY_VIEW'],
    [{ Include: 'Secrets' }, 'INVALID_QUERY_INCLUDE'],
  ]) {
    const bad = await get('/API/Clients', query);
    assert.equal(bad.status, 400, JSON.stringify(query));
    assert.equal(bad.body.Code, code);
  }
});

test('/API/Clients/:Key finds any entity by slug or ID, with its group and tags', async () => {
  const { get } = load();
  let res = await get('/API/Clients/:Key', {}, { Key: 'FOH-PC' });
  assert.equal(res.body.Response.UUID, 'r1');
  assert.equal(res.body.Response.Group.Slug, 'foh');
  assert.equal(res.body.Response.Tags.length, 2);

  res = await get('/API/Clients/:Key', {}, { Key: 'monitor:10' });
  assert.equal(res.body.Response.TargetID, 10);

  res = await get('/API/Clients/:Key', {}, { Key: 'switch' });
  assert.equal(res.body.Response.TargetID, 10);

  res = await get('/API/Clients/:Key', {}, { Key: 'cue-light' });
  assert.equal(res.body.Response.UUID, 'd1');

  res = await get('/API/Clients/:Key', { Fields: 'Status' }, { Key: 'k1' });
  assert.deepEqual(Object.keys(res.body.Response).sort(), ['Group', 'Status', 'Tags']);

  res = await get('/API/Clients/:Key', {}, { Key: 'nope' });
  assert.equal(res.status, 404);
  assert.equal(res.body.Code, 'CLIENT_NOT_FOUND');
});

test('/API/Clients/:Key/History reads the history handlers', async () => {
  const { get, calls } = load({
    handlers: {
      GetClientHistory: (_e, uuid, windowMs) => [{ ts: 1, online: true, uuid, windowMs }],
      GetClientVitalsHistory: () => ({
        Cpu: [{ ts: Date.now() - 10 * 60 * 1000 }, { ts: Date.now() }],
        Ram: [],
      }),
      GetMonitoringCheckHistory: (_e, checkId) => [{ ts: 1, checkId }],
    },
  });
  let res = await get('/API/Clients/:Key/History', { Window: '15m' }, { Key: 'foh-pc' });
  assert.equal(res.body.Response.Kind, 'Status');
  assert.equal(res.body.Response.WindowMs, 15 * 60 * 1000);
  assert.deepEqual(calls.at(-1), { channel: 'GetClientHistory', args: [null, 'r1', 900000] });

  // Vitals keep their own window; the API trims to the one asked for.
  res = await get('/API/Clients/:Key/History', { Kind: 'vitals', Window: '5m' }, { Key: 'r1' });
  assert.equal(res.body.Response.Kind, 'Vitals');
  assert.equal(res.body.Response.Data.Cpu.length, 1);

  res = await get('/API/Clients/:Key/History', { Check: 'http' }, { Key: 'switch' });
  assert.deepEqual(res.body.Response.Data, [
    { CheckID: 101, Name: 'HTTP', Method: 'http', Samples: [{ ts: 1, checkId: 101 }] },
  ]);

  res = await get('/API/Clients/:Key/History', { Kind: 'USB' }, { Key: 'switch' });
  assert.equal(res.status, 400);
  assert.equal(res.body.Code, 'INVALID_QUERY_KIND');

  res = await get('/API/Clients/:Key/History', { Window: 'soon' }, { Key: 'r1' });
  assert.equal(res.body.Code, 'INVALID_QUERY_WINDOW');

  // A reader that is not registered (yet) is a 503, not a crash.
  res = await get('/API/Clients/:Key/History', {}, { Key: 'cue-light' });
  assert.equal(res.status, 503);
  assert.equal(res.body.Code, 'HISTORY_UNAVAILABLE');
});

test('/API/Groups counts members by status and can list them', async () => {
  const { get } = load();
  let res = await get('/API/Groups');
  const [foh, stage] = res.body.Response.Data;
  assert.deepEqual(foh.Counts, { Total: 2, ONLINE: 1, DEGRADED: 1, OFFLINE: 0, IDLE: 0 });
  assert.deepEqual(stage.Counts, { Total: 2, ONLINE: 0, DEGRADED: 1, OFFLINE: 0, IDLE: 1 });
  assert.equal(foh.Members, undefined);
  assert.deepEqual(res.body.Response.Ungrouped, {
    Total: 2,
    ONLINE: 1,
    DEGRADED: 0,
    OFFLINE: 1,
    IDLE: 0,
  });

  res = await get('/API/Groups', { Include: 'Members', Search: 'stag' });
  assert.equal(res.body.Response.Count, 1);
  assert.deepEqual(
    res.body.Response.Data[0].Members.map((m) => m.ScopedID),
    ['r2', 'd1']
  );

  res = await get('/API/Groups/:Key', {}, { Key: 'FOH' });
  assert.equal(res.body.Response.GroupID, 1);
  assert.deepEqual(
    res.body.Response.Members.map((m) => m.ScopedID),
    ['r1', 'monitor:10']
  );

  res = await get('/API/Groups/:Key', {}, { Key: '2' });
  assert.equal(res.body.Response.Slug, 'stage');

  res = await get('/API/Groups/:Key', {}, { Key: 'gone' });
  assert.equal(res.status, 404);
  assert.equal(res.body.Code, 'GROUP_NOT_FOUND');
});

test('/API/Tags resolves nested membership', async () => {
  const { get } = load();
  let res = await get('/API/Tags', { Sort: '-TagID' });
  assert.deepEqual(
    res.body.Response.Data.map((t) => [t.Slug, t.Counts.Total]),
    [
      ['everything-foh', 3],
      ['foh-kit', 2],
    ]
  );

  res = await get('/API/Tags/:Key', {}, { Key: 'everything-foh' });
  assert.deepEqual(
    res.body.Response.Members.map((m) => m.ScopedID),
    ['r1', 'monitor:10', 'k1']
  );

  res = await get('/API/Tags/:Key', {}, { Key: 'nope' });
  assert.equal(res.body.Code, 'TAG_NOT_FOUND');
});

test('/API/Scripts filters by what may run on a client, platform and flags', async () => {
  const { get } = load();
  let res = await get('/API/Scripts');
  assert.equal(res.body.Response.Count, 2);

  res = await get('/API/Scripts', { Client: 'stage-mac' });
  assert.deepEqual(
    res.body.Response.Data.map((s) => s.ID),
    ['mac-only']
  );

  res = await get('/API/Scripts', { Client: 'foh-pc' });
  assert.deepEqual(
    res.body.Response.Data.map((s) => s.ID),
    ['restart-show']
  );

  res = await get('/API/Scripts', { Platform: 'macos', Enabled: 'false', Elevated: 'true' });
  assert.deepEqual(
    res.body.Response.Data.map((s) => s.ID),
    ['mac-only']
  );

  res = await get('/API/Scripts', { Client: 'ghost' });
  assert.equal(res.body.Code, 'INVALID_QUERY_CLIENT');

  res = await get('/API/Scripts/:ID', {}, { ID: 'MAC-ONLY' });
  assert.deepEqual(
    res.body.Response.Clients.map((c) => c.ScopedID),
    ['r2']
  );

  res = await get('/API/Scripts/:ID', {}, { ID: 'nope' });
  assert.equal(res.body.Code, 'SCRIPT_NOT_FOUND');
});

test('/API/Executions filters by status, client slug, script, time and internal', async () => {
  const { get } = load();
  const reqIds = (res) => res.body.Response.Data.map((x) => x.RequestID);
  assert.deepEqual(reqIds(await get('/API/Executions', { Status: 'failed,pending' })), [
    'x2',
    'x3',
  ]);
  assert.deepEqual(reqIds(await get('/API/Executions', { Client: 'foh-pc' })), ['x1', 'x3']);
  assert.deepEqual(reqIds(await get('/API/Executions', { Script: 'restart-show' })), ['x1']);
  assert.deepEqual(reqIds(await get('/API/Executions', { Internal: 'false', Since: '2000' })), [
    'x2',
  ]);
  assert.deepEqual(reqIds(await get('/API/Executions', { Sort: '-Timer.Start', Limit: '1' })), [
    'x3',
  ]);
  assert.deepEqual(reqIds(await get('/API/Executions', { Search: 'exit code' })), ['x2']);

  const bad = await get('/API/Executions', { Since: 'yesterday-ish' });
  assert.equal(bad.body.Code, 'INVALID_QUERY_SINCE');

  let res = await get('/API/Executions/:RequestID', {}, { RequestID: 'x2' });
  assert.equal(res.body.Response.Error, 'Exit code 1');
  res = await get('/API/Executions/:RequestID', {}, { RequestID: 'x9' });
  assert.equal(res.body.Code, 'EXECUTION_NOT_FOUND');
});

test('/API/Events lists integrated events with the clients offering them', async () => {
  const { get } = load();
  const res = await get('/API/Events');
  assert.deepEqual(
    res.body.Response.Data.map((e) => [e.ID, e.HasFeedback, e.OnlineCount, e.Clients[0].Slug]),
    [
      ['go', true, 0, 'qlab'],
      ['panic', false, 0, 'qlab'],
    ]
  );
  assert.equal((await get('/API/Events', { Online: 'true' })).body.Response.Count, 0);
  assert.equal((await get('/API/Events', { Search: 'pan' })).body.Response.Count, 1);
});

test('/API/Adoption lists pending devices', async () => {
  const { get } = load();
  const res = await get('/API/Adoption', { State: 'adopting' });
  assert.deepEqual(
    res.body.Response.Data.map((p) => p.UUID),
    ['p2']
  );
});

test('/API/Status sums up the show', async () => {
  const { get } = load();
  const res = await get('/API/Status');
  const s = res.body.Response;
  assert.equal(s.Version, '9.9.9');
  assert.equal(s.Mode, 'SHOW');
  assert.equal(s.AlertActionsEnabled, true);
  assert.deepEqual(
    { ...s.Clients, ByType: undefined },
    { Total: 6, ONLINE: 2, DEGRADED: 2, OFFLINE: 1, IDLE: 1, ByType: undefined }
  );
  assert.equal(s.Clients.ByType.Remote.Total, 3);
  assert.equal(s.Groups, 2);
  assert.equal(s.Tags, 2);
  assert.equal(s.Scripts, 2);
  assert.equal(s.PendingAdoption, 2);
  assert.deepEqual(s.Executions, { Total: 3, Pending: 1, Failed: 1, Completed: 1 });
});

test('a manager failure is a 500 with its own code, not a crash', async () => {
  const { get } = load({
    overrides: { '../ClientManager': { Manager: { GetAll: async () => ['db down', null] } } },
  });
  const res = await get('/API/Clients');
  assert.equal(res.status, 500);
  assert.equal(res.body.Code, 'REMOTE_CLIENTS_FETCH_FAILED');
});
