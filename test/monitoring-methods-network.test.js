const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

function loggerStub() {
  const noop = () => {};
  return {
    CreateLogger: () => ({
      log: noop,
      info: noop,
      warn: noop,
      error: noop,
      debug: noop,
      trace: noop,
      success: noop,
      database: noop,
      databaseError: noop,
    }),
  };
}

function methodPath(name) {
  return path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', name);
}

function loadHttpMethod(name) {
  // http.js / https.js / http-json.js pull in _http-shared which only needs
  // node core modules, so no mocks are required beyond loading fresh.
  return loadWithMocks(methodPath(name), {});
}

// Start an HTTP server bound to loopback and resolve with { port, close }.
function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ port: server.address().port, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

test('tcp-port method succeeds against an open port and fails on a closed one', async () => {
  const tcp = loadWithMocks(methodPath('tcp-port.js'), {});
  assert.equal(tcp.ID, 'tcp-port');

  // No address configured -> immediate failure.
  assert.deepEqual((await tcp.Run({})).Success, false);

  // Invalid port -> validation failure.
  const badPort = await tcp.Run({ Address: '127.0.0.1', Settings: { Port: 70000 } });
  assert.equal(badPort.Success, false);
  assert.match(badPort.Error, /Invalid port/i);

  // Open a real listening socket and probe it.
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const ok = await tcp.Run({ Address: '127.0.0.1', Settings: { Port: port, Timeout: 2000 } });
  assert.equal(ok.Success, true);
  assert.equal(typeof ok.LatencyMs, 'number');

  await new Promise((resolve) => server.close(resolve));

  // Now the port is closed -> connection error.
  const closed = await tcp.Run({ Address: '127.0.0.1', Settings: { Port: port, Timeout: 1000 } });
  assert.equal(closed.Success, false);
});

test('http method validates status ranges and follows redirects', async () => {
  const httpMethod = loadHttpMethod('http.js');
  assert.equal(httpMethod.ID, 'http');

  const server = await startServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200);
      return res.end('hello');
    }
    if (req.url === '/teapot') {
      res.writeHead(418);
      return res.end('nope');
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/ok' });
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const ok = await httpMethod.Run({
      Address: '127.0.0.1',
      Settings: { Protocol: 'http', Port: server.port, Path: '/ok' },
    });
    assert.equal(ok.Success, true);

    const outOfRange = await httpMethod.Run({
      Address: '127.0.0.1',
      Settings: { Protocol: 'http', Port: server.port, Path: '/teapot' },
    });
    assert.equal(outOfRange.Success, false);
    assert.match(outOfRange.Error, /HTTP 418/);

    // Without FollowRedirects the 302 is out of the 200-399 default range? 302 is in range -> success.
    const redirectNoFollow = await httpMethod.Run({
      Address: '127.0.0.1',
      Settings: {
        Protocol: 'http',
        Port: server.port,
        Path: '/redirect',
        ExpectedStatusMin: 200,
        ExpectedStatusMax: 299,
      },
    });
    assert.equal(redirectNoFollow.Success, false);

    const redirectFollow = await httpMethod.Run({
      Address: '127.0.0.1',
      Settings: { Protocol: 'http', Port: server.port, Path: '/redirect', FollowRedirects: true },
    });
    assert.equal(redirectFollow.Success, true);

    // Invalid address and disallowed method.
    assert.equal((await httpMethod.Run({ Address: '' })).Success, false);
    const badMethod = await httpMethod.Run({
      Address: '127.0.0.1',
      Settings: { Protocol: 'http', Port: server.port, Method: 'CONNECT' },
    });
    assert.equal(badMethod.Success, false);
    assert.match(badMethod.Error, /not allowed/i);
  } finally {
    await server.close();
  }
});

// A URL typed as the address says what to request; a plain host leaves that to
// the settings, as it always has.
test('http checks honour the scheme, port and path of a URL given as the address', async () => {
  // Nothing is sent: each request ends in an error that says what it was for.
  const Lib = (Scheme) => ({
    request: (Opts) => {
      throw new Error(`${Scheme} ${Opts.hostname}:${Opts.port} ${Opts.path}`);
    },
  });
  for (const name of ['http.js', 'http-json.js']) {
    const method = loadWithMocks(methodPath(name), { http: Lib('http'), https: Lib('https') });
    const requested = async (Address, Settings = {}) => {
      // What a new check has: HTTPS, port 0 (the protocol's), path "/".
      const All = { Protocol: 'https', Port: 0, Path: '/', ...Settings };
      return (await method.Run({ Address, Settings: All })).Error;
    };
    assert.equal(await requested('http://nas:8080/up?full=1'), 'http nas:8080 /up?full=1');
    assert.equal(await requested('https://nas/up', { Protocol: 'http' }), 'https nas:443 /up');
    assert.equal(await requested('http://nas'), 'http nas:80 /');
    // A port or path of the operator's own.
    assert.equal(await requested('http://nas/up', { Port: 81, Path: '/ok' }), 'http nas:81 /ok');
    assert.equal(await requested('http://nas:80', { Port: 81 }), 'http nas:80 /');
    assert.equal(await requested('http://[fd00::5]:80/up'), 'http fd00::5:80 /up');
    // A plain host: everything comes from the settings.
    assert.equal(await requested('nas'), 'https nas:443 /');
    assert.equal(await requested('nas', { Protocol: 'http', Port: 81 }), 'http nas:81 /');
    assert.equal(await requested('nas:8080/up'), 'https nas:8080 /');

    const Html = method.Debug(
      { Success: true },
      { Address: 'http://nas/up', Settings: { Path: '/' } }
    );
    assert.match(Html, /GET http:\/\/nas\/up</);
  }
  // A method for one kind of device knows its port and path itself.
  const companion = loadWithMocks(methodPath('companion-status.js'), { http: Lib('http') });
  const Result = await companion.Run({ Address: 'http://buttons', Settings: {} });
  assert.match(Result.Error, /^http buttons:8000 /);
});

test('http-json method asserts JSON paths and substring matches', async () => {
  const httpJson = loadHttpMethod('http-json.js');
  assert.equal(httpJson.ID, 'http-json');

  const server = await startServer((req, res) => {
    if (req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: { status: 'green' } }));
    }
    if (req.url === '/text') {
      res.writeHead(200);
      return res.end('the system is healthy');
    }
    if (req.url === '/notjson') {
      res.writeHead(200);
      return res.end('<html>not json</html>');
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const base = { Address: '127.0.0.1', Settings: { Protocol: 'http', Port: server.port } };

    // JSON path match.
    const jsonOk = await httpJson.Run({
      ...base,
      Settings: {
        ...base.Settings,
        Path: '/json',
        JsonPath: 'data.status',
        ExpectedValue: 'green',
      },
    });
    assert.equal(jsonOk.Success, true);

    // JSON path mismatch.
    const jsonBad = await httpJson.Run({
      ...base,
      Settings: { ...base.Settings, Path: '/json', JsonPath: 'data.status', ExpectedValue: 'red' },
    });
    assert.equal(jsonBad.Success, false);

    // JSON path missing.
    const jsonMissing = await httpJson.Run({
      ...base,
      Settings: { ...base.Settings, Path: '/json', JsonPath: 'data.missing' },
    });
    assert.equal(jsonMissing.Success, false);
    assert.match(jsonMissing.Error, /not found/i);

    // Invalid JSON with a JSON path configured.
    const invalidJson = await httpJson.Run({
      ...base,
      Settings: { ...base.Settings, Path: '/notjson', JsonPath: 'data.status' },
    });
    assert.equal(invalidJson.Success, false);
    assert.match(invalidJson.Error, /not valid JSON/i);

    // Substring text match.
    const textOk = await httpJson.Run({
      ...base,
      Settings: { ...base.Settings, Path: '/text', ExpectedValue: 'healthy' },
    });
    assert.equal(textOk.Success, true);

    const textBad = await httpJson.Run({
      ...base,
      Settings: { ...base.Settings, Path: '/text', ExpectedValue: 'offline' },
    });
    assert.equal(textBad.Success, false);

    // No assertion configured -> status check only.
    const statusOnly = await httpJson.Run({
      ...base,
      Settings: { ...base.Settings, Path: '/text' },
    });
    assert.equal(statusOnly.Success, true);
  } finally {
    await server.close();
  }
});

test('dns method validates record types and resolver IPs', async () => {
  // Mock the dns module so no real network lookups are performed.
  const fakeRecords = ['93.184.216.34'];
  const dnsMock = {
    promises: {
      resolve: async () => fakeRecords,
      Resolver: class {
        setServers() {}
        resolve() {
          return Promise.resolve(fakeRecords);
        }
      },
    },
    isIP: (value) => (/^\d+\.\d+\.\d+\.\d+$/.test(value) ? 4 : 0),
  };
  const dnsMethod = loadWithMocks(methodPath('dns.js'), { dns: dnsMock });
  assert.equal(dnsMethod.ID, 'dns');

  // Missing hostname.
  assert.equal((await dnsMethod.Run({})).Success, false);

  // Unsupported record type.
  const badType = await dnsMethod.Run({ Address: 'example.com', Settings: { RecordType: 'ZZZ' } });
  assert.equal(badType.Success, false);
  assert.match(badType.Error, /Unsupported record type/i);

  // Happy path with system resolver.
  const ok = await dnsMethod.Run({ Address: 'example.com', Settings: { RecordType: 'A' } });
  assert.equal(ok.Success, true);

  // Expected value match / mismatch.
  const matched = await dnsMethod.Run({
    Address: 'example.com',
    Settings: { RecordType: 'A', ExpectedValue: '93.184' },
  });
  assert.equal(matched.Success, true);
  const mismatched = await dnsMethod.Run({
    Address: 'example.com',
    Settings: { RecordType: 'A', ExpectedValue: '10.0.0.1' },
  });
  assert.equal(mismatched.Success, false);

  // Non-IP resolver is rejected.
  const badResolver = await dnsMethod.Run({
    Address: 'example.com',
    Settings: { RecordType: 'A', Resolver: 'not-an-ip' },
  });
  assert.equal(badResolver.Success, false);
  assert.match(badResolver.Error, /must be an IP/i);

  // Custom resolver IP path.
  const customResolver = await dnsMethod.Run({
    Address: 'example.com',
    Settings: { RecordType: 'A', Resolver: '1.1.1.1', ResolverPort: 53 },
  });
  assert.equal(customResolver.Success, true);
});

test('ping method reports success or failure via the spawned process', async () => {
  function loadPingWithSpawn(spawnImpl) {
    return loadWithMocks(methodPath('ping.js'), {
      child_process: { spawn: spawnImpl },
      os: { platform: () => 'darwin' },
    });
  }

  function spawnWith({ exitCode, stdout }) {
    return () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.kill = () => {};
      process.nextTick(() => {
        if (stdout) child.stdout.emit('data', Buffer.from(stdout));
        child.emit('close', exitCode);
      });
      return child;
    };
  }

  const pingOk = loadPingWithSpawn(spawnWith({ exitCode: 0, stdout: '64 bytes time=7.25 ms' }));
  assert.equal(pingOk.ID, 'ping');
  assert.equal((await pingOk.Run({})).Success, false);

  const ok = await pingOk.Run({ Address: '127.0.0.1', Settings: { Timeout: 3000 } });
  assert.equal(ok.Success, true);
  assert.equal(ok.LatencyMs, 7.25);

  const pingFail = loadPingWithSpawn(spawnWith({ exitCode: 1, stdout: '' }));
  const fail = await pingFail.Run({ Address: '192.0.2.1', Settings: { Timeout: 1000 } });
  assert.equal(fail.Success, false);
});

test('https method returns an invalid-address result without a network call', async () => {
  const httpsMethod = loadHttpMethod('https.js');
  assert.equal(httpsMethod.ID, 'https');
  // Empty address short-circuits before any TLS connection is attempted.
  const result = await httpsMethod.Run({ Address: '' });
  assert.equal(result.Success, false);
  assert.match(result.Error, /Invalid address/i);
});

test('http method reports connection errors against a closed port', async () => {
  const httpMethod = loadHttpMethod('http.js');
  const result = await httpMethod.Run({
    Address: '127.0.0.1',
    Settings: { Port: 1, Timeout: 800 },
  });
  assert.equal(result.Success, false);
});

// Setting options from a method reach the editor only for FromDevice 'list'
// settings, and only as well-formed {value, label} items.
test('GetSettingOptions keeps only FromDevice list keys and well-formed items', () => {
  const { Manager } = loadWithMocks(methodPath('index.js'), { '../Logger': loggerStub() });
  const result = {
    Success: true,
    SiteDevices: [
      {
        Name: 'Core',
        Mac: '00:11:22:33:44:55',
        Model: 'USW',
        Features: ['switching'],
        State: 'ONLINE',
      },
      { Name: 'Core', Mac: '00:11:22:33:44:55' },
    ],
  };
  const options = Manager.GetSettingOptions('unifi-network', result);
  assert.deepEqual(Object.keys(options), ['MonitoredDevices']);
  assert.equal(options.MonitoredDevices.length, 1, 'duplicate values are dropped');
  assert.equal(options.MonitoredDevices[0].value, '00:11:22:33:44:55');
  // A method without the hook, or an unknown method, offers nothing.
  assert.deepEqual(Manager.GetSettingOptions('ping', result), {});
  assert.deepEqual(Manager.GetSettingOptions('nope', result), {});
});

// Registering a method takes three edits in three files (index.ts, info.ts,
// groups.ts) and nothing but discipline previously enforced the last two: a
// method missing from info.ts or groups.ts still runs, it just renders with no
// setup help and lands in the "Other" bucket. Assert the set is complete.
test('every registered monitoring method has editor help and a group', () => {
  const { Manager } = loadWithMocks(methodPath('index.js'), { '../Logger': loggerStub() });
  const { DEFAULT_GROUP, GroupOrder } = require(methodPath('groups.js'));

  for (const method of Manager.GetAll()) {
    assert.ok(method.Info && method.Info.Summary, `${method.ID} is missing an info.ts entry`);
    assert.notEqual(method.Group, DEFAULT_GROUP, `${method.ID} is missing a groups.ts entry`);
    assert.ok(
      GroupOrder.includes(method.Group),
      `${method.ID} is in group "${method.Group}", which is missing from GroupOrder`
    );
  }
});

// Action params pass through NormalizeFields before RunAction sees them: a blank
// or junk number becomes its Default and is clamped to Min/Max, and an unknown
// select value becomes its Default. On a destructive action that turns a
// mistyped OSC value into a real command (scene 600 recalled as scene 500, a
// blank channel muting every channel), so those params must have no clamp and
// no default, leaving RunAction to refuse the value. A select with no Default
// is fine: an unknown value normalizes to nothing RunAction will accept. The
// allow-list holds defaults reviewed as safe.
test('destructive monitoring actions never let normalization invent a target', () => {
  const { Manager } = loadWithMocks(methodPath('index.js'), { '../Logger': loggerStub() });
  const SafeDefaults = new Set([
    // The memory is required; with no screen listed it loads to the main screen.
    'analogway-livepremier/memory.program/Screens',
    // OSC fills only the first param (the instance tag), so without a channel
    // default Tesira mute could not be sent over OSC; 1 is the block's first channel.
    'biamp-tesira/mute.on/Channel',
    // A ramp of 0 loads the snapshot at once, which is what no ramp means.
    'qsys-core/snapshot.load/Ramp',
  ]);

  for (const method of Manager.GetAll()) {
    for (const action of method.Actions) {
      if (!action.Destructive) continue;
      for (const param of action.Params || []) {
        const where = `${method.ID}/${action.ID}/${param.Key}`;
        assert.equal(param.Min, undefined, `${where} has a Min, which clamps`);
        assert.equal(param.Max, undefined, `${where} has a Max, which clamps`);
        const hasDefault = param.Default !== undefined && param.Default !== '';
        const isEmptyList = Array.isArray(param.Default) && param.Default.length === 0;
        if (hasDefault && !isEmptyList) {
          assert.ok(SafeDefaults.has(where), `${where} has a default that a blank value falls to`);
        }
      }
    }
  }

  // The case that shipped: a misspelt QLab override used to normalize to the
  // first override in the list (DMX output) and switch it off.
  const { OVERRIDE_KEYS } = require(methodPath('_qlab-shared.js'));
  for (const Override of ['dmxOutputEnabled ', 'bogus', '']) {
    const normalized = Manager.NormalizeActionParams('qlab5', 'override.disable', { Override });
    assert.ok(
      !OVERRIDE_KEYS.includes(normalized.Override),
      `override.disable normalized ${JSON.stringify(Override)} to ${normalized.Override}`
    );
  }
});

test('MonitoringMethods registry exposes public shapes and normalizes settings', () => {
  const { Manager } = loadWithMocks(methodPath('index.js'), { '../Logger': loggerStub() });

  const all = Manager.GetAll();
  const ids = all.map((m) => m.ID).sort();
  assert.deepEqual(ids, [
    '7thsense-delta',
    'ableton-link',
    'aja-device',
    'allen-heath-console',
    'analogway-livepremier',
    'artnet-node',
    'artnet-timecode',
    'artnet-universe',
    'atem',
    'avolites',
    'barco-eventmaster',
    'behringer-wing',
    'biamp-tesira',
    'blackmagic-camera',
    'brightsign',
    'brompton-tessera',
    'chamsys',
    'clearcom-arcadia',
    'clearcom-freespeak-ii',
    'companion-status',
    'dante-device',
    'datapath-fx4',
    'dbaudio-amp',
    'dbaudio-ds100',
    'digico-console',
    'disguise-status',
    'dns',
    'eos',
    'greengo',
    'http',
    'http-json',
    'hyperdeck',
    'igmp-querier',
    'luminex-gigacore',
    'ma2',
    'ma3',
    'millumin-status',
    'motive',
    'mqtt-topic',
    'ndi-source',
    'netgear-av',
    'nut-ups',
    'obs-studio',
    'opengear-frame',
    'ping',
    'pixera',
    'pjlink',
    'powersoft-amp',
    'propresenter',
    'ptz-camera',
    'qlab4',
    'qlab5',
    'qsys-core',
    'resolume-status',
    'sacn-universe',
    'sacn-universe-priority',
    'sennheiser-wireless',
    'shelly-gen2',
    'shure-wireless',
    'snmp-oid',
    'snmp-projector',
    'snmp-ups',
    'snmp-ups-v3',
    'symetrix-dsp',
    'tascam-mx8a',
    'tcp-port',
    'unifi-network',
    'videohub',
    'watchout-status',
    'x32-console',
    'yamaha-console',
  ]);
  // Public shape strips Run().
  assert.equal(typeof all[0].Run, 'undefined');

  assert.equal(Manager.Has('ping'), true);
  assert.equal(Manager.Has('nope'), false);
  assert.equal(Manager.Get('nope'), null);

  // Normalize applies defaults and clamps numbers.
  const normalized = Manager.NormalizeSettings('tcp-port', { Port: 999999, Timeout: '' });
  assert.equal(normalized.Port, 65535);
  assert.equal(normalized.Timeout, 3000);

  // Unknown method -> empty object.
  assert.deepEqual(Manager.NormalizeSettings('nope', {}), {});
});

test('MonitoringMethods Manager.Run deduplicates concurrent identical checks', async () => {
  let runCount = 0;
  const sharedResult = { Success: true, LatencyMs: 12.5 };
  const methodStub = {
    ID: 'ping',
    Name: 'Ping',
    Settings: [
      { Key: 'Timeout', Type: 'number', Default: 2000, Min: 200, Max: 30000 },
      { Key: 'Count', Type: 'number', Default: 1, Min: 1, Max: 10 },
    ],
    Run: async () => {
      runCount += 1;
      await new Promise((r) => setTimeout(r, 25));
      return sharedResult;
    },
  };

  const staticMethod = (ID) => ({
    ID,
    Name: ID,
    Settings: [],
    Run: async () => ({ Success: true }),
  });
  const { Manager } = loadWithMocks(methodPath('index.js'), {
    '../Logger': loggerStub(),
    './ping': methodStub,
    './tcp-port': staticMethod('tcp-port'),
    './http': staticMethod('http'),
    './https': staticMethod('https'),
    './http-json': staticMethod('http-json'),
    './dns': staticMethod('dns'),
    './qlab5': staticMethod('qlab5'),
    './qlab4': staticMethod('qlab4'),
  });

  const target = { Address: 'example.local', Settings: { Timeout: 1500, Count: 1 } };
  const [A, B, C] = await Promise.all([
    Manager.Run('ping', target),
    Manager.Run('ping', target),
    Manager.Run('ping', target),
  ]);

  assert.equal(runCount, 1);
  assert.deepEqual(A, sharedResult);
  assert.deepEqual(B, sharedResult);
  assert.deepEqual(C, sharedResult);
});

// A 'names' setting is one entry per channel, by position: always Count long,
// trimmed, single-line and capped, blank meaning the default.
test('names settings normalize to one entry per channel', () => {
  const { Manager } = loadWithMocks(methodPath('index.js'), { '../Logger': loggerStub() });
  const n = Manager.NormalizeSettings('tascam-mx8a', {
    InputLabels: [' Lectern ', null, 'two\nlines', 'x'.repeat(100), 5],
    OutputLabels: 'not a list',
  });
  assert.deepEqual(n.InputLabels, ['Lectern', '', 'two lines', 'x'.repeat(64), '5', '', '', '']);
  assert.deepEqual(n.OutputLabels, ['', '', '', '', '', '', '', '']);
  assert.deepEqual(n.MixLabels, ['', '', '', '', '', '', '', '']);
});

// A 'channels' setting keeps only IDs of channels that exist, once each, in
// group then channel order; absent means its default.
test('channels settings normalize to known IDs in display order', () => {
  const { Manager } = loadWithMocks(methodPath('index.js'), { '../Logger': loggerStub() });
  const picked = Manager.NormalizeSettings('tascam-mx8a', {
    TileChannels: ['out:2', 'mix:1', 'out:2', 'in:9', 'bogus', 'in:3', null],
  });
  assert.deepEqual(picked.TileChannels, ['in:3', 'mix:1', 'out:2']);
  assert.deepEqual(Manager.NormalizeSettings('tascam-mx8a', {}).TileChannels, ['out:1', 'out:2']);
  assert.deepEqual(Manager.NormalizeSettings('tascam-mx8a', { TileChannels: [] }).TileChannels, []);
});

test('a single-group channels setting keeps numbers saved when it was a typed list', () => {
  const { Manager } = loadWithMocks(methodPath('index.js'), { '../Logger': loggerStub() });
  const n = Manager.NormalizeSettings('tascam-mx8a', {
    MonitoredInputs: [3, '1', 'in:5', 9],
    MonitoredOutputs: ['out:2', 'in:2'],
  });
  assert.deepEqual(n.MonitoredInputs, ['in:1', 'in:3', 'in:5']);
  assert.deepEqual(n.MonitoredOutputs, ['out:2']);
  assert.deepEqual(n.MonitoredMixes, []);
});
