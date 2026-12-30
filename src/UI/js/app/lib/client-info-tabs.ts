// The view modal's left-hand tabs: which exist for each kind of entity, and
// which one ends up active.
//
// #SHOWTRAK_CLIENT_INFO is shared by every entity, and each kind gets the rail.
// Integrated (SDK) clients report none of the hardware/OS inventories, so they
// get only Status, Info, Wake on LAN and Actions. Monitoring targets get Status,
// Actions (the controls their check types declare, sent to every check of that
// type on the target), Checks (the check list and Add Check) and Settings
// (name, interval and tags). Dummy clients get their status timeline and
// Settings (ID, title, group, interval and tags). FreeKiosk terminals split
// their metric registry across Content, Screen, Battery, Network and Misc, and
// add Settings.
//
// Every entity is edited from this modal too (in Edit mode). A client's Info,
// Variables, Wake on LAN and Actions tabs, a monitor's Checks tab, and every
// other kind's Settings tab, switch between read-only and editable as the mode
// changes (client-info-edit, monitor-info-edit, dummy-info-edit and
// freekiosk-info-edit); on the Web UI too, when its management permissions
// allow. A client's Actions is desktop only: its update and FOG actions are not
// exposed to the Web UI. So is its Terminal (a Live Terminal on the machine,
// see client-info-terminal), which sits directly below Info, and its Remote
// Desktop (the client's screen, see client-info-remote-desktop) and Files (its
// drives and folders, see client-info-files) below that.
//
// Every kind ends with Logs: its slice of the audit log (status changes, edits
// and actions over the past 24 hours).
//
// A tab that stops being available while selected falls back to the first tab
// rather than leaving an empty pane.
export type ClientInfoTabKey =
  | 'status'
  | 'info'
  | 'terminal'
  | 'remote-desktop'
  | 'files'
  | 'variables'
  | 'wol'
  | 'usb'
  | 'storage'
  | 'video'
  | 'audio'
  | 'network'
  | 'apps'
  | 'services'
  | 'usage'
  | 'power'
  | 'actions'
  | 'settings'
  | 'checks'
  | 'controls'
  | 'content'
  | 'screen'
  | 'battery'
  | 'misc'
  | 'logs';

export type ClientInfoKind = 'client' | 'integrated' | 'target' | 'dummy' | 'freekiosk';

export interface ClientInfoTab {
  Key: ClientInfoTabKey;
  Title: string;
  /** Left off the rail in the Web UI. */
  DesktopOnly?: boolean;
}

export type ClientInfoSurface = 'desktop' | 'web';

const STATUS_TAB: ClientInfoTab = { Key: 'status', Title: 'Status' };
const INFO_TAB: ClientInfoTab = { Key: 'info', Title: 'Info' };
// A Live Terminal on the client. Desktop only: it is not offered to the Web UI.
const TERMINAL_TAB: ClientInfoTab = { Key: 'terminal', Title: 'Terminal', DesktopOnly: true };
// The client's screen, live. Desktop only, like the Terminal.
const REMOTE_DESKTOP_TAB: ClientInfoTab = {
  Key: 'remote-desktop',
  Title: 'Remote Desktop',
  DesktopOnly: true,
};
// The client's drives and folders. Desktop only: files come from this machine and go to it.
const FILES_TAB: ClientInfoTab = { Key: 'files', Title: 'Files', DesktopOnly: true };
const WOL_TAB: ClientInfoTab = { Key: 'wol', Title: 'Wake on LAN' };
const LOGS_TAB: ClientInfoTab = { Key: 'logs', Title: 'Logs' };
const SETTINGS_TAB: ClientInfoTab = { Key: 'settings', Title: 'Settings' };
// A client's Actions (updates, FOG, unadopt) are not exposed to the Web UI.
const CLIENT_ACTIONS_TAB: ClientInfoTab = { Key: 'actions', Title: 'Actions', DesktopOnly: true };

const CLIENT_INFO_TABS_BY_KIND: Readonly<Record<ClientInfoKind, readonly ClientInfoTab[]>> = {
  client: [
    STATUS_TAB,
    INFO_TAB,
    TERMINAL_TAB,
    REMOTE_DESKTOP_TAB,
    FILES_TAB,
    { Key: 'variables', Title: 'Variables' },
    WOL_TAB,
    { Key: 'usb', Title: 'USB Devices' },
    { Key: 'storage', Title: 'Storage Devices' },
    { Key: 'video', Title: 'Video' },
    { Key: 'audio', Title: 'Audio' },
    { Key: 'network', Title: 'Network' },
    { Key: 'apps', Title: 'Applications' },
    { Key: 'services', Title: 'Services' },
    { Key: 'usage', Title: 'Usage' },
    { Key: 'power', Title: 'Power & Thermal' },
    CLIENT_ACTIONS_TAB,
    LOGS_TAB,
  ],
  integrated: [STATUS_TAB, INFO_TAB, WOL_TAB, CLIENT_ACTIONS_TAB, LOGS_TAB],
  // Checks and Settings are the monitor's editor as well as its view, like a
  // client's Info.
  target: [
    STATUS_TAB,
    { Key: 'actions', Title: 'Actions' },
    { Key: 'checks', Title: 'Checks' },
    SETTINGS_TAB,
    LOGS_TAB,
  ],
  dummy: [STATUS_TAB, SETTINGS_TAB, LOGS_TAB],
  freekiosk: [
    STATUS_TAB,
    { Key: 'controls', Title: 'Controls' },
    { Key: 'content', Title: 'Content' },
    { Key: 'screen', Title: 'Screen' },
    { Key: 'battery', Title: 'Battery' },
    { Key: 'network', Title: 'Network' },
    { Key: 'misc', Title: 'Misc' },
    SETTINGS_TAB,
    LOGS_TAB,
  ],
};

export const DEFAULT_CLIENT_INFO_TAB: ClientInfoTabKey = 'status';

/**
 * The tabs of a kind on a surface. `Hidden` names tabs that are switched off
 * for now (the Terminal while Live Terminal is off in Settings): they are left
 * out as if the kind did not have them.
 */
export function ClientInfoTabsFor(
  Kind: ClientInfoKind,
  Surface: ClientInfoSurface = 'desktop',
  Hidden: readonly ClientInfoTabKey[] = []
): readonly ClientInfoTab[] {
  const Tabs = CLIENT_INFO_TABS_BY_KIND[Kind] ?? CLIENT_INFO_TABS_BY_KIND.dummy;
  return Tabs.filter((Tab) => !(Surface === 'web' && Tab.DesktopOnly) && !Hidden.includes(Tab.Key));
}

export function AvailableClientInfoTabs(
  Kind: ClientInfoKind,
  Surface: ClientInfoSurface = 'desktop',
  Hidden: readonly ClientInfoTabKey[] = []
): ClientInfoTabKey[] {
  return ClientInfoTabsFor(Kind, Surface, Hidden).map((Tab) => Tab.Key);
}

export function ResolveClientInfoTab(
  Requested: string | null | undefined,
  Kind: ClientInfoKind,
  Surface: ClientInfoSurface = 'desktop',
  Hidden: readonly ClientInfoTabKey[] = []
): ClientInfoTabKey {
  const Available = AvailableClientInfoTabs(Kind, Surface, Hidden);
  return (Available as string[]).includes(String(Requested))
    ? (Requested as ClientInfoTabKey)
    : DEFAULT_CLIENT_INFO_TAB;
}

export type FreeKioskMetricTabKey = 'content' | 'screen' | 'battery' | 'network' | 'misc';

/** The FreeKiosk metric tabs, in rail order. */
export const FREEKIOSK_METRIC_TABS: readonly FreeKioskMetricTabKey[] = [
  'content',
  'screen',
  'battery',
  'network',
  'misc',
];

/**
 * Which tab a FreeKiosk registry section is drawn on. The four with a tab of
 * their own map by name; everything else (Device, Audio, Rotation, Sensors,
 * Storage, Memory, Poll, and any section added later) lands on Misc, so a new
 * section is never left without somewhere to appear.
 */
export function FreeKioskSectionTab(Section: string): FreeKioskMetricTabKey {
  switch (Section) {
    case 'Content':
      return 'content';
    case 'Screen':
      return 'screen';
    case 'Battery':
      return 'battery';
    case 'Network':
      return 'network';
    default:
      return 'misc';
  }
}
