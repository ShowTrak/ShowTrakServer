// Services as a client reports them, and a connection to report them over: the
// changes merged in as Server/client-namespace-telemetry does, handed to a real
// ClientManager. For the service-monitoring tests.
const { CLIENT_STARTUP_GRACE_MS } = require('../dist/Modules/Config/constants');
const { ServicesFromReport, ServicesWithDelta } = require('../dist/Modules/ClientManager/services');
const { Manager: SocketValidation } = require('../dist/Modules/SocketValidation');

const status = (State = 'ok') => ({
  State,
  Message: null,
  Platform: 'win32',
  Backend: 'windows',
});

function service(Overrides = {}) {
  return {
    Name: 'Spooler',
    Scope: 'system',
    DisplayName: 'Print Spooler',
    State: 'running',
    Startup: 'automatic',
    Pid: 1234,
    ExitCode: null,
    ...Overrides,
  };
}

function report(Items = [service()], State = 'ok', SampledAt = 1000) {
  return {
    SampledAt,
    Status: status(State),
    Administrator: 'not-needed',
    Items,
    Truncated: false,
  };
}

function delta(Changed = [], Removed = [], SampledAt = 2000) {
  return { SampledAt, Status: status(), Administrator: 'not-needed', Changed, Removed };
}

function connect(Clients, UUID) {
  let Reported = null;
  return {
    async report(...Args) {
      Reported = ServicesFromReport(Reported, SocketValidation.Services(report(...Args)));
      return Clients.SetServices(UUID, Reported);
    },
    async change(...Args) {
      Reported = ServicesWithDelta(Reported, SocketValidation.ServiceDelta(delta(...Args)));
      return Clients.SetServices(UUID, Reported);
    },
  };
}

/** One client, online, past its start-up time (unless `warm` is false). */
async function startClient(H, { warm = true } = {}) {
  await H.Clients.Create('c1');
  const [, client] = await H.Clients.Get('c1');
  H.warm = () => {
    client.OnlineSince = Date.now() - CLIENT_STARTUP_GRACE_MS - 1;
    client._refreshClientHealthState();
  };
  client.SetOnline(true);
  if (warm) H.warm();
  H.client = client;
  H.link = connect(H.Clients, 'c1');
  H.mark = (Name, Expected) =>
    H.Clients.MarkServiceCritical('c1', { Name, Scope: 'system', Expected });
  return H;
}

const textOf = (Entries) =>
  Entries.map((Entry) => Entry.Summary.map((Segment) => Segment.T).join(''));

module.exports = { service, report, delta, status, connect, startClient, textOf };
