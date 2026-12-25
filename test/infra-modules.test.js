const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { loadWithMocks } = require('../test-support/load-with-mocks');

function modulePath(...parts) {
  return path.join(__dirname, '..', 'dist', 'Modules', ...parts);
}

// A port on 127.0.0.1 that refuses connections until release() is called.
//
// It is the local end of a connection of the test's own. Nothing listens on it,
// so a connection attempt is refused, and while the connection stands the OS
// hands the number to no listener, in this test or in a test file running next
// to it. A port that was only listened on and closed does not stay closed: the
// OS may hand it to the very next listener (Linux picks at random from a few
// thousand), and that listener then answers the probe.
//
// localAddress makes Node bind the socket itself before it connects. Linux lets
// a later connection take the port of an earlier one as its own when the two go
// to different places, and a probe of that very port is such a connection: it
// would connect to itself and report the port open. A port that was bound first
// is never taken that way.
function holdRefusedPort() {
  return new Promise((resolve, reject) => {
    const accepted = new Set();
    const anchor = net.createServer((socket) => {
      accepted.add(socket);
      socket.on('error', () => {});
    });
    anchor.once('error', reject);
    anchor.listen(0, '127.0.0.1', () => {
      const holder = net.connect({
        host: '127.0.0.1',
        port: anchor.address().port,
        localAddress: '127.0.0.1',
      });
      holder.once('error', reject);
      holder.once('connect', () => {
        holder.on('error', () => {});
        resolve({
          port: holder.localPort,
          release: () =>
            new Promise((done) => {
              holder.destroy();
              for (const socket of accepted) socket.destroy();
              anchor.close(done);
            }),
        });
      });
    });
  });
}

test('AppData initializes folders and resolves directory paths', async () => {
  const made = [];
  const existing = new Set();
  const fsMock = {
    existsSync: (p) => existing.has(p),
    mkdirSync: (p) => {
      made.push(p);
      existing.add(p);
    },
  };
  let spawned = null;
  const childMock = {
    spawn: (command, args) => {
      spawned = { command, args };
      return { unref: () => {} };
    },
  };
  const osMock = { homedir: () => '/home/test' };

  const { Manager } = loadWithMocks(modulePath('AppData', 'index'), {
    fs: fsMock,
    os: osMock,
    child_process: childMock,
  });

  await Manager.Initialize();
  // Re-running is a no-op.
  await Manager.Initialize();

  assert.ok(made.some((p) => p.endsWith('Logs')));
  assert.ok(made.some((p) => p.endsWith('Scripts')));
  assert.ok(made.some((p) => p.endsWith('Storage')));
  assert.ok(made.some((p) => p.endsWith('Audio')));

  assert.match(Manager.GetLogsDirectory(), /Logs$/);
  assert.match(Manager.GetScriptsDirectory(), /Scripts$/);
  assert.match(Manager.GetStorageDirectory(), /Storage$/);
  assert.match(Manager.GetAudioDirectory(), /Audio$/);
  assert.match(Manager.GetStateFilePath(), /state\.json$/);

  // OpenFolder returns false when the folder does not exist.
  assert.equal(Manager.OpenFolder('/missing'), false);

  // OpenFolder spawns the platform opener when the folder exists.
  existing.add('/some/dir');
  assert.equal(Manager.OpenFolder('/some/dir'), true);
  assert.ok(spawned);
  assert.deepEqual(spawned.args, ['/some/dir']);
});

test('Broadcast manager is a shared event emitter', () => {
  const { Manager } = loadWithMocks(modulePath('Broadcast', 'index'), {});
  let received = null;
  Manager.on('Ping', (payload) => (received = payload));
  Manager.emit('Ping', 42);
  assert.equal(received, 42);
});

test('OS manager exposes the hostname', () => {
  const { Manager } = loadWithMocks(modulePath('OS', 'index'), {
    os: { hostname: () => 'unit-test-host' },
  });
  assert.equal(Manager.Hostname, 'unit-test-host');
});

test('FileSelectorManager delegates to the electron dialog and remembers the last directory', async () => {
  // Redirect the last-directory store into a throwaway dir so the test never
  // touches the real app-data folder.
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-fsm-'));
  const pickedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-shows-'));
  const pickedFile = path.join(pickedDir, 'x.ShowTrak');

  const calls = [];
  const dialogMock = {
    showOpenDialog: async (opts) => {
      calls.push(['open', opts]);
      return { canceled: false, filePaths: [pickedFile] };
    },
    showSaveDialog: async (opts) => {
      calls.push(['save', opts]);
      return { canceled: false, filePath: path.join(pickedDir, 'y.ShowTrak') };
    },
  };
  const { Manager } = loadWithMocks(modulePath('FileSelectorManager', 'index.js'), {
    electron: { dialog: dialogMock },
    '../AppData': { Manager: { GetStorageDirectory: () => storageDir } },
  });

  // First open: nothing remembered yet, so no defaultPath is forced.
  const open = await Manager.OpenDialog('Open a show');
  assert.deepEqual(open.filePaths, [pickedFile]);
  assert.equal(calls[0][1].title, 'Open a show');
  assert.equal(calls[0][1].defaultPath, undefined);

  // Save now seats the datestamped filename in the just-used directory.
  const save = await Manager.SaveDialog('Save a show');
  assert.equal(save.filePath, path.join(pickedDir, 'y.ShowTrak'));
  assert.equal(path.dirname(calls[1][1].defaultPath), pickedDir);
  assert.match(calls[1][1].defaultPath, /\.ShowTrak$/);

  // A later open reopens in the remembered directory (round-trips through disk).
  await Manager.OpenDialog('Open again');
  assert.equal(calls[2][1].defaultPath, pickedDir);

  fs.rmSync(storageDir, { recursive: true, force: true });
  fs.rmSync(pickedDir, { recursive: true, force: true });
});

test('Server serializers project safe public shapes', () => {
  const { ToPublicClient, ToPublicGroup } = loadWithMocks(
    modulePath('Server', 'serializers.js'),
    {}
  );

  const client = ToPublicClient({
    UUID: 'u1',
    Nickname: 'PC',
    Hostname: 'host',
    GroupID: 3,
    Weight: 100,
    Version: '1.0',
    IP: '10.0.0.2',
    MacAddress: 'aa',
    Online: true,
    LastSeen: 123,
    Vitals: { CPU: {} },
    USBDeviceList: null,
    NetworkInterfaces: undefined,
    Secret: 'should-not-leak',
  });
  assert.equal(client.Type, 'client');
  assert.equal(client.UUID, 'u1');
  assert.deepEqual(client.USBDeviceList, []);
  assert.deepEqual(client.NetworkInterfaces, []);
  assert.equal(Object.prototype.hasOwnProperty.call(client, 'Secret'), false);

  const group = ToPublicGroup({
    GroupID: 3,
    Title: 'A',
    Weight: 1,
    isFullWidth: false,
    ColumnSpan: 2,
    Colour: 4,
    KeyBind: 'Digit1',
    Slug: 'stage-left',
    Extra: 'x',
  });
  assert.deepEqual(group, {
    GroupID: 3,
    Title: 'A',
    Weight: 1,
    isFullWidth: false,
    ColumnSpan: 2,
    Colour: 4,
    KeyBind: 'Digit1',
    Slug: 'stage-left',
  });

  const defaultGroup = ToPublicGroup({ GroupID: 4, Title: 'B', Weight: 2 });
  assert.deepEqual(defaultGroup, {
    GroupID: 4,
    Title: 'B',
    Weight: 2,
    isFullWidth: true,
    ColumnSpan: 1,
    Colour: null,
    KeyBind: null,
    Slug: null,
  });
});

test('NetworkDiscovery network-utils convert IPs and probe ports', async () => {
  const utils = loadWithMocks(modulePath('NetworkDiscovery', 'network-utils.js'), {});

  assert.equal(utils.clampInt('500', 0, 100, 10), 100);
  assert.equal(utils.clampInt('not-a-number', 0, 100, 10), 10);
  assert.equal(utils.clampInt(-5, 0, 100, 10), 0);

  assert.equal(utils.ipv4ToInt('0.0.0.0'), 0);
  assert.equal(utils.ipv4ToInt('255.255.255.255'), 4294967295);
  assert.equal(utils.ipv4ToInt('bad.ip'), null);
  assert.equal(utils.ipv4ToInt('1.2.3'), null);

  const roundTrip = utils.intToIPv4(utils.ipv4ToInt('192.168.1.10'));
  assert.equal(roundTrip, '192.168.1.10');

  // getLocalSubnets / buildProbeTargets run against the real host without throwing.
  assert.ok(Array.isArray(utils.getLocalSubnets(16)));
  assert.ok(Array.isArray(utils.buildProbeTargets(4)));

  // probePort against an open local port.
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const open = await utils.probePort('127.0.0.1', port, 1000);
  assert.equal(open, port);
  await new Promise((resolve) => server.close(resolve));

  // The closed port of the probes below is one that is held closed, not the
  // one the server above gave back (see holdRefusedPort).
  const refused = await holdRefusedPort();
  try {
    const closed = await utils.probePort('127.0.0.1', refused.port, 500);
    assert.equal(closed, null);

    // probeHost honors the cancellation flag.
    const cancelled = await utils.probeHost('127.0.0.1', [refused.port], 500, {
      Cancelled: true,
    });
    assert.equal(cancelled, null);

    // probeHostPorts reports every open port, and counts a refusal as a live host.
    const listener = net.createServer();
    await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const openPort = listener.address().port;
    const both = await utils.probeHostPorts('127.0.0.1', [openPort, refused.port], 1000, {});
    assert.deepEqual(both, { Alive: true, OpenPorts: [openPort] });
    await new Promise((resolve) => listener.close(resolve));

    const refusedOnly = await utils.probeHostPorts('127.0.0.1', [refused.port], 1000, {});
    assert.deepEqual(refusedOnly, { Alive: true, OpenPorts: [] });
    assert.equal(await utils.probePortState('127.0.0.1', refused.port, 1000), 'refused');

    assert.equal(
      await utils.probeHostPorts('127.0.0.1', [refused.port], 500, { Cancelled: true }),
      null
    );
  } finally {
    await refused.release();
  }
});

test('NetworkDiscovery manager starts and stops probe scans', async () => {
  const bonjourMock = () => ({
    find: () => ({ on: () => {}, start: () => {}, update: () => {}, stop: () => {} }),
    destroy: () => {},
  });
  const noopLogger = { CreateLogger: () => ({ error: () => {}, warn: () => {}, log: () => {} }) };

  const { Manager } = loadWithMocks(modulePath('NetworkDiscovery', 'index.js'), {
    bonjour: bonjourMock,
    '../Logger': noopLogger,
  });

  // Callback is required.
  assert.equal(Manager.Start({}, null)[0], 'Callback is required');

  const events = [];
  const [startErr, started] = Manager.Start(
    {
      EnableProbe: true,
      EnableBonjour: false,
      MaxHostsPerSubnet: 32,
      TimeoutMs: 3000,
      ProbePorts: [65000],
    },
    (evt) => events.push(evt)
  );
  assert.equal(startErr, null);
  assert.ok(started.ScanID);
  assert.ok(events.some((e) => e.Type === 'status'));

  // Stop is safe for known and unknown scan IDs.
  assert.deepEqual(Manager.Stop(started.ScanID), [null, true]);
  assert.deepEqual(Manager.Stop('unknown'), [null, true]);
  assert.equal(Manager.Stop('')[0], 'ScanID is required');
});
