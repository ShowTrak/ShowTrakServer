const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');

// What the window shows for a client older than this server supports: the word
// on its tile, its window with only the ways to update it, and its menu.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');
const Lib = require('../dist-test/UI/js/app/lib/outdated-client.js');
const Layout = require('../dist-test/UI/js/app/lib/client-list-layout.js');
const Targeting = require('../dist-test/UI/js/app/lib/script-targeting.js');

const client = (More = {}) => ({
  UUID: 'c1',
  Nickname: 'FOH',
  Hostname: 'FOH-PC',
  Online: true,
  Outdated: true,
  Degraded: true,
  DegradedWarnings: ['Outdated Client'],
  OperatingSystem: 'Windows',
  Version: '3.28.2',
  GroupID: null,
  ...More,
});
const describe = (More, Options = {}) =>
  Lib.DescribeOutdatedClient(client(More), { AppMode: 'EDIT', CanUpdate: true, ...Options });

test('its tile is amber and says Outdated; offline it is an offline client', () => {
  assert.equal(Layout.GetClientTileStateClass(client()), 'DEGRADED');
  assert.equal(Layout.GetClientCompactStatusLabel(client()), 'Outdated');
  assert.equal(Layout.GetClientStatusDisplayText(client()), 'Outdated');
  assert.equal(Layout.GetTileWarningText(client()), 'Outdated Client');
  const Away = client({ Online: false, Degraded: false, DegradedWarnings: [] });
  assert.equal(Layout.GetClientCompactStatusLabel(Away), 'Offline');
  assert.equal(Layout.GetClientStatusDisplayText(Away), 'Offline');
});

test('in Edit mode it can be updated both ways', () => {
  const Panel = describe();
  assert.deepEqual([Panel.Name, Panel.Version, Panel.Needs], ['FOH', '3.28.2', '3.30']);
  assert.deepEqual([Panel.CheckBlock, Panel.SendBlock, Panel.Hint], [null, null, null]);
});

test('otherwise it says the one thing in the way', () => {
  assert.match(describe({}, { AppMode: 'SHOW' }).Hint, /Switch to Edit mode/);
  assert.match(describe({ Online: false }).Hint, /offline/);
  assert.match(describe({}, { CanUpdate: false }).Hint, /from ShowTrak Server/);
  // A Linux package cannot replace itself, and the very first clients could not
  // be asked to: no other obstacle is worth mentioning then.
  for (const ByHand of [{ OperatingSystem: 'Linux', Online: false }, { Version: '3.1.0' }]) {
    const Panel = describe(ByHand, { AppMode: 'SHOW' });
    assert.match(Panel.Hint, /on its own machine/);
    assert.ok(Panel.SendBlock);
  }
  // One that can check for updates itself but cannot be sent one.
  const Early = describe({ Version: '3.3.0' });
  assert.equal(Early.CheckBlock, null);
  assert.match(Early.SendBlock, /on its own machine/);
});

test('no script is offered for it, and one that others can run says it is left out', () => {
  const Script = { isEnabled: true, CompatiblePlatforms: ['Windows'], Whitelist: null };
  const Current = client({ UUID: 'c2', Outdated: false });
  assert.deepEqual(Targeting.ResolveScriptTargets(Script, [client()]), []);
  assert.deepEqual(Targeting.ResolveScriptTargets(Script, [client(), Current]), ['c2']);
  assert.equal(Targeting.GetScriptSkipReason(Script, client()), 'Outdated');
  assert.equal(Targeting.GetScriptSkipReason(Script, Current), null);
});

/** Just enough of jQuery for the panel: what was written, the classes, the clicks. */
function fakeJQuery() {
  const Nodes = new Map();
  const node = (Selector) => {
    if (typeof Selector !== 'string') return Selector;
    if (!Nodes.has(Selector)) {
      const Self = {
        Html: '',
        Writes: 0,
        Classes: new Set(),
        Click: null,
        html(Value) {
          Self.Html = Value;
          Self.Writes += 1;
          return Self;
        },
        empty: () => ((Self.Html = ''), Self),
        addClass: (Name) => (Self.Classes.add(Name), Self),
        removeClass: (Name) => (Self.Classes.delete(Name), Self),
        prop: () => Self,
        on: (_Event, Run) => ((Self.Click = Run), Self),
      };
      Nodes.set(Selector, Self);
    }
    return Nodes.get(Selector);
  };
  return node;
}

function loadPanel(State) {
  const Calls = [];
  global.$ = fakeJQuery();
  global.window = {
    API: {
      CheckForUpdatesOnClient: async (UUID) => void Calls.push(['check', UUID]),
      UnadoptClient: async (UUID) => [Calls.push(['delete', UUID]) && null, true],
    },
  };
  const Panel = loadWithMocks(path.join(APP, 'client-info-outdated.js'), {
    './state': State,
    './modals': { CloseAllModals: async () => {} },
    './lib/toasts': {
      ConfirmationDialog: async () => true,
      Notify: async () => {},
      ShowExecutionToastIfActive: () => Calls.push(['toast']),
    },
  });
  return { Panel, Calls };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
test.afterEach(() => {
  delete global.$;
  delete global.window;
});

test('its window is the panel alone, and the ordinary one once it is updated', async () => {
  const State = {
    AppMode: 'EDIT',
    Capabilities: { isWeb: false, canManageClients: true },
  };
  const { Panel, Calls } = loadPanel(State);
  const $ = global.$;
  const Body = $('#SHOWTRAK_CLIENT_INFO .modal-body');
  const Slot = $('#CLIENT_INFO_OUTDATED');

  assert.equal(Panel.RenderClientInfoOutdated(client({ Nickname: '<b>FOH</b>' })), true);
  assert.ok(Body.Classes.has('is-outdated'));
  assert.match(Slot.Html, /&lt;b&gt;FOH/);
  assert.match(Slot.Html, /runs ShowTrak Client 3\.28\.2\. This server needs 3\.30 or newer/);
  assert.doesNotMatch(Slot.Html, /<button[^>]* disabled/);

  // Drawn once: a push every second must not replace the button being pressed.
  Panel.RenderClientInfoOutdated(client({ Nickname: '<b>FOH</b>', LastSeen: 5 }));
  assert.equal(Slot.Writes, 1);

  $('#CLIENT_INFO_OUTDATED_CHECK').Click.call($('#CLIENT_INFO_OUTDATED_CHECK'));
  await tick();
  assert.deepEqual(Calls, [['check', 'c1'], ['toast']]);
  $('#CLIENT_INFO_OUTDATED_DELETE').Click.call($('#CLIENT_INFO_OUTDATED_DELETE'));
  await tick();
  assert.deepEqual(Calls.at(-1), ['delete', 'c1']);

  // Show mode: greyed out, and it cannot be deleted.
  State.AppMode = 'SHOW';
  Panel.RefreshClientInfoOutdated();
  assert.equal((Slot.Html.match(/<button[^>]* disabled/g) || []).length, 2);
  assert.doesNotMatch(Slot.Html, /Delete Client/);

  assert.equal(Panel.RenderClientInfoOutdated(client({ Outdated: false })), false);
  assert.ok(!Body.Classes.has('is-outdated'));
  assert.equal(Slot.Html, '');
});

async function menuFor(Selected, { isWeb = false, AppMode = 'EDIT' } = {}) {
  const Checked = [];
  global.window = { API: { CheckForUpdatesOnClient: async (UUID) => void Checked.push(UUID) } };
  const Menu = loadWithMocks(path.join(APP, 'context-menu-options.js'), {
    './state': {
      AllClients: Selected,
      AppMode,
      MonitoringTargets: [],
      ScriptList: [
        { ID: 's', Name: 'Reboot', isEnabled: true, CompatiblePlatforms: ['Windows'], Weight: 0 },
      ],
      Selected: [],
      Tags: [],
      setScriptList: () => {},
    },
    './settings': { GetSettingValue: async () => true },
    './state/capabilities': { Capabilities: { isWeb, wolEnabled: true } },
    './modals': {},
    './selection-init': {
      GetIdentifyTargetByUUID: (UUID) => ({
        UUID,
        Eligible: !Selected.find((C) => C.UUID === UUID).Outdated,
        IsIdentifying: false,
      }),
      ShowExecutionToastIfActive: () => {},
    },
    './selection': {},
    './bulk-edit': {},
    './context-menu-target-options': {},
  });
  const Rows = await Menu.BuildContextMenuOptions(
    Selected.map((C) => C.UUID),
    { IncludeSelectionRows: false }
  );
  return { Rows: Rows.filter((Row) => Row.Type === 'Action'), Checked };
}
const titles = (Rows) => Rows.map((Row) => Row.Title);

test('its menu has the two ways to update it and Wake on LAN', async () => {
  const { Rows, Checked } = await menuFor([client()]);
  assert.deepEqual(titles(Rows), ['Check for Updates', 'Update Manager', 'Wake on LAN']);
  assert.equal(Rows[0].Disabled, undefined);
  await Rows[0].Action();
  assert.deepEqual(Checked, ['c1']);

  const Show = await menuFor([client()], { AppMode: 'SHOW' });
  assert.match(Show.Rows[0].Disabled, /Switch to Edit mode/);
  await Show.Rows[0].Action();
  assert.deepEqual(Show.Checked, []);

  // A browser may not update clients.
  assert.deepEqual(titles((await menuFor([client()], { isWeb: true })).Rows), ['Wake on LAN']);
});

test('with others selected, each action goes to the clients it is for', async () => {
  const { Rows, Checked } = await menuFor([
    client(),
    client({ UUID: 'c3', Online: false }),
    client({ UUID: 'c2', Nickname: 'LX', Outdated: false, Version: '3.32.0' }),
  ]);
  const Script = Rows.find((Row) => Row.Title === 'Reboot');
  assert.deepEqual(Script.SkippedOn, [
    { Name: 'FOH', Reason: 'Outdated' },
    { Name: 'FOH', Reason: 'Outdated' },
  ]);
  assert.ok(titles(Rows).includes('Identify Client'));
  await Rows.find((Row) => Row.Title === 'Check for Updates').Action();
  assert.deepEqual(Checked, ['c1'], 'not the offline one');
});
