// The Server Manager (dist/Modules/Server/index.js): dispatching scripts, bulk
// requests and group messages, the HTTP API routes it mirrors from the real OSC
// module, the integrated event queue and audio level changes. Split out of
// server.test.js; the boot stubs the two route tests share are in
// test-support/server-manager-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { OUTDATED_CLIENT_MESSAGE } = require('../dist/common/client-support');
const {
  loadWithMocks,
  flushDispatch,
  serverPath,
  loggerStub,
} = require('../test-support/server-module-harness');
const { recordedRoutes, serverBootMocks } = require('../test-support/server-manager-harness');

/**
 * The Server boot for the dispatch test: Socket.IO records each room emit into
 * `emits`, the execution queue records into `queue`, and the HTTP client list
 * reads a fixed set of remote, dummy and monitor clients.
 */
function dispatchTestMocks({ emits, queue, routes }) {
  // The manager now dispatches via an injected handler (per-client sequential
  // queue); capture it so the AddToQueue mock can simulate an idle-client
  // dispatch the way the real PumpClient would.
  let dispatchHandler = null;
  const io = {
    to: (room) => ({ emit: (event, ...args) => emits.push({ room, event, args }) }),
    on: () => {},
    of: () => ({ use: () => {}, on: () => {} }),
  };
  return {
    ...serverBootMocks({ io, routes }),
    '../OSC': {
      OSC: {
        GetRoutes: () => [
          { Path: '/API/Shutdown', Title: 'Shutdown', Callback: async () => ({ ok: true }) },
          {
            Path: '/API/Client/:Slug/Select',
            Title: 'Client Select',
            Callback: async () => ({ ok: true }),
          },
          {
            Path: '/API/All/Select',
            Title: 'All Select',
            Callback: async () => ({ ok: true }),
          },
        ],
      },
    },
    // Server/index.js requires the whitelist manager directly; mock it so the
    // real ../DB (opened at module load) is never pulled into this unit test.
    // GetScope returns null (no whitelist row) so scripts stay unrestricted,
    // matching the empty-DB behavior these tests were written against.
    '../ScriptWhitelistManager': {
      Manager: { DecorateCatalog: async (scripts) => scripts, GetScope: async () => null },
    },
    '../ClientManager': {
      Manager: {
        GetAll: async () => [
          null,
          [
            { UUID: 'r1', GroupID: 1, OperatingSystem: 'Windows', Online: true, Degraded: false },
            { UUID: 'r2', GroupID: 2, OperatingSystem: 'Linux', Online: false, Degraded: false },
          ],
        ],
        Get: async (uuid) => [null, { UUID: uuid, Online: true, Outdated: uuid === 'old' }],
        IsOutdated: (uuid) => uuid === 'old',
      },
    },
    '../MonitoringTargetManager': {
      Manager: {
        // The anonymous HTTP list must read the credential-masked views; the
        // unmasked read throwing here pins that.
        GetAll: async () => {
          throw new Error('/API/Clients must not read unredacted monitoring targets');
        },
        GetAllRedacted: async () => [
          null,
          [
            {
              TargetID: 10,
              GroupID: 1,
              Online: true,
              Degraded: true,
              Type: 'monitor',
              Nickname: 'Web Monitor',
            },
          ],
        ],
      },
    },
    '../DummyClientManager': {
      Manager: {
        GetAll: async () => [
          null,
          [
            {
              UUID: 'd1',
              GroupID: 1,
              Online: false,
              Degraded: false,
              State: 'IDLE',
              Type: 'dummy',
            },
          ],
        ],
        Heartbeat: async () => [null],
      },
    },
    '../ScriptExecutionManager': {
      Manager: {
        ClearSettled: async () => queue.push('clear'),
        AddToQueue: async (uuid, scriptId) => {
          const requestId = `req-${uuid}-${scriptId}`;
          // Idle client → the real PumpClient would dispatch immediately,
          // saying each time whether the script is to run as administrator.
          if (dispatchHandler) {
            dispatchHandler(uuid, requestId, scriptId, { Elevated: uuid === 'b' });
          }
          return requestId;
        },
        GetExecution: async () => null,
        AddInternalTaskToQueue: async (uuid, name) => `req-${uuid}-${name}`,
        Complete: async (requestId, error) => queue.push([requestId, error]),
      },
      SetDispatchHandler: (fn) => {
        dispatchHandler = fn;
      },
    },
  };
}

test('Server Manager dispatches scripts, bulk requests, and group messages', async () => {
  const emits = [];
  const queue = [];
  const routes = recordedRoutes();
  const { getRoutes, postRoutes, getHandlers } = routes;

  const { Manager } = loadWithMocks(
    serverPath('index.js'),
    dispatchTestMocks({ emits, queue, routes })
  );

  // Actions run on POST only; a GET is answered 405 without running anything.
  for (const p of ['/API/Shutdown', '/API/Client/:Slug/Select', '/API/All/Select']) {
    assert.ok(postRoutes.includes(p), `POST ${p} registered`);
    let status = 200;
    const headers = {};
    await getHandlers[p](
      { params: {} },
      {
        locals: {},
        set(name, value) {
          headers[name] = value;
          return this;
        },
        status(code) {
          status = code;
          return this;
        },
        json() {
          return this;
        },
      }
    );
    assert.equal(status, 405, `GET ${p} must not run the action`);
    assert.equal(headers.Allow, 'POST');
  }
  assert.ok(!getRoutes.includes('/API/Dummy/:id/Heartbeat'));
  assert.ok(!postRoutes.includes('/API/Dummy/:id/Heartbeat'));
  assert.ok(getRoutes.includes('/API/Clients'));

  const listClients = getHandlers['/API/Clients'];
  assert.equal(typeof listClients, 'function');

  let statusCode = 200;
  let payload = null;
  const makeRes = () => ({
    locals: {},
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      payload = body;
      return this;
    },
  });

  statusCode = 200;
  payload = null;
  await listClients({ query: { Type: 'Dummy', Status: 'IDLE' } }, makeRes());
  assert.equal(statusCode, 200);
  assert.equal(payload.Error, false);
  assert.equal(payload.Response.Count, 1);
  assert.equal(payload.Response.Data[0].Type, 'Dummy');
  assert.equal(payload.Response.Data[0].Status, 'IDLE');

  statusCode = 200;
  payload = null;
  await listClients(
    { query: { Type: 'Remote', GroupID: '1', OperatingSystem: 'windows' } },
    makeRes()
  );
  assert.equal(statusCode, 200);
  assert.equal(payload.Error, false);
  assert.equal(payload.Response.Count, 1);
  assert.equal(payload.Response.Data[0].UUID, 'r1');

  statusCode = 200;
  payload = null;
  await listClients({ query: { Status: 'BROKEN' } }, makeRes());
  assert.equal(statusCode, 400);
  assert.equal(payload.Error, true);
  assert.equal(payload.Code, 'INVALID_QUERY_STATUS');
  assert.equal(payload.Message, 'Invalid Status query');

  await Manager.ExecuteScripts('deploy', ['a', 'b'], true);
  assert.equal(queue.includes('clear'), true);
  // The dispatch resolves the client's show variables before emitting, so the
  // emit lands a tick after the (synchronous) dispatch handler returns. Flush
  // the queue rather than asserting straight away.
  await flushDispatch();
  assert.ok(emits.some((e) => e.room === 'a' && e.event === 'ExecuteScript'));
  // A run as administrator goes to the client's proven connections only (its
  // key is the one on record), never to everything connected as that client.
  assert.ok(emits.some((e) => e.room === 'proven/b' && e.event === 'ExecuteScript'));
  assert.ok(!emits.some((e) => e.room === 'b' && e.event === 'ExecuteScript'));
  // Variables ride along as the third argument so the client can inject them.
  const dispatched = emits.find((e) => e.room === 'a' && e.event === 'ExecuteScript');
  assert.deepEqual(dispatched.args[2], {});
  // Whether to run as administrator is said with every run, as a fourth
  // argument an older client never looks at.
  assert.deepEqual(dispatched.args[3], { Elevated: false });
  const elevated = emits.find((e) => e.room === 'proven/b' && e.event === 'ExecuteScript');
  assert.deepEqual(elevated.args[3], { Elevated: true });

  emits.length = 0;
  await Manager.ExecuteBulkRequest('WOL', ['a'], 'Wake on LAN');
  assert.ok(emits.some((e) => e.room === 'a' && e.event === 'WOL'));

  // An outdated client is sent an update, either way, and nothing else.
  emits.length = 0;
  queue.length = 0;
  for (const Action of [
    'UpdateSoftware',
    'UpdateSoftwareFromLAN',
    'UpdateScripts',
    'DeleteScripts',
  ])
    await Manager.ExecuteBulkRequest(Action, ['old'], Action, { payload: { Action } });
  assert.deepEqual(
    emits.map((e) => [e.room, e.event, e.args[1]]),
    [
      ['old', 'UpdateSoftware', { Action: 'UpdateSoftware' }],
      ['old', 'UpdateSoftwareFromLAN', { Action: 'UpdateSoftwareFromLAN' }],
    ]
  );
  const refused = queue.filter(Array.isArray);
  assert.deepEqual(
    refused.map(([id]) => id),
    ['req-old-UpdateScripts', 'req-old-DeleteScripts']
  );
  for (const [, error] of refused) assert.equal(error, OUTDATED_CLIENT_MESSAGE);
  for (const Control of ['SetClientAudioLevel', 'ControlClientService', 'ControlClientApplication'])
    assert.deepEqual(await Manager[Control]('old', {}), [OUTDATED_CLIENT_MESSAGE, null]);

  emits.length = 0;
  await Manager.SendMessageByGroup('group-1', 'Notify', { text: 'hi' });
  assert.deepEqual(emits[0], { room: 'group-1', event: 'Notify', args: [{ text: 'hi' }] });
});

/**
 * The Server boot for the real OSC tag routes test: OSC itself is not stubbed,
 * so these are the managers its routes resolve through. Broadcast records into
 * `broadcastEvents`, and `wakeOnLanAllowed()` answers the Wake on LAN
 * preference at the moment a route reads it.
 */
function realOscTagRouteMocks({ broadcastEvents, routes, wakeOnLanAllowed }) {
  const io = {
    to: () => ({ emit: () => {} }),
    on: () => {},
    of: () => ({ use: () => {}, on: () => {} }),
  };
  return {
    // OSC is REAL, so are Config/constants + NetworkErrors it pulls in.
    ...serverBootMocks({ io, routes }),
    'node-osc': {
      Server: class {
        constructor(_p, _h, cb) {
          if (cb) cb();
        }
        on() {}
      },
    },
    '../SettingsManager': {
      Manager: {
        GetValue: async (Key) => (Key === 'SYSTEM_ALLOW_WOL' ? wakeOnLanAllowed() : null),
        Get: async () => undefined,
        Set: async () => [null, null],
      },
    },
    // `on` as well as `emit`: this boots the whole Server module, which wires the
    // /sdk namespace's revoked-device listener onto the same bus.
    '../Broadcast': {
      Manager: { emit: (...args) => broadcastEvents.push(args), on: () => {} },
    },
    // A tag "foh" whose scope is group 1: expands to r1 only.
    '../TagManager': {
      Manager: {
        Get: async () => [null, null],
        GetBySlug: async (slug) =>
          slug === 'foh'
            ? { TagID: 5, Slug: 'foh', Scope: { Workspace: false, Groups: [1], Clients: [] } }
            : null,
        // Read whenever a scope has to be resolved, so tags that absorb other
        // tags can be expanded.
        GetAllViews: async () => [
          { TagID: 5, Slug: 'foh', Scope: { Workspace: false, Groups: [1], Clients: [] } },
        ],
      },
    },
    '../ScriptWhitelistManager': {
      Manager: {
        DecorateCatalog: async (scripts) => scripts,
        GetScope: async () => null,
        IsClientAllowed: (scope, client) => {
          if (!scope || scope.Workspace) return true;
          if (!client || !client.UUID) return false;
          if ((scope.Clients || []).includes(client.UUID)) return true;
          if (client.GroupID != null && (scope.Groups || []).includes(Number(client.GroupID)))
            return true;
          return false;
        },
      },
    },
    '../ClientManager': {
      Manager: {
        GetAll: async () => [
          null,
          [
            { UUID: 'r1', GroupID: 1 },
            { UUID: 'r2', GroupID: 2 },
          ],
        ],
        Get: async () => ['not found', null],
        GetBySlug: async () => null,
      },
    },
    '../GroupManager': { Manager: { Get: async () => [null, null], GetBySlug: async () => null } },
    '../ScriptManager': { Manager: { Get: async () => null } },
    '../MonitoringTargetManager': { Manager: { GetAll: async () => [null, []] } },
    '../DummyClientManager': {
      Manager: { GetAll: async () => [null, []], Heartbeat: async () => [null] },
    },
    '../ScriptExecutionManager': {
      Manager: {
        ClearSettled: async () => {},
        AddToQueue: async () => 'req',
        GetExecution: async () => null,
        AddInternalTaskToQueue: async () => 'req',
      },
      SetDispatchHandler: () => {},
    },
    path: require('path'),
  };
}

test('an action sent to the HTTP API by a web page of another site is refused', () => {
  const routes = recordedRoutes();
  loadWithMocks(serverPath('index.js'), dispatchTestMocks({ emits: [], queue: [], routes }));
  const [, Api] = routes.uses.find(([Path]) => Path === '/API');
  /** What becomes of a request: 'next' when it goes on to its route, or the status. */
  const ask = (method, headers) => {
    let Outcome = null;
    const res = {
      locals: {},
      on() {},
      status: (Code) => ((Outcome = Code), res),
      json: () => res,
    };
    Api({ method, headers }, res, () => (Outcome = 'next'));
    return Outcome;
  };
  const host = '10.0.0.2:3000';
  for (const origin of [
    'http://evil.example',
    'http://10.0.0.2:8080', // another program's page on the same machine
    'null', // a file, or a page that hides where it is from
  ]) {
    assert.equal(ask('POST', { host, origin }), 403, origin);
  }
  // Companion, curl, the SDK and other programs say nothing of a site.
  assert.equal(ask('POST', { host }), 'next');
  // The server's own pages, by address, by name and behind a proxy with TLS.
  assert.equal(ask('POST', { host, origin: `http://${host}` }), 'next');
  assert.equal(ask('POST', { host: 'ShowTrak.local', origin: 'http://showtrak.local' }), 'next');
  assert.equal(ask('POST', { host: 'showtrak.home', origin: 'https://showtrak.home' }), 'next');
  // Reading changes nothing.
  assert.equal(ask('GET', { host, origin: 'http://evil.example' }), 'next');
});

test('Server mirrors the REAL OSC tag routes to HTTP POST and they resolve end-to-end', async () => {
  // Loads the real Server AND the real OSC module together (OSC is NOT mocked),
  // so this proves the actual shipped tag OSC routes materialize as HTTP routes
  // and that a request flows through to the real tag scope-expansion logic.
  const broadcastEvents = [];
  // The "Wake on LAN" preference, as the real OSC routes read it per request.
  let WakeOnLanAllowed = true;
  const routes = recordedRoutes();
  const { getRoutes, postRoutes, postHandlers } = routes;

  loadWithMocks(
    serverPath('index.js'),
    realOscTagRouteMocks({ broadcastEvents, routes, wakeOnLanAllowed: () => WakeOnLanAllowed })
  );

  // Both surviving tag actions are mounted (Select/Deselect were deprecated and
  // removed). GET is registered only to answer 405.
  for (const action of ['WakeOnLAN', 'RunScript/:ScriptID']) {
    const p = `/API/Tag/:Slug/${action}`;
    assert.ok(postRoutes.includes(p), `POST ${p} registered`);
  }
  for (const action of ['Select', 'Deselect']) {
    const p = `/API/Tag/:Slug/${action}`;
    assert.ok(!getRoutes.includes(p), `GET ${p} must stay deprecated`);
    assert.ok(!postRoutes.includes(p), `POST ${p} must stay deprecated`);
  }

  // Drive /API/Tag/:Slug/WakeOnLAN end-to-end through the real handler.
  const handler = postHandlers['/API/Tag/:Slug/WakeOnLAN'];
  assert.equal(typeof handler, 'function');
  let statusCode = 200;
  let payload = null;
  const res = {
    locals: {},
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      payload = body;
      return this;
    },
  };
  await handler({ params: { Slug: 'foh' }, ip: '127.0.0.1', socket: {} }, res);
  assert.equal(statusCode, 200);
  assert.equal(payload.Error, false);
  // The tag's scope (group 1) expanded to exactly r1, dispatched as a WOL.
  const bulk = broadcastEvents.find(([e, a]) => e === 'OSCBulkAction' && a === 'WOL');
  assert.ok(bulk, 'expected a WOL bulk action');
  assert.deepEqual(bulk[2], ['r1']);

  // With "Wake on LAN" turned off in ShowTrak Preferences, all four WakeOnLAN
  // routes are refused the way the HTTP API refuses any route that will not
  // run (400 OSC_ROUTE_FAILED, with the reason), and nothing is dispatched.
  WakeOnLanAllowed = false;
  for (const [Route, Slug] of [
    ['/API/Client/:Slug/WakeOnLAN', 'r1'],
    ['/API/Group/:Slug/WakeOnLAN', 'main'],
    ['/API/Tag/:Slug/WakeOnLAN', 'foh'],
    ['/API/All/WakeOnLAN', ''],
  ]) {
    broadcastEvents.length = 0;
    statusCode = 200;
    payload = null;
    res.locals = {};
    await postHandlers[Route]({ params: { Slug }, ip: '127.0.0.1', socket: {} }, res);
    assert.equal(statusCode, 400, Route);
    assert.equal(payload.Error, true, Route);
    assert.equal(payload.Code, 'OSC_ROUTE_FAILED', Route);
    assert.equal(payload.Message, 'Wake on LAN is turned off in ShowTrak Preferences', Route);
    // What the OSC/API Debug Terminal shows for the request.
    assert.equal(res.locals.debugTrafficDetail, payload.Message, Route);
    assert.ok(!broadcastEvents.some(([e]) => e === 'OSCBulkAction'), `${Route} dispatched`);
  }
});

test('Server Manager integrated event queue reports mixed target outcomes', async () => {
  const emits = [];
  const queueEntries = [];
  const completions = [];

  const clients = {
    good: {
      UUID: 'good',
      Online: true,
      IntegratedActions: [{ ID: 'SetBoxBlue', Label: 'Set Box Blue', HasFeedback: false }],
    },
    missing: {
      UUID: 'missing',
      Online: true,
      IntegratedActions: [],
    },
  };

  const { Manager } = loadWithMocks(serverPath('index.js'), {
    '../VariableManager': {
      Manager: {
        GetPayload: async () => ({ Environment: {}, Exported: [] }),
        GetEnvironment: async () => ({}),
      },
    },
    '../Logger': loggerStub,
    '../Config': { Config: { Application: { Version: '9.9.9' } } },
    '../AppData': { Manager: { GetScriptsDirectory: () => __dirname } },
    '../ScriptExecutionManager': {
      Manager: {
        AddToQueue: async () => 'req-script',
        ShouldDispatch: async () => true,
        GetExecution: async () => null,
        Complete: async (requestId, err) => completions.push({ requestId, err }),
        ClearSettled: async () => {},
        AddInternalTaskToQueue: async (_uuid, taskName) => {
          const id = `req-${queueEntries.length + 1}`;
          queueEntries.push({ id, taskName });
          return id;
        },
      },
      SetDispatchHandler: () => {},
    },
    '../ClientManager': {
      Manager: {
        Get: async (uuid) => [null, clients[uuid] || null],
      },
    },
    '../UpdateManager': { Manager: { RegisterRoutes: () => {} } },
    // Server/index.js requires the whitelist manager directly; mock it so the
    // real ../DB (opened at module load) is never pulled into this unit test.
    // GetScope returns null (no whitelist row) so scripts stay unrestricted,
    // matching the empty-DB behavior these tests were written against.
    '../ScriptWhitelistManager': {
      Manager: { DecorateCatalog: async (scripts) => scripts, GetScope: async () => null },
    },
    '../FreeKioskManager': { Manager: { GetAll: async () => [null, []] } },
    '../DummyClientManager': { Manager: {} },
    '../MonitoringTargetManager': { Manager: {} },
    '../OSC': { OSC: { GetRoutes: () => [] } },
    express: Object.assign(
      function () {
        return {
          use: () => {},
          get: () => {},
          post: () => {},
        };
      },
      { static: () => (_req, _res, next) => next && next() }
    ),
    'socket.io': {
      Server: function FakeServer() {
        return {
          on: () => {},
          of: () => ({ use: () => {}, on: () => {} }),
          to: (room) => ({ emit: (event, ...args) => emits.push({ room, event, args }) }),
        };
      },
    },
    './client-namespace': { SetupClientNamespace: () => {} },
    './webui-namespace': { SetupWebUiNamespace: () => {} },
    '../Utils': { Wait: async () => {} },
    http: {
      createServer: () => ({
        on: () => {},
        listen: (_port, cb) => {
          if (typeof cb === 'function') cb();
        },
        close: () => {},
        address: () => ({ port: 0 }),
      }),
    },
    path: require('path'),
  });

  const summary = await Manager.TriggerIntegratedEvent('SetBoxBlue', ['good', 'missing']);

  assert.equal(summary.queued, 2);
  assert.equal(summary.dispatched, 1);
  assert.equal(summary.failed.length, 1);
  assert.equal(summary.failed[0].UUID, 'missing');
  assert.equal(queueEntries.length, 2);
  assert.ok(queueEntries.every((entry) => entry.taskName === 'Integrated Event: SetBoxBlue'));
  assert.ok(
    emits.some((entry) => entry.event === 'TriggerIntegratedEvent' && entry.room === 'good')
  );
  assert.ok(
    completions.some(
      (entry) =>
        entry.requestId === queueEntries[1].id &&
        /not available on client/.test(String(entry.err || ''))
    )
  );
});

test('Server Manager sends an audio level change to the client room and waits for its answer', async () => {
  const sent = [];
  const client = {
    UUID: 'foh',
    Online: true,
    Integrated: false,
    Version: '3.21.0',
    ObservedAudio: {
      SampledAt: 1,
      Endpoints: [{ EndpointID: 'pulse:output:x', Direction: 'output', IsDefault: true }],
      Status: { State: 'ok', Platform: 'linux', Backend: 'pulseaudio' },
      Capabilities: {
        DefaultDevice: true,
        Channels: true,
        SampleRate: true,
        Transport: true,
        InputVolume: 'device',
        OutputVolume: 'device',
        InputMute: 'device',
        OutputMute: 'device',
      },
    },
  };
  const { Manager } = loadWithMocks(serverPath('index.js'), {
    '../VariableManager': {
      Manager: { GetPayload: async () => ({}), GetEnvironment: async () => ({}) },
    },
    '../Logger': loggerStub,
    '../Config': { Config: { Application: { Version: '9.9.9' } } },
    '../AppData': { Manager: { GetScriptsDirectory: () => __dirname } },
    '../ScriptExecutionManager': { Manager: {}, SetDispatchHandler: () => {} },
    '../ClientManager': {
      Manager: {
        Get: async (uuid) => [null, uuid === 'foh' ? client : null],
        IsOutdated: () => false,
      },
    },
    '../UpdateManager': { Manager: { RegisterRoutes: () => {} } },
    '../ScriptWhitelistManager': { Manager: { GetScope: async () => null } },
    '../FreeKioskManager': { Manager: { GetAll: async () => [null, []] } },
    '../DummyClientManager': { Manager: {} },
    '../MonitoringTargetManager': { Manager: {} },
    '../OSC': { OSC: { GetRoutes: () => [] } },
    express: Object.assign(() => ({ use: () => {}, get: () => {}, post: () => {} }), {
      static: () => (_req, _res, next) => next && next(),
    }),
    'socket.io': {
      Server: function FakeServer() {
        return {
          on: () => {},
          of: () => ({ use: () => {}, on: () => {} }),
          to: (room) => ({
            emit: () => {},
            timeout: (ms) => ({
              emit: (event, request, callback) => {
                sent.push({ room, ms, event, request });
                callback(null, [{ Success: true, Error: null }]);
              },
            }),
          }),
        };
      },
    },
    './client-namespace': { SetupClientNamespace: () => {} },
    './webui-namespace': { SetupWebUiNamespace: () => {} },
    './sdk-namespace': { SetupSdkNamespace: () => {} },
    '../Utils': require('../dist/Modules/Utils'),
    http: {
      createServer: () => ({
        on: () => {},
        listen: () => {},
        close: () => {},
        address: () => ({ port: 0 }),
      }),
    },
    path: require('path'),
  });

  const Request = { EndpointID: 'pulse:output:x', Volume: 25 };
  assert.deepEqual(await Manager.SetClientAudioLevel('foh', Request), [null, true]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].room, 'foh');
  assert.equal(sent[0].event, 'SetAudioLevel');
  assert.deepEqual(sent[0].request, Request);
  assert.ok(sent[0].ms > 0);

  const [Err] = await Manager.SetClientAudioLevel('nobody', Request);
  assert.ok(Err);
  assert.equal(sent.length, 1);
});
