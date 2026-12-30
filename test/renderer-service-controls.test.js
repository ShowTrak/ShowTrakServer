// The Start, Restart and Stop buttons on a service's card: which are there and
// what they say (lib/services.ts), and pressing one (client-info-services.ts).
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const test = require('node:test');
const assert = require('node:assert/strict');
const { installMiniDom } = require('../test-support/renderer-mini-dom');

const Page = installMiniDom('SHOWTRAK_CLIENT_INFO_SERVICES_MONITORED');
const Lib = require('../dist-test/UI/js/app/lib/services.js');
const Toasts = require('../dist-test/UI/js/app/lib/toasts.js');
const { Capabilities } = require('../dist-test/UI/js/app/state/capabilities.js');
const Lock = require('../dist-test/UI/js/app/monitoring-lock.js');
const Section = require('../dist-test/UI/js/app/client-info-services.js');

function service(Overrides = {}) {
  return {
    Key: 'system:spooler',
    Name: 'Spooler',
    Scope: 'system',
    DisplayName: 'Print Spooler',
    State: 'running',
    Startup: 'automatic',
    Pid: 1,
    ExitCode: null,
    IsCritical: true,
    Expected: 'running',
    Issues: [],
    ...Overrides,
  };
}

function client(Service = service(), Overrides = {}) {
  return {
    UUID: 'c1',
    Nickname: 'FOH',
    Online: true,
    Version: '3.32.1',
    Elevation: { Available: true, Reason: null, Mode: 'helper' },
    ServiceStatus: {
      SampledAt: 1,
      Status: { State: 'ok', Message: null, Platform: 'win32' },
      Administrator: 'used',
      TotalCount: 1,
      NeedsAdministratorCount: 0,
      Revision: 1,
      Monitored: [Service],
    },
    ...Overrides,
  };
}

const offered = (Service, Overrides) =>
  Lib.ServiceControls(client(Service, Overrides), service(Service)).map(
    (Control) => Control.Action
  );

// --- Which buttons ------------------------------------------------------------------

test('a stopped service can be started, a running one restarted or stopped', () => {
  const For = (State) => offered({ State });
  assert.deepEqual(For('stopped'), ['start']);
  assert.deepEqual(For('failed'), ['start']);
  assert.deepEqual(For('running'), ['restart', 'stop']);
  assert.deepEqual(For('paused'), ['restart', 'stop']);
  for (const State of ['starting', 'stopping', 'unknown']) assert.deepEqual(For(State), [], State);
});

test('there are none for what cannot be controlled at all', () => {
  assert.deepEqual(offered({ Missing: true, State: 'stopped' }), []);
  assert.deepEqual(offered({ BuiltIn: true }), []);
  assert.deepEqual(offered({}, { Online: false }), []);
  assert.deepEqual(offered({}, { ServiceStatus: null }), []);
  const Retired = client();
  Retired.ServiceStatus.SampledAt = null;
  assert.deepEqual(Lib.ServiceControls(Retired, service()), []);
});

test('one that cannot be carried out stays, and says why', () => {
  const [Restart, Stop] = Lib.ServiceControls(client(), service({ Startup: 'disabled' }));
  assert.match(Restart.Blocked, /disabled/);
  assert.equal(Stop.Blocked, null);
  const NoHelper = client(service(), { Elevation: { Available: false, Reason: 'not-installed' } });
  for (const Control of Lib.ServiceControls(NoHelper, service())) {
    assert.match(Control.Blocked, /administrator helper is not installed/);
  }
  const [Own] = Lib.ServiceControls(
    {
      ...NoHelper,
      ServiceStatus: { ...NoHelper.ServiceStatus, Status: { State: 'ok', Platform: 'linux' } },
    },
    service({ Scope: 'user', State: 'stopped' })
  );
  assert.deepEqual([Own.Action, Own.Blocked], ['start', null]);
});

test('while one is under way all stay in their place, whatever the service does meanwhile', () => {
  for (const State of ['running', 'stopping', 'stopped']) {
    const [Restart, Stop, ...Rest] = Lib.ServiceControls(client(), service({ State }), {
      Pending: 'stop',
      Failed: null,
    });
    assert.deepEqual([Restart.Action, Stop.Action, Rest.length], ['restart', 'stop', 0], State);
    assert.deepEqual([Stop.Busy, Stop.Label], [true, 'Stopping Print Spooler']);
    assert.deepEqual([Restart.Busy, !!Restart.Blocked], [false, true]);
  }
});

test('a failure stays on its button while the service is between two states', () => {
  const State = { Pending: null, Failed: { Action: 'stop', Reason: 'It is taking longer.' } };
  const [Only, ...Rest] = Lib.ServiceControls(client(), service({ State: 'stopping' }), State);
  assert.deepEqual([Only.Action, Only.Failed, Rest.length], ['stop', 'It is taking longer.', 0]);
});

test('stop and restart ask first, and stop says when it will raise an alert', () => {
  const Ask = (Action, Overrides) =>
    Lib.ServiceControlQuestion(client(), service(Overrides), Action);
  assert.equal(Ask('start'), null);
  assert.equal(Ask('restart').Message, 'Restart "Print Spooler" on "FOH"?');
  assert.match(Ask('stop').Message, /^Stop "Print Spooler" on "FOH"\?.*raises an alert\.$/);
  assert.equal(Ask('stop').ConfirmLabel, 'Stop Service');
  assert.doesNotMatch(Ask('stop', { IsCritical: false }).Message, /alert/);
  assert.doesNotMatch(Ask('stop', { Expected: 'stopped' }).Message, /alert/);
});

// --- Markup ---------------------------------------------------------------------------

test('a button names its service, and a blocked one is out of the Show mode lock', () => {
  const NoHelper = client(service(), { Elevation: { Available: false, Reason: 'not-installed' } });
  const Hostile = service({ DisplayName: '"><img src=x>' });
  const Free = Section.ServiceCardHtml(service(), Lib.ServiceControls(client(), service()));
  assert.match(Free, /aria-label="Stop Print Spooler"/);
  assert.doesNotMatch(Free, /data-blocked-reason|aria-disabled/);
  const Blocked = Section.ServiceCardHtml(Hostile, Lib.ServiceControls(NoHelper, Hostile));
  assert.match(Blocked, /aria-disabled="true" data-blocked-reason="The administrator helper/);
  assert.doesNotMatch(Blocked, /<img/);
  // monitoring-lock.ts goes by this class.
  assert.doesNotMatch(Blocked, /SHOWTRAK_CARD_CONTROL[^>]*SHOWTRAK_TOGGLE_CRITICAL_USB/);
  assert.doesNotMatch(Section.ServiceCardHtml(service()), /SHOWTRAK_CARD_CONTROL/);
});

// --- Pressing one -------------------------------------------------------------------------

/** The section on the page, with `$` finding only what these handlers use. */
function open(Client = client()) {
  const Handlers = {};
  const Real = global.$;
  const Asked = [];
  const Said = [];
  const H = { Asked, Said, Questions: [], Opened: [], InSight: true, Confirm: true, Client };
  const Bound = {
    off: () => Bound,
    on(Name, Selector, Handler) {
      Handlers[Selector] = Handler;
      return Bound;
    },
  };
  const Wrapped = (El) => ({ attr: (Name) => El.getAttribute(Name) ?? undefined });
  const None = { val: () => '', is: () => false, prop() {}, html() {}, toggleClass() {} };
  global.$ = (What) => {
    if (What === '#CLIENT_INFO_SERVICES_SECTION') return Object.assign(Bound, { 0: Page.Host });
    if (What === '#SHOWTRAK_CLIENT_INFO_SERVICES_MONITORED') return { 0: Page.Host };
    if (typeof What === 'string') return { ...None, addClass() {} };
    return Wrapped(What);
  };
  // Whether the button can be seen, so that the popover opens on it.
  Lock.ShowReason = (Button) => {
    H.Opened.push([Button.getAttribute('data-control'), Button.getAttribute('data-failed-reason')]);
    return H.InSight;
  };
  Toasts.ConfirmationDialog = async (Message) => {
    H.Questions.push(Message);
    return H.Confirm;
  };
  global.window.API = {
    ControlClientService: (...Args) =>
      new Promise((Answer, Fail) => Asked.push({ Args, Answer, Fail })),
  };
  H.buttons = () => Page.Host.querySelectorAll('.SHOWTRAK_CARD_CONTROL');
  H.actions = () => H.buttons().map((El) => El.getAttribute('data-control'));
  H.press = (Action) => {
    const Button = H.buttons().find((El) => El.getAttribute('data-control') === Action);
    return Handlers['.SHOWTRAK_CARD_CONTROL'].call(Button);
  };
  H.render = (Next = H.Client) => Section.RenderClientInfoServices((H.Client = Next));
  H.close = () => {
    Section.ClearClientInfoServices();
    global.$ = Real;
  };
  Section.BindClientInfoServiceHandlers(
    () => 'c1',
    async () => H.render(),
    (Message, Type) => Said.push([Type, Message])
  );
  H.render();
  return H;
}

const settle = () => new Promise((Resolve) => setImmediate(Resolve));

test('a confirmed stop is asked for once, shows busy through a redraw, then says it is done', async () => {
  const H = open();
  const Done = H.press('stop');
  await settle();
  assert.equal(H.Questions.length, 1);
  assert.deepEqual(H.Asked[0].Args, ['c1', { Name: 'Spooler', Scope: 'system', Action: 'stop' }]);
  assert.deepEqual(H.actions(), ['restart', 'stop']);
  assert.equal(H.buttons()[1].getAttribute('aria-busy'), 'true');

  H.render(client(service({ State: 'stopping' })));
  assert.equal(H.buttons()[1].getAttribute('aria-busy'), 'true');
  H.press('stop');
  // Closed and opened again: it is still under way.
  Section.ClearClientInfoServices();
  H.render();
  assert.equal(H.buttons()[1].getAttribute('aria-busy'), 'true');
  assert.equal(H.Asked.length, 1);

  H.Client = client(service({ State: 'stopped' }));
  H.Asked[0].Answer([null, true]);
  await Done;
  assert.deepEqual(H.actions(), ['start']);
  assert.deepEqual(H.Said, [['success', 'Print Spooler stopped on FOH.']]);
  H.close();
});

test('cancelling asks nothing of the client', async () => {
  const H = open();
  H.Confirm = false;
  await H.press('restart');
  assert.deepEqual([H.Questions.length, H.Asked.length, H.Said.length], [1, 0, 0]);
  assert.deepEqual(H.actions(), ['restart', 'stop']);
  H.close();
});

test('a start is not asked about, and a failure is told on the button, which works again', async () => {
  const H = open(client(service({ State: 'stopped' })));
  let Done = H.press('start');
  H.Asked[0].Answer(['It is not a valid program', null]);
  await Done;
  assert.deepEqual(H.Opened, [['start', 'It is not a valid program']]);
  assert.deepEqual(H.Said, [], 'the popover says it, so no toast does');
  const [Start] = H.buttons();
  assert.equal(Start.getAttribute('aria-disabled'), null);
  assert.ok(Start.querySelector('.bi-exclamation-triangle-fill'));

  // Pressed again, and out of sight by the time it fails.
  H.InSight = false;
  Done = H.press('start');
  assert.equal(H.buttons()[0].getAttribute('data-failed-reason'), null);
  H.Asked[1].Fail(new Error('bridge gone'));
  await Done;
  assert.equal(H.Questions.length, 0);
  assert.deepEqual(H.Said, [['error', 'Print Spooler on FOH: No answer from the server']]);
  assert.equal(H.buttons()[0].getAttribute('data-failed-reason'), 'No answer from the server');

  // It runs after all.
  H.render(client(service()));
  H.render(client(service({ State: 'stopped' })));
  assert.equal(H.buttons()[0].getAttribute('data-failed-reason'), null);
  H.close();
});

test('a restart that only stopped it is a start that failed', async () => {
  const H = open();
  const Done = H.press('restart');
  await settle();
  H.Client = client(service({ State: 'stopped' }));
  H.Asked[0].Answer(['It ended with exit code 1', null]);
  await Done;
  assert.deepEqual(H.Opened, [['start', 'It ended with exit code 1']]);
  H.close();
});

test('a blocked button asks nothing, and a Web UI without the script permission has none', async () => {
  const H = open(client(service(), { Elevation: { Available: false, Reason: 'not-installed' } }));
  await H.press('stop');
  assert.deepEqual([H.Questions.length, H.Asked.length], [0, 0]);
  Capabilities.allowRemoteScripts = false;
  H.render(client());
  assert.deepEqual(H.actions(), []);
  Capabilities.allowRemoteScripts = true;
  H.close();
});
