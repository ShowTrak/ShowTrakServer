// Another show is opened while its clients stay connected: they never went away and
// nothing on them changed, so no alert rule may run and none may read as degraded.
// Real ClientManager, AlertsManager, TerminalManager, RemoteDesktopManager,
// ElevationManager and the part of the client namespace that puts connections back, on one bus.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { boot, settle } = require('../test-support/client-alerts-harness');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { CLIENT_STARTUP_GRACE_MS } = require('../dist/Modules/Config/constants');

const D = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const Logger = { CreateLogger: () => new Proxy({}, { get: () => () => {} }) };
const RULES = [
  'CLIENT_OFFLINE',
  'CLIENT_ONLINE',
  'CLIENT_DEGRADED',
  'CLIENT_RECOVERED',
  'DISPLAY_CONNECTED',
  'DISPLAY_DISCONNECTED',
  'APPLICATION_STARTED',
  'APPLICATION_STOPPED',
];

const Ok = { State: 'ok', Message: null, Platform: 'win32' };
const Applications = (Names) => ({
  SampledAt: Date.now(),
  TotalCount: Names.length,
  Truncated: false,
  Items: Names.map((Name) => ({ Name, Count: 1 })),
  Status: Ok,
});
const NothingChanged = { SampledAt: 2, TotalCount: 2, NoChanges: true, Items: [], Status: Ok };
const Display = (DisplayID) => ({ DisplayID, Label: DisplayID, Resolution: '1920x1080' });

/** One connected client that offers a Live Terminal and administrator rights. */
async function start() {
  const H = await boot({ rules: RULES });
  H.bus.on('ApplicationStarted', (C, A) => H.Alerts.HandleApplicationStarted(C, A));
  H.bus.on('ApplicationStopped', (C, A) => H.Alerts.HandleApplicationStopped(C, A));
  const Shared = {
    '../Logger': Logger,
    '../Broadcast': { Manager: H.bus },
    '../ClientManager': { Manager: H.Clients },
  };
  const { Manager: Terminal } = loadWithMocks(D('TerminalManager', 'index.js'), {
    ...Shared,
    '../SettingsManager': { Manager: { GetValue: async () => true } },
    '../AuditLog/edits': { RecordAction() {} },
  });
  const { Manager: RemoteDesktop } = loadWithMocks(D('RemoteDesktopManager', 'index.js'), {
    ...Shared,
    '../SettingsManager': { Manager: { GetValue: async () => true } },
    '../AuditLog/edits': { RecordAction() {} },
  });
  const { Manager: Elevation } = loadWithMocks(D('ElevationManager', 'index.js'), Shared);
  const { RestoreConnections } = loadWithMocks(D('Server', 'client-namespace-admission.js'), {
    ...Shared,
    '../SocketValidation': { Manager: {} },
    '../SecureTransport': { Manager: {} },
  });

  const Transport = { Encrypted: true, Block: null };
  const Socket = { UUID: 'c1', Encrypted: true, Proven: true, Blocked: false, Transport };
  const Sockets = { io: { sockets: { sockets: new Map([['s1', Socket]]) } } };
  H.bus.on('ClientListLoaded', () => RestoreConnections(Sockets));

  await H.Clients.Create('c1');
  await H.beat('c1');
  await H.Clients.SetTransport('c1', Transport);
  Terminal.SetAvailability(Socket, {
    Available: true,
    Reason: null,
    Shells: [{ ID: 'bash', Label: 'bash' }],
  });
  RemoteDesktop.SetAvailability(Socket, {
    Available: true,
    Reason: null,
    Control: true,
    ControlReason: null,
    SecureDesktop: null,
  });
  Elevation.SetAvailability(Socket, { Available: true, Reason: null, Mode: 'helper' });
  await H.Clients.MarkApplicationCritical('c1', { Name: 'QLab' });
  await H.Clients.SetRunningApplications('c1', Applications(['QLab', 'Safari']));
  await H.Clients.SetDisplayList('c1', [Display('left'), Display('right')]);
  await settle();
  H.fired.length = 0;

  /** What ReinitializeSystem does with the clients, in its order. */
  H.openShow = async () => {
    await H.Alerts.Reload();
    await H.Clients.ClearCache();
    const [, List] = await H.Clients.GetAll();
    for (const Entry of List) H.Alerts.ForgetClient(Entry.UUID);
    await settle();
  };
  H.client = async () => {
    const [, Entry] = await H.Clients.Get('c1');
    return Entry;
  };
  /** Past the time after coming online in which nothing counts as missing. */
  H.warm = async () => {
    const Entry = await H.client();
    Entry.OnlineSince = Date.now() - CLIENT_STARTUP_GRACE_MS - 1;
    Entry._refreshClientHealthState();
  };
  return H;
}

test('opening shows runs no alert rule for a client that never left', async () => {
  const H = await start();
  for (let Show = 0; Show < 2; Show++) {
    await H.openShow();
    const Entry = await H.client();
    assert.equal(Entry.Online, true);
    assert.equal(Entry.Terminal.Available, true, 'its Live Terminal is offered again');
    assert.equal(Entry.RemoteDesktop.Available, true, 'and its screen');
    assert.equal(Entry.Elevation.Available, true, 'and its administrator rights');
    await H.beat('c1');
    await settle();
  }
  assert.deepEqual(H.fired, []);
});

test('changes that arrive before the next full list run no rule and degrade nothing', async () => {
  const H = await start();
  await H.openShow();
  await H.warm();

  await H.Clients.SetRunningApplications('c1', NothingChanged);
  await H.Clients.ApplyApplicationDelta('c1', {
    Started: [{ Name: 'Notes', Count: 1 }],
    Stopped: [],
    Changed: [],
    SampledAt: 3,
    TotalCount: 3,
    Truncated: false,
    Status: Ok,
  });
  await H.Clients.ApplyDisplayDelta('c1', { Added: [], Changed: [Display('left')], Removed: [] });
  await settle();
  assert.equal((await H.client()).Degraded, false);

  await H.Clients.SetRunningApplications('c1', Applications(['QLab', 'Safari', 'Notes']));
  await H.Clients.SetDisplayList('c1', [Display('left'), Display('right')]);
  await settle();
  assert.equal((await H.client()).Degraded, false);
  assert.deepEqual(H.fired, []);

  // From there on a real change is news again.
  await H.Clients.ApplyApplicationDelta('c1', {
    Started: [],
    Stopped: ['QLab'],
    Changed: [],
    SampledAt: 5,
    TotalCount: 2,
    Truncated: false,
    Status: Ok,
  });
  await settle();
  assert.ok(H.fired.includes('APPLICATION_STOPPED:c1'), H.fired.join());
});
