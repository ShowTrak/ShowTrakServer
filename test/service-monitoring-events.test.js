const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { boot, settle } = require('../test-support/client-alerts-harness');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { serverPath, loggerStub, makeSocket } = require('../test-support/server-module-harness');
const { service, report, delta, startClient, textOf } = require('../test-support/service-fixtures');
const { describeContext, triggerMatches } = require('../dist/Modules/AlertsManager/evaluation');
const { DiffClientStatus } = require('../dist/Modules/AuditLog/status');
const History = require('../dist/main/monitoring-history');

// What a monitored service leaves behind when it changes: alerts, the audit log
// and its timeline; and the client namespace that takes the reports in.

/** Every alert-worthy event, as "+" (fault) or "-" (over) with its trigger. */
async function watched(Options) {
  const H = await startClient(await boot({ rules: [] }), Options);
  H.events = [];
  H.bus.on('ClientHealthEvent', (_Client, Event) => {
    H.events.push([Event.Condition.Active ? '+' : '-', ...Event.TriggerTypes].join(' '));
    H.last = Event;
  });
  H.taken = () => H.events.splice(0);
  return H;
}

test('leaving the expected state and returning to it are each raised once', async () => {
  const H = await watched();
  await H.link.report([service()]);
  await H.mark('Spooler');
  assert.deepEqual(H.taken(), []);

  await H.link.change([service({ State: 'stopped' })]);
  await H.link.change([]);
  await H.link.change([service({ State: 'failed', ExitCode: 1 })]);
  assert.deepEqual(H.taken(), ['+ CRITICAL_SERVICE_FAULT']);
  // On its way back is not back yet.
  await H.link.change([service({ State: 'starting' })]);
  assert.deepEqual(H.taken(), []);
  assert.equal(H.client.Degraded, true);
  await H.link.change([service()]);
  assert.deepEqual(H.taken(), ['- CRITICAL_SERVICE_RECOVERED']);

  // A restart that takes a moment is no news at all.
  await H.link.change([service({ State: 'stopping' })]);
  await H.link.change([service({ State: 'starting' })]);
  await H.link.change([service()]);
  assert.deepEqual(H.taken(), []);
});

test('monitoring a stopped service is not an alert; stopping it later is', async () => {
  const H = await watched();
  await H.link.report([service({ State: 'stopped' })]);
  await H.mark('Spooler');
  await H.link.change([service()]);
  await H.mark('Spooler', 'stopped');
  await H.mark('Spooler', 'running');
  assert.deepEqual(H.taken(), []);
  await H.link.change([service({ State: 'stopped' })]);
  assert.deepEqual(H.taken(), ['+ CRITICAL_SERVICE_FAULT']);
  // No longer asked for: whatever is held for it is dropped, without a word.
  await H.Clients.RemoveServiceCritical('c1', 'system:spooler');
  assert.deepEqual(H.taken(), ['-']);
});

test('a service that did not come up with the machine is raised once start-up is over', async () => {
  const H = await watched();
  await H.link.report([service()]);
  await H.mark('Spooler');
  H.client.SetOnline(false);
  H.client.SetOnline(true);
  await H.link.report([service({ State: 'stopped' })]);
  assert.deepEqual(H.taken(), [], 'still starting up');
  H.warm();
  assert.deepEqual(H.taken(), ['+ CRITICAL_SERVICE_FAULT']);
});

test('a service that cannot be read for a while says nothing until it can', async () => {
  const H = await watched();
  await H.link.report([service()]);
  await H.mark('Spooler');
  await H.link.change([service({ State: 'unknown', NeedsAdministrator: true })]);
  assert.equal(H.client.Degraded, false);
  await H.link.change([service()]);
  await H.link.report([], 'error');
  await H.link.change([]);
  assert.deepEqual(H.taken(), []);
});

test('the alerts say which service, on which client, and what is wrong', () => {
  const Context = (TriggerType, Service) => ({
    TriggerType,
    EntityType: 'client',
    EntityName: 'FOH',
    Service,
  });
  const Fault = Context('CRITICAL_SERVICE_FAULT', {
    ...service(),
    Issues: ['Print Spooler has failed (exit code 1)'],
  });
  assert.equal(describeContext(Fault), 'FOH: Print Spooler has failed (exit code 1)');
  const Back = (Expected) =>
    describeContext(Context('CRITICAL_SERVICE_RECOVERED', { ...service(), Expected, Issues: [] }));
  assert.equal(Back('running'), 'FOH: Print Spooler is running again');
  assert.equal(Back('stopped'), 'FOH: Print Spooler is stopped again');
  assert.ok(triggerMatches({ TriggerTypes: ['CRITICAL_SERVICE_FAULT'] }, Fault));
  assert.ok(!triggerMatches({ TriggerTypes: ['CRITICAL_SERVICE_RECOVERED'] }, Fault));
});

test('the audit log names starts, stops and what should not be running', async () => {
  const H = await startClient(await boot({ rules: [] }));
  let State;
  const lines = () => {
    const Result = DiffClientStatus(State, { ...H.client, Nickname: 'FOH' });
    State = Result.State;
    return Result.Entries.map((Entry, i) => [textOf(Result.Entries)[i], ...Entry.Details]);
  };
  await H.link.report([
    service(),
    service({ Name: 'wu', DisplayName: 'Windows Update', State: 'stopped' }),
  ]);
  await H.mark('Spooler');
  await H.mark('wu', 'stopped');
  assert.deepEqual(lines(), [['FOH Connected']]);

  await H.link.change([service({ State: 'failed', ExitCode: 1 })]);
  assert.deepEqual(lines(), [
    ['Print Spooler Service Stopped', 'Failed (exit code 1)'],
    ['FOH Degraded', 'Print Spooler has failed (exit code 1)'],
  ]);
  await H.link.change([]);
  assert.deepEqual(lines(), []);
  await H.link.change([service()]);
  assert.deepEqual(lines(), [['Print Spooler Service Started'], ['FOH Recovered']]);
  await H.link.change([service({ State: 'failed', ExitCode: -11 })]);
  assert.deepEqual(lines()[0], ['Print Spooler Service Stopped', 'Failed (signal 11)']);
  await H.link.change([service()]);
  assert.deepEqual(lines(), [['Print Spooler Service Started'], ['FOH Recovered']]);
  await H.link.change([service({ Name: 'wu', DisplayName: 'Windows Update' })]);
  assert.equal(lines()[0][0], 'Windows Update: Running and should be stopped');
  // A different expectation is an edit, not a start or a stop.
  await H.mark('wu', 'running');
  assert.deepEqual(lines(), [['FOH Recovered']]);
});

test('each monitored service gets a timeline, with a gap while it cannot be read', async () => {
  const H = await startClient(await boot({ rules: [] }));
  await H.link.report([
    service(),
    service({ Name: 'wu', DisplayName: 'Windows Update', State: 'stopped' }),
  ]);
  await H.mark('Spooler');
  await H.mark('wu', 'stopped');
  const Now = Date.now() - 60_000;
  let Step = 0;
  const record = () => History.recordClientServiceHistorySamples(H.client, Now + Step++ * 1000);
  record();
  await H.link.change([service({ State: 'stopped' }), service({ Name: 'wu', State: 'running' })]);
  record();
  await H.link.change([service({ State: 'unknown' })]);
  record();
  await H.link.report([], 'error');
  record();

  const Series = Object.fromEntries(
    History.getClientServiceHistorySamples('c1').map((Entry) => [
      Entry.Key,
      Entry.samples.map((Sample) => [Sample.online, Sample.degraded]),
    ])
  );
  assert.deepEqual(Series['system:spooler'], [
    [true, false],
    [false, false],
  ]);
  assert.deepEqual(Series['system:wu'].slice(0, 2), [
    [true, false],
    [true, true],
  ]);
});

// --- The client namespace -----------------------------------------------------------

async function openSocket() {
  const applied = [];
  const { SetupClientNamespace } = loadWithMocks(serverPath('client-namespace.js'), {
    '../Logger': loggerStub,
    '../AdoptionManager': { Manager: { RemoveClientPendingAdoption: () => {} } },
    '../ClientManager': {
      Manager: {
        Exists: async () => true,
        SetServices: async (_UUID, Reported) => applied.push(Reported),
        SetTransport: async () => [null, true],
      },
    },
    '../ScriptManager': { Manager: { GetScripts: async () => [] } },
    '../ScriptExecutionManager': { Manager: { Complete: async () => {} } },
    '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-token-1' } },
    '../VariableManager': { Manager: {} },
  });
  let connection;
  SetupClientNamespace({ use: () => {}, on: (_e, h) => (connection = h) });
  const socket = makeSocket({
    query: { UUID: 'client-1', Adopted: 'true' },
    address: '127.0.0.1',
    headers: {},
  });
  await connection(socket);
  return { socket, applied };
}

test('changes before the full list are ignored; afterwards they are merged into it', async () => {
  const { socket, applied } = await openSocket();
  await socket.trigger('ServiceDelta', delta([service()]));
  assert.equal(applied.length, 0);
  await socket.trigger('Services', report([service()]));
  await socket.trigger('ServiceDelta', delta([service({ Name: 'Other' })]));
  await socket.trigger('ServiceDelta', 'nonsense');
  assert.deepEqual(
    applied.map((Reported) => [...Reported.Items.keys()]),
    [['system:spooler'], ['system:spooler', 'system:other']]
  );
});

test('opening another show puts back the services of a client that stayed connected', async () => {
  const H = await startClient(await boot({ rules: [] }));
  const { ServicesFromReport } = require('../dist/Modules/ClientManager/services');
  const { Manager: SocketValidation } = require('../dist/Modules/SocketValidation');
  await H.link.report([service()]);
  await H.mark('Spooler');
  const { RestoreConnections } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'Server', 'client-namespace-admission.js'),
    {
      '../Logger': loggerStub,
      '../Broadcast': { Manager: H.bus },
      '../ClientManager': { Manager: H.Clients },
      '../SocketValidation': { Manager: {} },
      '../SecureTransport': { Manager: {} },
    }
  );
  const Socket = {
    UUID: 'c1',
    Blocked: false,
    Transport: { Encrypted: true, Block: null },
    Services: ServicesFromReport(null, SocketValidation.Services(report([service()]))),
  };
  H.bus.on('ClientListLoaded', () =>
    RestoreConnections({ io: { sockets: { sockets: new Map([['s1', Socket]]) } } })
  );
  await H.Clients.ClearCache();
  await H.Clients.GetAll();
  await settle();
  const [, Again] = await H.Clients.Get('c1');
  assert.notEqual(Again, H.client);
  assert.equal(Again.ServiceStatus.Monitored[0].State, 'running');
  assert.equal(Again.Degraded, false);
});
