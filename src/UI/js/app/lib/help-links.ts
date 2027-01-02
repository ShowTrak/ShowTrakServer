// Where each help button goes: a page of the user guide at showtrak.co.uk/docs,
// and the heading on it that covers the window the button is in.
//
// The pages are written for the stable release, in the ShowTrakPortal repo
// (public/docs). A copy of the app keeps its links for as long as it is
// installed, so a heading named here has to keep its address: the Portal's
// tests/docsAppLinks.test.js lists them and fails when one goes. Add a new link
// there too.
//
// Pickers, questions and windows the guide has nothing on (About, Keyboard
// Shortcuts) have no help button.
import type { ClientInfoKind, ClientInfoTabKey } from './client-info-tabs';

const GUIDE_URL = 'https://showtrak.co.uk/docs';

/** The address of a page of the user guide (`article` or `article#heading`). */
export function HelpUrl(Page: string): string {
  return `${GUIDE_URL}/${Page}`;
}

export const HELP_PAGES = {
  Guide: 'server',
  GettingStarted: 'overview',
  AlertRules: 'alerts#managing-rules',
  AlertRuleEditor: 'alerts#creating-an-alert-rule',
  AlertActionEditor: 'alerts#alert-actions',
  AudioAssets: 'alerts#custom-audio-files',
  AuditLog: 'storage#the-audit-log',
  CheckEditor: 'clients#check-settings',
  DummyClient: 'clients#adding-a-dummy-client',
  FogTask: 'settings#fog-project',
  FreeKioskTerminal: 'clients#adding-a-freekiosk-terminal',
  GroupCreation: 'modules#creating-a-group',
  GroupEditor: 'modules#editing-a-group',
  GroupManager: 'modules#the-group-manager',
  IdentityExport: 'server-identity#export-the-identity',
  IdentityImport: 'server-identity#on-the-new-computer',
  MonitorEditor: 'clients#adding-a-monitor',
  NetworkDiscovery: 'discovery',
  OscDebugTerminal: 'osc#oscapi-debug-terminal',
  OscReference: 'osc',
  ReplaceClient: 'clients#replacing-a-computer',
  ScriptEditor: 'scripts#the-script-editor',
  ScriptManager: 'scripts#the-script-manager',
  ScriptTemplates: 'scripts#create-a-script-from-a-template',
  ServerUpdate: 'updates#updating-showtrak-server',
  TagEditor: 'modules#creating-a-tag',
  TagManager: 'modules#tags',
  UnassignedClients: 'clients#unassigned-clients',
  UpdateManager: 'updates#opening-the-update-manager',
  VariableEditor: 'scripts#create-a-variable',
  VariableManager: 'scripts#variables',
} as const;

// The Preferences tabs, by their key on the rail (a settings group's Name, or a
// section ./settings-remote adds).
export const SETTINGS_HELP_PAGES: Readonly<Record<string, string>> = {
  Machine: 'settings#machine-settings',
  Layout: 'settings#layout',
  Features: 'settings#features',
  // An article of its own.
  'Remote Desktop': 'remote-desktop',
  Network: 'settings#network',
  Monitoring: 'settings#monitoring',
  'SDK / Integration API': 'settings#sdk--integration-api',
  Alerts: 'settings#alerts',
  'Web UI': 'settings#web-ui',
  'ShowTrak Remote': 'settings#showtrak-remote',
  'FOG Project': 'settings#fog-project',
  FreeKiosk: 'settings#freekiosk',
  __REMOTE_ACCESS__: 'settings#remote-access',
  __PAIRED_DEVICES__: 'settings#paired-devices',
};

/** The page for the Preferences tab that is open. */
export function SettingsHelpPage(Tab: string | null): string {
  return SETTINGS_HELP_PAGES[Tab ?? ''] ?? 'settings';
}

// Where the info window's tabs are covered: the kind's own section, and the
// tabs with a section to themselves.
export const CLIENT_INFO_HELP_PAGES: Readonly<
  Record<ClientInfoKind, { Kind: string; Tabs: Partial<Record<ClientInfoTabKey, string>> }>
> = {
  client: {
    Kind: 'clients#the-info-window',
    Tabs: {
      info: 'clients#editing-a-showtrak-client',
      terminal: 'live-terminal',
      'remote-desktop': 'remote-desktop',
      variables: 'scripts#give-one-client-its-own-value',
      wol: 'clients#editing-a-showtrak-client',
      actions: 'clients#the-actions-tab',
    },
  },
  integrated: { Kind: 'clients#sdk-clients', Tabs: { actions: 'clients#the-actions-tab' } },
  target: {
    Kind: 'clients#how-a-monitors-status-is-worked-out',
    Tabs: {
      actions: 'clients#monitor-actions',
      checks: 'clients#check-settings',
      settings: 'clients#editing-a-monitor',
    },
  },
  dummy: { Kind: 'clients#adding-a-dummy-client', Tabs: {} },
  freekiosk: { Kind: 'clients#adding-a-freekiosk-terminal', Tabs: {} },
};

/** The page for the info window, by what it is showing and the tab that is open. */
export function ClientInfoHelpPage(Kind: ClientInfoKind, Tab: ClientInfoTabKey): string {
  if (Tab === 'logs') return HELP_PAGES.AuditLog;
  const Pages = CLIENT_INFO_HELP_PAGES[Kind];
  return Pages.Tabs[Tab] ?? Pages.Kind;
}
