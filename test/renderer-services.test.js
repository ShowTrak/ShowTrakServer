// The Services section of the client info modal: lib/services.ts (which message
// it shows, the administrator card, each card's wording, what the search and
// the built-in switch leave, when the whole list is asked for) and the redraw
// that leaves unchanged cards alone (lib/keyed-cards.ts).
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const test = require('node:test');
const assert = require('node:assert/strict');

const Lib = require('../dist-test/UI/js/app/lib/services.js');

function service(Name, Overrides = {}) {
  const Scope = Overrides.Scope || 'system';
  return {
    Key: `${Scope}:${Name.toLowerCase()}`,
    Name,
    Scope,
    DisplayName: null,
    State: 'running',
    Startup: 'automatic',
    Pid: 1,
    ExitCode: null,
    IsCritical: false,
    Issues: [],
    ...Overrides,
  };
}

const monitored = (Name, Overrides = {}) =>
  service(Name, { IsCritical: true, Expected: 'running', ...Overrides });

function client(Status = {}, Overrides = {}) {
  return {
    UUID: 'c1',
    Online: true,
    Version: '3.32.1',
    ServiceStatus: {
      SampledAt: 1,
      Status: { State: 'ok', Message: null, Platform: 'win32' },
      Administrator: 'not-needed',
      TotalCount: 3,
      NeedsAdministratorCount: 0,
      Revision: 1,
      Monitored: [],
      ...Status,
    },
    ...Overrides,
  };
}

const spooler = (Overrides) => service('Spooler', { DisplayName: 'Print Spooler', ...Overrides });

// --- The section ---------------------------------------------------------------

test('the section says why there is no live list', () => {
  const State = (Status, Overrides) => Lib.GetServiceSectionState(client(Status, Overrides));
  assert.equal(State(), 'ok');
  assert.equal(State({}, { ServiceStatus: null, Version: '3.32.0' }), 'outdated');
  assert.equal(State({}, { ServiceStatus: undefined, Version: null }), 'outdated');
  // Put back on an older version: what it reported before is not coming again.
  assert.equal(State({ SampledAt: null }, { Version: '3.31.0' }), 'outdated');
  // A build that reports is new enough, whatever it calls itself.
  assert.equal(State({}, { Version: '3.0.0' }), 'ok');
  assert.equal(State({}, { Online: false }), 'offline');
  assert.equal(State({ SampledAt: null }), 'waiting');
  assert.equal(State({}, { ServiceStatus: null }), 'waiting');
  assert.equal(State({ Status: { State: 'error' } }), 'error');
  assert.equal(State({ Status: { State: 'unsupported' } }), 'unsupported');
});

test('an old client is told which version it needs', () => {
  const Old = client({}, { ServiceStatus: null, Version: '3.30.0' });
  const { Body } = Lib.ServiceSectionMessage('outdated', Old);
  assert.match(Body, /ShowTrak Client 3\.32\.1 or newer \(this client runs 3\.30\.0\)/);
  // An early beta of that release has the version but reports nothing.
  const Beta = client({}, { ServiceStatus: null, Version: '3.32.1-beta07' });
  assert.match(Lib.ServiceSectionMessage('waiting', Beta).Body, /update ShowTrak Client/);
  assert.doesNotMatch(Lib.ServiceSectionMessage('waiting', client()).Body, /update/);
});

test("the client's own words are shown when it could not read its services", () => {
  const Failed = client({ Status: { State: 'error', Message: 'systemctl did not answer' } });
  assert.equal(Lib.ServiceSectionMessage('error', Failed).Body, 'systemctl did not answer');
  const Silent = client({ Status: { State: 'unsupported', Message: null } });
  assert.ok(Lib.ServiceSectionMessage('unsupported', Silent).Body);
});

test('the list is asked for only where there can be one', () => {
  for (const State of ['ok', 'error', 'offline', 'waiting'])
    assert.ok(Lib.HasServiceList(client(), State), State);
  for (const State of ['outdated', 'unsupported']) {
    assert.equal(Lib.HasServiceList(client(), State), false, State);
  }
  assert.equal(Lib.HasServiceList(client({}, { ServiceStatus: null }), 'offline'), false);
});

// --- Administrator rights --------------------------------------------------------

test('the administrator card says how many and what to do about it', () => {
  const Card = (Administrator, NeedsAdministratorCount = 3, Monitored = []) =>
    Lib.ServiceAdministratorNotice(
      client({ Administrator, NeedsAdministratorCount, Monitored }),
      'ok'
    );
  const Missing = Card('not-installed');
  assert.equal(Missing.Title, 'Some services need the administrator helper');
  assert.match(Missing.Body, /^3 services on this machine can't be read without administrator/);
  assert.match(Missing.Body, /Install Administrator Helper from the ShowTrak Client tray menu/);
  assert.equal(Missing.Warning, null);
  assert.match(Card('not-installed', 1).Body, /^1 service on this machine/);
  assert.match(Card('start-failed').Title, /isn't starting/);
  assert.match(Card('unsupported').Title, /can't be read/);
});

test('there is no administrator card when nothing is hidden, or nothing is live', () => {
  for (const Access of ['not-needed', 'used']) {
    const Client = client({ Administrator: Access, NeedsAdministratorCount: 2 });
    assert.equal(Lib.ServiceAdministratorNotice(Client, 'ok'), null);
  }
  assert.equal(
    Lib.ServiceAdministratorNotice(client({ Administrator: 'not-installed' }), 'ok'),
    null
  );
  const Offline = client({ Administrator: 'not-installed', NeedsAdministratorCount: 2 });
  assert.equal(Lib.ServiceAdministratorNotice(Offline, 'offline'), null);
});

test('a monitored service that cannot be read is called out, on the card and on its own', () => {
  const Hidden = { NeedsAdministrator: true, State: 'unknown', Startup: null };
  const Warning = (...Monitored) =>
    Lib.ServiceAdministratorNotice(
      client({ Administrator: 'not-installed', NeedsAdministratorCount: 5, Monitored }),
      'ok'
    ).Warning;
  assert.equal(Warning(monitored('Lamp', Hidden)), "Lamp is monitored, but isn't being watched.");
  assert.equal(
    Warning(monitored('A', Hidden), monitored('B', Hidden)),
    "2 monitored services aren't being watched."
  );
  // Its state could be read: it is being watched.
  assert.equal(Warning(monitored('Lamp', { NeedsAdministrator: true })), null);

  assert.match(Lib.ServiceAdministratorNote(monitored('Lamp', Hidden)), /isn't being watched/);
  assert.doesNotMatch(Lib.ServiceAdministratorNote(service('Lamp', Hidden)), /watched/);
  assert.ok(Lib.ServiceAdministratorNote(service('Lamp', { NeedsAdministrator: true })));
  assert.equal(Lib.ServiceAdministratorNote(service('Lamp')), null);
});

// --- Cards -----------------------------------------------------------------------

test('a card says what the service is doing, how it starts and what the system calls it', () => {
  assert.equal(Lib.ServiceTitle(spooler()), 'Print Spooler');
  assert.equal(Lib.ServiceSummary(spooler()), 'Running · Automatic · Spooler');
  // No name but its own, or one that differs in capitals only: not said twice.
  assert.equal(Lib.ServiceSummary(service('cron.service')), 'Running · Automatic');
  assert.equal(
    Lib.ServiceSummary(service('spooler', { DisplayName: 'Spooler' })),
    'Running · Automatic'
  );
  assert.equal(
    Lib.ServiceSummary(service('agent', { Scope: 'user', State: 'stopped', Startup: null })),
    'Stopped · User service'
  );
  assert.equal(
    Lib.ServiceSummary(spooler({ State: 'failed', ExitCode: 1067, Startup: 'delayed' })),
    'Failed (exit code 1067) · Automatic (delayed) · Spooler'
  );
  assert.equal(
    Lib.ServiceSummary(spooler({ State: 'failed', ExitCode: -11 })),
    'Failed (signal 11) · Automatic · Spooler'
  );
  assert.equal(
    Lib.ServiceSummary(spooler({ Missing: true, State: 'unknown' })),
    'Not installed · Spooler'
  );
});

test('the toggle tells healthy, failing, gone and unread apart', () => {
  const Badge = (Overrides) => {
    const { State, Label } = Lib.ServiceBadge(monitored('Spooler', Overrides));
    return [State, Label];
  };
  assert.equal(Lib.ServiceBadge(service('Spooler')).Label, 'Monitor');
  assert.deepEqual(Badge({}), ['healthy', 'Monitored']);
  assert.deepEqual(Badge({ State: 'stopped', Issues: ['Spooler is stopped'] }), ['issue', 'Alarm']);
  assert.deepEqual(Badge({ Missing: true, State: 'unknown', Issues: ['gone'] }), [
    'missing',
    'Missing',
  ]);
  assert.deepEqual(Badge({ State: 'unknown' }), ['unread', 'Monitored']);
  // It should not be running, and it is not even there.
  assert.deepEqual(Badge({ Missing: true, State: 'unknown', Expected: 'stopped' }), [
    'healthy',
    'Monitored',
  ]);
});

test('a monitored service has one condition, and an unmonitored one none', () => {
  assert.deepEqual(Lib.ServiceConditionRows(service('Spooler')), []);
  const [Row] = Lib.ServiceConditionRows(
    monitored('wuauserv', { Expected: 'stopped', Issues: ['It is running'] })
  );
  assert.deepEqual([Row.Label, Row.Value, Row.Failing], ['Should be', 'stopped', 'It is running']);
  assert.equal(
    Lib.ServiceConditionRows(monitored('x', { Expected: undefined }))[0].Value,
    'running'
  );
});

test('a history row follows the verdict, and judges nothing it cannot see', () => {
  const Live = (Overrides, Online = true) => {
    const { State, Label } = Lib.ServiceTimelineLiveState(monitored('x', Overrides), Online);
    return [State, Label];
  };
  assert.deepEqual(Live({}), ['ONLINE', 'Running']);
  assert.deepEqual(Live({ State: 'stopped', Issues: ['x'] }), ['OFFLINE', 'Stopped']);
  assert.deepEqual(Live({ Expected: 'stopped', Issues: ['x'] }), ['DEGRADED', 'Should be stopped']);
  assert.deepEqual(Live({ Missing: true, Issues: ['x'] }), ['OFFLINE', 'Not installed']);
  assert.deepEqual(Live({ Missing: true, Expected: 'stopped' }), ['ONLINE', 'Not installed']);
  assert.deepEqual(Live({ State: 'unknown' }), ['IDLE', 'Not Reported']);
  assert.deepEqual(Live({ State: 'unknown', NeedsAdministrator: true }), ['IDLE', "Can't Be Read"]);
  assert.deepEqual(Live({ State: 'stopped', Issues: ['x'] }, false), ['IDLE', 'Idle']);
});

test('what is monitored shows before the client has reported since the server started', () => {
  const Entry = { Key: 'system:spooler', Name: 'Spooler', Scope: 'system', DisplayName: null };
  const Client = client({}, { ServiceStatus: null, Online: false });
  Client.CriticalServices = [{ ...Entry, Timestamp: 1, Expected: 'stopped' }];
  const [Service] = Lib.MonitoredServicesOf(Client);
  assert.equal(Service.Expected, 'stopped');
  assert.equal(Lib.ServiceSummary(Service), 'State unknown');
  assert.equal(Lib.ServiceBadge(Service).State, 'unread');
  assert.deepEqual(Lib.MonitoredServicesOf({}), []);
  assert.deepEqual(Lib.MonitoredServicesOf({ ...client(), CriticalServices: [Entry] }), []);
});

// --- The rest of the list ----------------------------------------------------------

const LIST = [
  spooler(),
  service('com.apple.cfprefsd', { BuiltIn: true }),
  service('com.qlab.helper'),
];
const names = (Result) => Result.Shown.map((Service) => Service.Name);
const others = (Search = '', ShowBuiltIn = false, Monitored = [], List = LIST) =>
  Lib.OtherServices(List, Monitored, { Search, ShowBuiltIn });

test('the search looks at both names; built-in services need the switch', () => {
  assert.deepEqual(names(others()), ['Spooler', 'com.qlab.helper']);
  assert.equal(others().HasBuiltIn, true);
  assert.deepEqual(names(others('', true)), ['Spooler', 'com.apple.cfprefsd', 'com.qlab.helper']);
  assert.deepEqual(names(others(' PRINT ')), ['Spooler']);
  assert.deepEqual(names(others('spooler')), ['Spooler']);
  assert.deepEqual(names(others('cfprefsd')), []);
  assert.match(others('cfprefsd').Empty.Body, /1 built-in service matches.*Switch on/);
  assert.deepEqual(names(others('cfprefsd', true)), ['com.apple.cfprefsd']);
  assert.equal(others('', false, [], [spooler()]).HasBuiltIn, false);
});

test('what is monitored is listed above and not again', () => {
  const Monitored = [monitored('Spooler', { DisplayName: 'Print Spooler' })];
  const Rest = others('', false, Monitored);
  assert.deepEqual(names(Rest), ['com.qlab.helper']);
  assert.equal(Rest.Total, 2);
  assert.match(others('print', false, Monitored).Empty.Body, /listed above/);
  assert.equal(others('nothing', false, Monitored).Empty.Body, 'No service matches.');
});

test('one that just stopped being monitored is drawn as such, and a missing one is gone', () => {
  const Rest = others(
    '',
    false,
    [],
    [
      monitored('Spooler', { Issues: ['Spooler is stopped'] }),
      monitored('Gone', { Missing: true, Issues: ['Gone is no longer installed'] }),
    ]
  );
  assert.deepEqual(names(Rest), ['Spooler']);
  assert.equal(Rest.Shown[0].IsCritical, false);
  assert.deepEqual(Rest.Shown[0].Issues, []);
});

test('an empty list says so, unless there are monitored ones to look at', () => {
  assert.equal(others('', false, [], []).Empty.Title, 'No Services');
  assert.equal(others('', false, [monitored('x')], []).Empty, null);
  const BuiltInOnly = others('', false, [], [LIST[1]]);
  assert.equal(BuiltInOnly.Empty.Title, 'Only Built-In Services');
});

test('services are listed by the name on their card, numbers counted', () => {
  const Sorted = Lib.SortServices([service('svc10'), service('svc9'), spooler(), service('Alarm')]);
  assert.deepEqual(
    Sorted.map((Service) => Service.Name),
    ['Alarm', 'Spooler', 'svc9', 'svc10']
  );
});

// --- Asking for the list -------------------------------------------------------------

const settle = () => new Promise((Resolve) => setImmediate(Resolve));

function loader() {
  const Asked = [];
  const State = { Changed: 0, Errors: 0, Asked };
  State.Loader = Lib.CreateServiceListLoader({
    Fetch: (UUID) =>
      new Promise((Answer, Fail) => Asked.push({ UUID, Answer, Fail: () => Fail(new Error('x')) })),
    Changed: () => (State.Changed += 1),
    Failed: () => (State.Errors += 1),
  });
  return State;
}

test('the list is asked for once per revision, and never twice at a time', async () => {
  const { Loader, Asked } = loader();
  Loader.Want('c1', 1);
  Loader.Want('c1', 1);
  Loader.Want('c1', 2);
  Loader.Want('c1', 3);
  assert.equal(Asked.length, 1);
  assert.equal(Loader.List(), null);
  Asked[0].Answer([service('a')]);
  await settle();
  // It changed twice while the first answer was under way: asked once more.
  assert.equal(Asked.length, 2);
  assert.equal(Loader.List().length, 1, 'the first answer is shown meanwhile');
  Asked[1].Answer([service('a'), service('b')]);
  await settle();
  Loader.Want('c1', 3);
  assert.equal(Asked.length, 2);
  assert.equal(Loader.List().length, 2);
  // Back to the tab: asked again, with the old list still there.
  Loader.Stale();
  Loader.Want('c1', 3);
  assert.equal(Asked.length, 3);
  assert.equal(Loader.List().length, 2);
});

test('an answer for a client no longer shown is dropped', async () => {
  const State = loader();
  const { Loader, Asked } = State;
  Loader.Want('c1', 1);
  Loader.Want('c2', 1);
  Asked[0].Answer([service('of-c1')]);
  await settle();
  assert.equal(Loader.List(), null);
  assert.equal(State.Changed, 0);
  assert.equal(Asked[1].UUID, 'c2');
  Loader.Reset();
  Asked[1].Answer([service('of-c2')]);
  await settle();
  assert.equal(Loader.List(), null, 'closed meanwhile');
  assert.equal(Asked.length, 2);
});

test('a failed request is made again at the next redraw, not at once', async () => {
  const State = loader();
  const { Loader, Asked } = State;
  Loader.Want('c1', 1);
  Asked[0].Fail();
  await settle();
  assert.deepEqual([Asked.length, State.Errors, Loader.Failed()], [1, 1, true]);
  Loader.Want('c1', 1);
  Asked[1].Answer(null);
  await settle();
  assert.equal(Loader.Failed(), false);
  assert.deepEqual(Loader.List(), [], 'a server with nothing to list');
});

// --- Redrawing -------------------------------------------------------------------------

const { installMiniDom } = require('../test-support/renderer-mini-dom');
const { SyncKeyedCards, ForgetKeyedCard } = require('../dist-test/UI/js/app/lib/keyed-cards.js');

const card = (Key, Text = Key) => ({
  Key,
  Html: `<div data-key="${Key}"><button data-control="monitor">${Text}</button></div>`,
});
const shown = (Host) => Host.children.map((El) => El.textContent).join(' ');

test('a redraw replaces the card that changed and keeps the others', () => {
  const { Host } = installMiniDom('LIST');
  SyncKeyedCards(Host, [card('a'), card('b'), card('c')]);
  const [A, B, C] = Host.children;
  SyncKeyedCards(Host, [card('a'), card('b', 'changed'), card('c')]);
  assert.equal(shown(Host), 'a changed c');
  assert.equal(Host.children[0], A);
  assert.notEqual(Host.children[1], B);
  assert.equal(Host.children[2], C);
});

test('cards come, go and change places', () => {
  const { Host } = installMiniDom('LIST');
  SyncKeyedCards(Host, [card('b'), card('c'), card('d')]);
  const [, C] = Host.children;
  SyncKeyedCards(Host, [card('a'), card('c'), card('b', 'B'), card('e')]);
  assert.equal(shown(Host), 'a c B e');
  assert.equal(Host.children[1], C);
  SyncKeyedCards(Host, []);
  assert.equal(Host.children.length, 0);
});

test('a redrawn card gives the focus back to the control that had it', () => {
  const Page = installMiniDom('LIST');
  SyncKeyedCards(Page.Host, [card('a'), card('b')]);
  Page.focus(Page.Host.children[1].querySelector('button'));
  SyncKeyedCards(Page.Host, [card('a', 'A'), card('b', 'B')]);
  assert.equal(document.activeElement.textContent, 'B');
});

test('a card changed by hand can be drawn again from the same markup', () => {
  const { Host } = installMiniDom('LIST');
  SyncKeyedCards(Host, [card('a')]);
  const [Before] = Host.children;
  SyncKeyedCards(Host, [card('a')]);
  assert.equal(Host.children[0], Before);
  ForgetKeyedCard(Host, 'a');
  SyncKeyedCards(Host, [card('a')]);
  assert.notEqual(Host.children[0], Before);
});

// --- Markup ----------------------------------------------------------------------------

const Section = require('../dist-test/UI/js/app/client-info-services.js');

test('a card carries the classes the Show mode lock and the styles go by', () => {
  const Html = Section.ServiceCardHtml(monitored('Spooler', { Expected: 'stopped' }));
  assert.match(Html, /<button type="button" class="SHOWTRAK_TOGGLE_CRITICAL_USB /);
  assert.match(Html, /<table class="SHOWTRAK_AUDIO_CONDITIONS SHOWTRAK_SERVICE_CONDITIONS"/);
  assert.match(Html, /<option value="stopped" selected>Stopped<\/option>/);
  assert.doesNotMatch(Html, /type="checkbox"/);
  assert.doesNotMatch(Section.ServiceCardHtml(service('Spooler')), /<table|<select/);
});

test('names from the machine are escaped, and nothing an operator reads has an em dash', () => {
  const Hostile = '<img src=x onerror="1">';
  const Html = Section.ServiceCardHtml(
    monitored(Hostile, { DisplayName: Hostile, Issues: [Hostile] })
  );
  assert.doesNotMatch(Html, /<img/);
  const Texts = ['outdated', 'waiting', 'offline', 'unsupported', 'error']
    .map((State) => Section.ServiceNoticesHtml(client({ Status: { State: 'ok' } }), State))
    .concat(
      ['not-installed', 'start-failed', 'unsupported'].map((Administrator) =>
        Section.ServiceNoticesHtml(client({ Administrator, NeedsAdministratorCount: 2 }), 'ok')
      )
    );
  assert.equal(Texts.join('').includes('\u2014'), false);
  assert.equal(Section.ServiceNoticesHtml(client(), 'ok'), '');
});
