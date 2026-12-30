const test = require('node:test');
const assert = require('node:assert/strict');

const { boot } = require('../test-support/client-alerts-harness');
const { CLIENT_STARTUP_GRACE_MS } = require('../dist/Modules/Config/constants');
const Services = require('../dist/Modules/ClientManager/services');
const { Manager: SocketValidation } = require('../dist/Modules/SocketValidation');
const { Manager: IPCValidation } = require('../dist/Modules/IPCValidation');
const { ToPublicClient } = require('../dist/Modules/Server/serializers');
const { DiffIntoBaseline } = require('../dist/Modules/Server/client-push');

// Monitored services: what a report and a change make of the list, what a
// monitored one is judged on, the boundaries (socket and IPC validation), and the
// path through the real ClientManager and a throwaway SQLite database. Alerts,
// history and the audit log are in service-monitoring-events.test.js.

const {
  service,
  report,
  delta,
  connect,
  startClient,
} = require('../test-support/service-fixtures');

function critical(Overrides = {}) {
  return Services.normalizeCriticalServiceEntry({
    Name: 'Spooler',
    Scope: 'system',
    DisplayName: 'Print Spooler',
    ...Overrides,
  });
}

function judge(Live, Critical = critical(), Before = null, Now = 1000, Truncated = false) {
  return Services.JudgeService(Live, Critical, Before, Truncated, Now);
}

// --- Reports and changes --------------------------------------------------------

test('a report is read entry by entry: bad ones dropped, unknown words made unknown', () => {
  const Read = SocketValidation.Services({
    SampledAt: 5,
    Status: { State: 'ok', Message: null, Platform: 'win32', Backend: 'windows' },
    Administrator: 'something new',
    Truncated: 'yes',
    Items: [
      service({ State: 'hibernating', Startup: 'sometimes', Pid: -4, ExitCode: 'x', Extra: 1 }),
      service({ Name: '  ' }),
      service({ Name: 'Other', Scope: 'galaxy' }),
      service({ Name: 7 }),
      null,
      'Spooler',
      service({ Name: 'Long', DisplayName: 'x'.repeat(5000), NeedsAdministrator: true }),
    ],
  });
  assert.equal(Read.Administrator, 'not-needed');
  assert.equal(Read.Truncated, false);
  assert.deepEqual(Read.Items[0], {
    Name: 'Spooler',
    Scope: 'system',
    DisplayName: 'Print Spooler',
    State: 'unknown',
    Startup: null,
    Pid: null,
    ExitCode: null,
  });
  assert.deepEqual(
    Read.Items.map((Item) => Item.Name),
    ['Spooler', 'Long']
  );
  assert.equal(Read.Items[1].DisplayName.length, 256);
  assert.equal(Read.Items[1].NeedsAdministrator, true);
});

test('what is not a report, or is absurdly large, is refused', () => {
  assert.throws(() => SocketValidation.Services([]));
  assert.throws(() => SocketValidation.Services({ Items: 'all of them' }));
  assert.throws(() => SocketValidation.Services({ Items: Array(4097).fill(service()) }));
  assert.throws(() => SocketValidation.ServiceDelta(null));
  assert.throws(() => SocketValidation.ServiceDelta({ Removed: Array(4097).fill(service()) }));
});

test('changes amend the list; services are known by scope and case-insensitive name', () => {
  const First = Services.ServicesFromReport(
    null,
    SocketValidation.Services(
      report([service(), service({ Name: 'SPOOLER' }), service({ Scope: 'user' })])
    )
  );
  assert.deepEqual([...First.Items.keys()], ['system:spooler', 'user:spooler']);

  const Next = Services.ServicesWithDelta(
    First,
    SocketValidation.ServiceDelta(
      delta(
        [service({ Name: 'spooler', State: 'stopped' }), service({ Name: 'New' })],
        [{ Name: 'SPOOLER', Scope: 'user' }]
      )
    )
  );
  assert.deepEqual([...Next.Items.keys()], ['system:spooler', 'system:new']);
  assert.equal(Next.Items.get('system:spooler').State, 'stopped');
  assert.notEqual(Next.Version, First.Version);
  assert.equal(First.Items.get('system:spooler').State, 'running', 'the old list is untouched');
});

test('a keepalive, a repeat and a new process ID alone are not a different list', () => {
  const First = Services.ServicesFromReport(null, SocketValidation.Services(report([service()])));
  const Kept = Services.ServicesWithDelta(First, SocketValidation.ServiceDelta(delta()));
  assert.equal(Kept.Version, First.Version);
  assert.equal(Kept.Items, First.Items);
  const Again = Services.ServicesFromReport(
    Kept,
    SocketValidation.Services(report([service({ Pid: 99 })]))
  );
  assert.equal(Again.Version, First.Version);
  assert.equal(Again.Items.get('system:spooler').Pid, 99);
});

test('a failed report keeps the list read before it, so a later change still fits', () => {
  const First = Services.ServicesFromReport(null, SocketValidation.Services(report([service()])));
  const Failed = Services.ServicesFromReport(First, SocketValidation.Services(report([], 'error')));
  assert.equal(Failed.Status.State, 'error');
  assert.equal(Failed.Items.size, 1);
});

test('changes cannot grow the list without end', () => {
  const Many = Array.from({ length: 4096 }, (_, i) => service({ Name: `s${i}` }));
  const First = Services.ServicesFromReport(null, SocketValidation.Services(report(Many)));
  const Next = Services.ServicesWithDelta(
    First,
    SocketValidation.ServiceDelta(
      delta([service({ Name: 'one-more' }), service({ Name: 's1', State: 'stopped' })])
    )
  );
  assert.equal(Next.Items.size, 4096);
  assert.equal(Next.Truncated, true);
  assert.equal(Next.Items.get('system:s1').State, 'stopped');
});

// --- Judging --------------------------------------------------------------------

test('a service that should be running faults when it is not, in words', () => {
  const Cases = [
    ['running', null],
    ['stopped', 'Print Spooler is stopped'],
    ['paused', 'Print Spooler is paused'],
    ['failed', 'Print Spooler has failed'],
  ];
  for (const [State, Issue] of Cases) {
    assert.equal(judge(service({ State })).Issue, Issue);
  }
  assert.equal(
    judge(service({ State: 'failed', ExitCode: 1 })).Issue,
    'Print Spooler has failed (exit code 1)'
  );
  // macOS says which signal ended it.
  assert.equal(
    judge(service({ State: 'failed', ExitCode: -11 })).Issue,
    'Print Spooler has failed (signal 11)'
  );
  assert.equal(judge(null).Issue, 'Print Spooler is no longer installed');
  assert.equal(
    judge(service({ State: 'stopped', DisplayName: null })).Issue,
    'Print Spooler is stopped'
  );
  assert.equal(
    judge(service({ State: 'stopped', DisplayName: null }), critical({ DisplayName: null })).Issue,
    'Spooler is stopped'
  );
});

test('a service that should be stopped faults when it runs, and is fine gone or failed', () => {
  const Stopped = critical({ Expected: 'stopped' });
  assert.equal(
    judge(service({ State: 'running' }), Stopped).Issue,
    'Print Spooler is running and should be stopped'
  );
  assert.equal(
    judge(service({ State: 'paused' }), Stopped).Issue,
    'Print Spooler is paused and should be stopped'
  );
  for (const Live of [service({ State: 'stopped' }), service({ State: 'failed' }), null]) {
    assert.deepEqual([judge(Live, Stopped).Issue, judge(Live, Stopped).Judged], [null, true]);
  }
});

test('an unreadable service, and one missing from a cut-off list, are not judged', () => {
  for (const Verdict of [
    judge(service({ State: 'unknown', NeedsAdministrator: true })),
    judge(null, critical(), null, 1000, true),
  ]) {
    assert.deepEqual([Verdict.Judged, Verdict.Issue], [false, null]);
  }
});

test('a restart keeps the verdict it had, until starting takes over a minute', () => {
  const Healthy = judge(service());
  const Faulty = judge(service({ State: 'stopped' }));
  const Starting = service({ State: 'starting' });

  assert.equal(judge(Starting).Judged, false, 'nothing known before it');
  const Fine = judge(Starting, critical(), Healthy, 5000);
  assert.deepEqual([Fine.Judged, Fine.Issue], [true, null]);
  const Bad = judge(service({ State: 'stopping' }), critical(), Faulty, 5000);
  assert.equal(Bad.Issue, 'Print Spooler is stopped');

  assert.equal(judge(Starting, critical(), Fine, 65_000).Issue, null);
  const Stuck = judge(Starting, critical(), Fine, 65_001);
  assert.equal(Stuck.Issue, 'Print Spooler is still starting');
  // Going round between the two is still not running.
  assert.equal(
    judge(service({ State: 'stopping' }), critical(), Stuck, 70_000).Issue,
    'Print Spooler is still stopping'
  );
  assert.equal(judge(service(), critical(), Stuck, 71_000).Issue, null);
  // The clock went back: the minute starts again rather than lasting as long.
  assert.equal(judge(Starting, critical(), Fine, 10).MovingSince, 10);
});

// --- IPC boundary ---------------------------------------------------------------

test('a mark names a service and at most what it should be doing', () => {
  assert.deepEqual(
    IPCValidation.CriticalServicePayload({
      Name: ' Spooler ',
      Scope: 'system',
      Expected: 'stopped',
      Junk: 1,
    }),
    { Name: 'Spooler', Scope: 'system', Expected: 'stopped' }
  );
  assert.deepEqual(IPCValidation.CriticalServicePayload({ Name: 'a', Scope: 'user' }), {
    Name: 'a',
    Scope: 'user',
  });
  for (const Bad of [
    null,
    { Name: '', Scope: 'system' },
    { Name: 'a' },
    { Name: 'a', Scope: 'all' },
    { Name: 'a', Scope: 'system', Expected: 'paused' },
    { Name: 'a', Scope: 'system', Expected: null },
  ]) {
    assert.throws(() => IPCValidation.CriticalServicePayload(Bad));
  }
  assert.equal(IPCValidation.ServiceKey('system:spooler'), 'system:spooler');
  assert.throws(() => IPCValidation.ServiceKey(''));
});

// --- Through the ClientManager ----------------------------------------------------

test('monitoring a service is stored, changed, removed, and survives a restart', async () => {
  const H = await startClient(await boot({ rules: [] }));
  await H.link.report([service()]);
  assert.deepEqual(
    await H.Clients.MarkServiceCritical('c1', { Name: 'SPOOLER', Scope: 'system' }),
    [null, true]
  );
  const { Timestamp, ...Entry } = H.client.CriticalServices[0];
  assert.ok(Timestamp > 0);
  assert.deepEqual(Entry, {
    Key: 'system:spooler',
    Name: 'Spooler',
    Scope: 'system',
    DisplayName: 'Print Spooler',
    Expected: 'running',
  });
  assert.deepEqual(
    await H.Clients.MarkServiceCritical('c1', {
      Name: 'Spooler',
      Scope: 'system',
      Expected: 'stopped',
    }),
    [null, false]
  );
  // Omitted: it keeps its value.
  await H.Clients.MarkServiceCritical('c1', { Name: 'Spooler', Scope: 'system' });

  await H.Clients.ClearCache();
  await H.Clients.Init();
  const [, Again] = await H.Clients.Get('c1');
  assert.deepEqual(Again.CriticalServices, [{ ...Entry, Expected: 'stopped', Timestamp }]);
  assert.equal(Again.ServiceStatus, null);

  assert.deepEqual(await H.Clients.RemoveServiceCritical('c1', 'system:Spooler'), [null, true]);
  assert.deepEqual(Again.CriticalServices, []);
  const [, Rows] = await H.db.All('SELECT * FROM CriticalServices');
  assert.equal(Rows.length, 0);
});

test('a service the client never reported cannot be monitored', async () => {
  const H = await startClient(await boot({ rules: [] }));
  await H.link.report([service()]);
  const [Err] = await H.Clients.MarkServiceCritical('c1', { Name: 'Nope', Scope: 'system' });
  assert.match(Err, /not on this client/);
  const [KeyErr] = await H.Clients.RemoveServiceCritical('c1', 'spooler');
  assert.match(KeyErr, /name is required/);
});

test('a stopped, failed or removed service degrades the client; starting it clears that', async () => {
  const H = await startClient(await boot({ rules: [] }));
  await H.link.report([service(), service({ Name: 'wuauserv', DisplayName: 'Windows Update' })]);
  await H.mark('Spooler');
  await H.mark('wuauserv', 'stopped');
  assert.deepEqual(H.client.DegradedWarnings, ['Windows Update is running and should be stopped']);

  await H.link.change([service({ Name: 'wuauserv', State: 'stopped' })]);
  assert.equal(H.client.Degraded, false);
  await H.link.change([service({ State: 'failed', ExitCode: 3 })]);
  assert.deepEqual(H.client.DegradedWarnings, ['Print Spooler has failed (exit code 3)']);
  await H.link.change([], [{ Name: 'Spooler', Scope: 'system' }]);
  assert.deepEqual(H.client.DegradedWarnings, ['Print Spooler is no longer installed']);
  const [Gone] = H.client.ServiceStatus.Monitored;
  assert.deepEqual([Gone.Name, Gone.Missing, Gone.State], ['Spooler', true, 'unknown']);
  // Its condition can still be edited while it is away.
  assert.deepEqual(await H.mark('Spooler', 'stopped'), [null, false]);
  assert.equal(H.client.Degraded, false);
  await H.mark('Spooler', 'running');
  await H.link.change([service()]);
  assert.equal(H.client.Degraded, false);
});

test('a service that is still starting while the machine boots is held, then published', async () => {
  const H = await startClient(await boot({ rules: [] }), { warm: false });
  await H.link.report([service()]);
  await H.mark('Spooler');
  await H.link.change([service({ State: 'stopped' })]);
  assert.deepEqual([H.client.Degraded, H.client.Initialising], [false, true]);
  H.client.OnlineSince = Date.now() - CLIENT_STARTUP_GRACE_MS - 1;
  H.client._refreshClientHealthState();
  assert.deepEqual([H.client.Degraded, H.client.Initialising], [true, false]);
});

test('a failed read, or going offline, judges nothing; the list stays to look at', async () => {
  const H = await startClient(await boot({ rules: [] }));
  await H.link.report([service({ State: 'stopped' })]);
  await H.mark('Spooler');
  assert.equal(H.client.Degraded, true);

  await H.link.report([], 'error');
  assert.equal(H.client.Degraded, false);
  assert.equal(H.client.ServiceStatus.Status.State, 'error');
  assert.equal(H.client.ServiceStatus.TotalCount, 1);
  await H.link.change([]);
  assert.equal(H.client.Degraded, true);

  const Before = H.client.ServiceStatus.Revision;
  H.client.SetOnline(false);
  assert.equal(H.client.HasServiceTelemetry, false);
  assert.equal(H.client.ServiceStatus.SampledAt, null);
  assert.deepEqual(H.client.ServiceStatus.Monitored[0].Issues, []);
  assert.ok(H.client.ServiceStatus.Revision > Before);
  const [, List] = await H.Clients.GetServices('c1');
  assert.equal(List.length, 1);
  // Marking while it is away does not make it look as if it had reported.
  await H.mark('Spooler', 'stopped');
  assert.equal(H.client.ServiceStatus.SampledAt, null);

  H.client.SetOnline(true);
  H.warm();
  assert.equal(H.client.Degraded, false);
});

test('the whole list is asked for: monitored ones marked, gone ones included, by name', async () => {
  const H = await startClient(await boot({ rules: [] }));
  assert.deepEqual(await H.Clients.GetServices('c1'), [null, null]);
  await H.link.report([
    service(),
    service({ Name: 'b10', DisplayName: null, BuiltIn: true }),
    service({ Name: 'b9', DisplayName: null, State: 'unknown', NeedsAdministrator: true }),
  ]);
  await H.mark('Spooler');
  await H.mark('b9');
  await H.link.change([], [{ Name: 'spooler', Scope: 'system' }]);
  const [, List] = await H.Clients.GetServices('c1');
  assert.deepEqual(
    List.map((S) => [S.Key, S.IsCritical, S.Expected, S.Missing, S.Issues.length]),
    [
      ['system:b9', true, 'running', undefined, 0],
      ['system:b10', false, undefined, undefined, 0],
      ['system:spooler', true, 'running', true, 1],
    ]
  );
  assert.equal(H.client.ServiceStatus.NeedsAdministratorCount, 1);
  const [Err] = await H.Clients.GetServices('nobody');
  assert.ok(Err);
});

test('with 900 services a keepalive pushes nothing and a change only the small status', async () => {
  const H = await startClient(await boot({ rules: [] }));
  const Many = Array.from({ length: 900 }, (_, i) =>
    service({ Name: `service-${i}`, DisplayName: `A service with a name, number ${i}` })
  );
  await H.link.report(Many);
  await H.mark('service-1');
  await H.mark('service-2');
  let Pushed = 0;
  H.bus.on('ClientUpdated', () => Pushed++);
  const Baseline = {};
  const patch = () => DiffIntoBaseline('c1', Baseline, ToPublicClient(H.client));
  patch();

  const { SampledAt, Revision } = H.client.ServiceStatus;
  await H.link.change([], [], SampledAt + 20_000);
  await H.link.report(Many, 'ok', SampledAt + 40_000);
  assert.equal(Pushed, 0);
  assert.equal(patch(), null);
  assert.equal(H.client.ServiceStatus.SampledAt, SampledAt + 40_000);

  await H.link.change([{ ...Many[500], State: 'stopped' }]);
  assert.equal(Pushed, 1);
  const Patch = patch();
  assert.deepEqual(Object.keys(Patch), ['UUID', 'ServiceStatus']);
  assert.ok(Patch.ServiceStatus.Revision > Revision);
  const Size = JSON.stringify(Patch).length;
  assert.ok(Size < 1500, `${Size} bytes for two monitored services`);
  // Nor is the list anywhere else on the client, which alerts pass on whole.
  assert.ok(!JSON.stringify(H.client).includes('service-500'));
});

test('a client that never reports services has none to show and nothing to fault', async () => {
  const H = await startClient(await boot({ rules: [] }));
  assert.equal(H.client.ServiceStatus, null);
  assert.equal(H.client.Degraded, false);
  const View = ToPublicClient(H.client);
  assert.equal(View.ServiceStatus, null);
  assert.deepEqual(View.CriticalServices, []);
  // Not one invented for a monitor or dummy either, which carry no such field.
  assert.equal(ToPublicClient({ UUID: 'x' }).ServiceStatus, null);
  H.client.SetOnline(false);
  assert.equal(H.client.ServiceStatus, null);
});

test('replacing a client moves what is monitored and forgets the old machine; deleting clears it', async () => {
  const H = await startClient(await boot({ rules: [] }));
  await H.link.report([service()]);
  await H.mark('Spooler', 'stopped');
  H.client.SetOnline(false);
  const [Err, Replaced] = await H.Clients.ReplaceClient('c1', 'c2');
  assert.equal(Err, null);
  assert.equal(Replaced.ServiceStatus, null);
  assert.deepEqual(await H.Clients.GetServices('c2'), [null, null]);
  assert.equal(Replaced.CriticalServices[0].Expected, 'stopped');

  Replaced.SetOnline(true);
  Replaced.OnlineSince = 1;
  await connect(H.Clients, 'c2').report([service()]);
  assert.equal(Replaced.Degraded, true);

  const [, Rows] = await H.db.All('SELECT UUID FROM CriticalServices');
  assert.deepEqual(Rows, [{ UUID: 'c2' }]);
  await H.Clients.Delete('c2');
  const [, After] = await H.db.All('SELECT UUID FROM CriticalServices');
  assert.deepEqual(After, []);
});

test('the Web UI and the SDK are told whether a client has administrator rights', () => {
  const Elevation = { Available: true, Reason: null, Mode: 'helper' };
  assert.deepEqual(ToPublicClient({ UUID: 'c1', Elevation }).Elevation, Elevation);
  assert.equal(ToPublicClient({ UUID: 'c1' }).Elevation, null);
});
