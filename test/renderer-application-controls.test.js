// The Start, Restart, Stop and Force Stop buttons on an application's card: which
// are there and what they say (lib/applications.ts), and pressing one
// (client-info-applications.ts).
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const test = require('node:test');
const assert = require('node:assert/strict');
const { installMiniDom } = require('../test-support/renderer-mini-dom');

const HOST = 'SHOWTRAK_CLIENT_INFO_RUNNING_APPLICATIONS';
const Page = installMiniDom(HOST);
const Lib = require('../dist-test/UI/js/app/lib/applications.js');
const Toasts = require('../dist-test/UI/js/app/lib/toasts.js');
const Lock = require('../dist-test/UI/js/app/monitoring-lock.js');
const { Capabilities } = require('../dist-test/UI/js/app/state/capabilities.js');
const Section = require('../dist-test/UI/js/app/client-info-applications.js');

const app = (Overrides = {}) => ({
  Name: 'QLab',
  Key: 'qlab',
  Count: 1,
  IsRunning: true,
  IsCritical: false,
  ...Overrides,
});

function client(Items = [app()], Overrides = {}, Applications = {}) {
  return {
    UUID: 'c1',
    Nickname: 'FOH',
    Online: true,
    Elevation: null,
    RunningApplications: {
      SampledAt: 1,
      Items,
      Status: { State: 'ok', Message: null, Platform: 'win32' },
      Capabilities: { Responding: true, Foreground: true, Control: true },
      ...Applications,
    },
    ...Overrides,
  };
}

const RUNNING = ['restart', 'stop', 'force-stop'];
const offered = (App, ...Rest) =>
  Lib.ApplicationControls(client([App], ...Rest), App).map((Control) => Control.Action);

// --- Which buttons ------------------------------------------------------------------

test('one that runs can be restarted, stopped and force stopped, one that does not started', () => {
  assert.deepEqual(offered(app()), RUNNING);
  assert.deepEqual(offered(app({ IsRunning: false, IsCritical: true, Count: 0 })), ['start']);
});

test('there are none while offline, or for a client that cannot be asked', () => {
  assert.deepEqual(offered(app(), { Online: false }), []);
  assert.deepEqual(offered(app(), {}, { Capabilities: null }), []);
  const Older = { Capabilities: { Responding: true, Foreground: true } };
  assert.deepEqual(offered(app(), {}, Older), []);
  assert.deepEqual(offered(app(), {}, { Status: { State: 'permission_denied' } }), []);
});

test('one that takes administrator rights says so when the client has none', () => {
  const App = app({ Administrator: true });
  const Without = client([App], { Elevation: { Available: false, Reason: 'not-installed' } });
  for (const Control of Lib.ApplicationControls(Without, App)) {
    assert.match(Control.Blocked, /administrator helper is not installed/);
  }
  const With = client([App], { Elevation: { Available: true, Reason: null } });
  for (const Control of Lib.ApplicationControls(With, App)) assert.equal(Control.Blocked, null);
});

test('Force Stop waits until Stop has answered', () => {
  const Controls = Lib.ApplicationControls(client(), app(), { Pending: 'stop', Failed: null });
  assert.deepEqual(
    Controls.map((Control) => [Control.Action, Control.Busy, !!Control.Blocked]),
    [
      ['restart', false, true],
      ['stop', true, false],
      ['force-stop', false, true],
    ]
  );
});

test('all but Start ask first, and say what comes of it', () => {
  const Ask = (Action, Overrides) =>
    Lib.ApplicationControlQuestion(client(), app(Overrides), Action);
  assert.equal(Ask('start'), null);
  assert.deepEqual(Ask('stop'), {
    Message: 'Stop "QLab" on "FOH"?',
    ConfirmLabel: 'Stop Application',
  });
  assert.equal(
    Ask('force-stop', { Count: 3, IsCritical: true }).Message,
    'Force Stop all 3 instances of "QLab" on "FOH"? Unsaved work in it is lost. It is monitored, so stopping it raises an alert.'
  );
  assert.match(Ask('restart', { Count: 2 }).Message, /all 2 instances.*Only one is started again/);
  assert.match(Ask('restart', { IsCritical: true }).Message, /restarting it raises an alert/);
  assert.doesNotMatch(Ask('stop').Message, /unsaved/i);
});

// --- Pressing one -------------------------------------------------------------------------

/** The section on the page, with `$` finding only what these handlers use. */
function open(Client = client()) {
  const Handlers = {};
  const Real = global.$;
  const H = { Asked: [], Said: [], Questions: [], Opened: [], InSight: true, Client };
  const Bound = {
    0: Page.Host,
    off: () => Bound,
    on(_Name, Selector, Handler) {
      Handlers[Selector] = Handler;
      return Bound;
    },
  };
  global.$ = (What) =>
    What === `#${HOST}` ? Bound : { attr: (Name) => What.getAttribute(Name) ?? undefined };
  Lock.ShowReason = (Button) => {
    H.Opened.push([Button.getAttribute('data-control'), Button.getAttribute('data-failed-reason')]);
    return H.InSight;
  };
  Toasts.ConfirmationDialog = async (Message) => {
    H.Questions.push(Message);
    return true;
  };
  global.window.API = {
    ControlClientApplication: (...Args) =>
      new Promise((Answer, Fail) => H.Asked.push({ Args, Answer, Fail })),
  };
  H.buttons = (Name = 'QLab') =>
    Page.Host.querySelectorAll('.SHOWTRAK_CARD_CONTROL').filter(
      (El) => El.getAttribute('data-key') === encodeURIComponent(Name)
    );
  H.button = (Action) => H.buttons().find((El) => El.getAttribute('data-control') === Action);
  H.actions = () => H.buttons().map((El) => El.getAttribute('data-control'));
  H.reason = (Action) => H.button(Action)?.getAttribute('data-failed-reason') ?? null;
  H.press = (Action) => Handlers['.SHOWTRAK_CARD_CONTROL'].call(H.button(Action));
  H.render = (Next = H.Client) => Section.RenderClientInfoApplications((H.Client = Next));
  H.close = () => {
    Section.ClearClientInfoApplications();
    // Another client: what failed on this one is let go.
    H.render(client([], { UUID: 'other' }));
    Section.ClearClientInfoApplications();
    Capabilities.allowRemoteScripts = true;
    global.$ = Real;
  };
  Section.BindClientInfoApplicationHandlers(
    () => 'c1',
    async () => H.render(),
    (Message, Type) => H.Said.push([Type, Message])
  );
  H.render();
  return H;
}

const settle = () => new Promise((Resolve) => setImmediate(Resolve));
const ASKS = 'QLab did not stop. It may be asking about unsaved work.';
const STILL = [null, { Success: false, Error: ASKS, StillRunning: true }];

/** Press Stop and have the client answer that it is still open. */
async function failToStop(H, Action = 'stop') {
  const Done = H.press(Action);
  await settle();
  H.Asked[H.Asked.length - 1].Answer(STILL);
  await Done;
}

test('a stop is asked for once, is busy through a redraw, then says it is done', async () => {
  const H = open(client([app({ IsCritical: true })]));
  const Done = H.press('stop');
  await settle();
  assert.deepEqual(H.Asked[0].Args, ['c1', { Name: 'QLab', Action: 'stop' }]);
  assert.equal(H.button('stop').getAttribute('aria-busy'), 'true');
  assert.equal(H.button('force-stop').getAttribute('aria-disabled'), 'true');
  // Another application comes first now, and this one has a second instance.
  H.render(client([app({ Name: 'OBS', Key: 'obs', Count: 4 }), app({ Count: 2 })]));
  assert.equal(H.button('stop').getAttribute('aria-busy'), 'true');
  H.press('stop');
  H.press('force-stop');
  await settle();
  assert.equal(H.Asked.length, 1);
  H.Client = client([app({ IsRunning: false, IsCritical: true, Count: 0 })]);
  H.Asked[0].Answer([null, { Success: true, Error: null }]);
  await Done;
  assert.deepEqual(H.actions(), ['start']);
  assert.deepEqual(H.Said, [['success', 'QLab stopped on FOH.']]);
  H.close();
});

test('one that did not stop says so on its button, without a toast, until it has', async () => {
  const H = open();
  await failToStop(H);
  const Reason =
    'QLab did not stop. It may be asking about unsaved work. Force Stop closes it anyway.';
  assert.deepEqual(H.Opened, [['stop', Reason]]);
  assert.deepEqual(H.Said, []);
  assert.ok(H.button('stop').querySelector('.bi-exclamation-triangle-fill'));
  for (const Action of RUNNING) {
    assert.equal(H.button(Action).getAttribute('aria-disabled'), null, Action);
  }
  // Through a redraw, and closing and opening the window on the same client.
  H.render(client([app({ Count: 2 })]));
  Section.ClearClientInfoApplications();
  H.render();
  assert.equal(H.reason('stop'), Reason);
  assert.equal(H.Opened.length, 1, 'it opens by itself once');
  // Closed after all, and started by somebody.
  H.render(client([]));
  H.render(client());
  assert.equal(H.reason('stop'), null);
  H.close();
});

test('the next action and another client let go of what failed', async () => {
  const H = open();
  await failToStop(H);
  const Done = H.press('force-stop');
  await settle();
  assert.equal(H.reason('stop'), null);
  H.Asked[1].Answer([null, { Success: false, Error: 'Access is denied' }]);
  await Done;
  assert.equal(H.reason('force-stop'), 'Access is denied');
  H.render(client([app()], { UUID: 'c2' }));
  assert.equal(H.reason('force-stop'), null);
  H.render(client());
  assert.equal(H.reason('force-stop'), null);
  H.close();
});

test('a restart that did not close it stays a restart, one that did not start is a start', async () => {
  const H = open(client([app({ IsCritical: true })]));
  await failToStop(H, 'restart');
  assert.match(
    H.reason('restart'),
    /unsaved work\. It was not restarted\. Force Stop closes it anyway\.$/
  );
  // It closes later: nothing about a start has failed.
  const Down = client([app({ IsRunning: false, IsCritical: true, Count: 0 })]);
  H.render(Down);
  assert.equal(H.reason('start'), null);

  H.render(client([app({ IsCritical: true })]));
  const Done = H.press('restart');
  await settle();
  H.Client = Down;
  H.Asked[1].Answer([null, { Success: false, Error: 'The program is gone' }]);
  await Done;
  assert.equal(H.reason('start'), 'The program is gone');
  H.close();
});

test('a failure nobody can see on the button is a toast', async () => {
  const H = open();
  H.InSight = false;
  await failToStop(H);
  assert.match(H.Said[0][1], /^FOH: QLab did not stop\./);
  // Never sent; and one that left the list, so there is no button.
  const Done = H.press('restart');
  await settle();
  H.Client = client([]);
  H.Asked[1].Answer(['That application is not on this client', null]);
  await Done;
  assert.deepEqual(H.Said[1], ['error', 'QLab on FOH: That application is not on this client']);
  assert.equal(H.Opened.length, 1);
  H.close();
});

test('a focused button keeps the focus when its card changes, and when it changes places', () => {
  const Second = app({ Name: 'OBS', Key: 'obs' });
  const H = open(client([app(), Second]));
  H.button('stop').focus();
  H.render(client([app({ Responding: false }), Second]));
  assert.equal(document.activeElement, H.button('stop'));
  H.render(client([{ ...Second, Count: 3 }, app({ Responding: false })]));
  assert.equal(document.activeElement, H.button('stop'));
  H.close();
});

test('a Web UI without the script permission has no buttons', () => {
  Capabilities.allowRemoteScripts = false;
  const H = open();
  assert.deepEqual(H.actions(), []);
  H.close();
});

test('a hostile name stays text', () => {
  const H = open(client([app({ Name: '"><img src=x onerror=1>', Administrator: true })]));
  assert.equal(Page.Host.querySelectorAll('img').length, 0);
  assert.equal(H.buttons('"><img src=x onerror=1>').length, 3);
  H.close();
});
