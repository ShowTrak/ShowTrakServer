const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/UI/js/app/lib/help-links.ts: which page of the user guide each
// window's help button opens. That the pages and headings exist is checked in
// the ShowTrakPortal repo, which has them (tests/docsAppLinks.test.js).
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const {
  CLIENT_INFO_HELP_PAGES,
  ClientInfoHelpPage,
  HELP_PAGES,
  HelpUrl,
  SETTINGS_HELP_PAGES,
  SettingsHelpPage,
} = require('../dist-test/UI/js/app/lib/help-links.js');
const { AvailableClientInfoTabs } = require('../dist-test/UI/js/app/lib/client-info-tabs.js');
const { Groups } = require('../dist/Modules/SettingsManager/DefaultSettings.js');

const KINDS = Object.keys(CLIENT_INFO_HELP_PAGES);

test('a help page is an article of the guide, or a heading in one', () => {
  assert.equal(HelpUrl(HELP_PAGES.Guide), 'https://showtrak.co.uk/docs/server');
  assert.equal(
    HelpUrl(HELP_PAGES.GroupManager),
    'https://showtrak.co.uk/docs/modules#the-group-manager'
  );
  const Pages = [
    ...Object.values(HELP_PAGES),
    ...Object.values(SETTINGS_HELP_PAGES),
    ...KINDS.flatMap((Kind) =>
      AvailableClientInfoTabs(Kind).map((Tab) => ClientInfoHelpPage(Kind, Tab))
    ),
  ];
  for (const Page of Pages) assert.match(Page, /^[a-z-]+(#[a-z0-9-]+)?$/);
});

test('every Preferences tab has its own section', () => {
  const Tabs = Groups.filter((Group) => !Group.Parent).map((Group) => Group.Name);
  assert.ok(Tabs.length > 5);
  // The two that settings-remote.ts adds.
  Tabs.push('__REMOTE_ACCESS__', '__PAIRED_DEVICES__');
  assert.deepEqual(Object.keys(SETTINGS_HELP_PAGES).sort(), [...Tabs].sort());
  assert.equal(SettingsHelpPage('Web UI'), 'settings#web-ui');
});

test('Preferences with no tab, or one added later, opens the top of its article', () => {
  assert.equal(SettingsHelpPage(null), 'settings');
  assert.equal(SettingsHelpPage('Something New'), 'settings');
});

test('the info window opens the section for its kind and tab', () => {
  assert.equal(ClientInfoHelpPage('client', 'status'), 'clients#the-info-window');
  assert.equal(ClientInfoHelpPage('client', 'terminal'), 'live-terminal');
  assert.equal(ClientInfoHelpPage('client', 'remote-desktop'), 'remote-desktop');
  assert.equal(ClientInfoHelpPage('client', 'usb'), 'clients#the-info-window');
  assert.equal(ClientInfoHelpPage('target', 'checks'), 'clients#check-settings');
  assert.equal(ClientInfoHelpPage('freekiosk', 'battery'), 'clients#adding-a-freekiosk-terminal');
  for (const Kind of KINDS) assert.equal(ClientInfoHelpPage(Kind, 'logs'), HELP_PAGES.AuditLog);
});

test('the tabs given a section are ones their kind has', () => {
  for (const Kind of KINDS) {
    const Available = AvailableClientInfoTabs(Kind);
    for (const Tab of Object.keys(CLIENT_INFO_HELP_PAGES[Kind].Tabs)) {
      assert.ok(Available.includes(Tab), `${Kind} has no ${Tab} tab`);
    }
  }
});
