// What decides whether ShowTrak watches a metric: the sections, the monitoring
// group switch over each, and the display mode the terminal is declared to be
// in. Part of the metric registry (see ./metrics).
import type {
  FreeKioskDisplayMode,
  FreeKioskMetricGroupView,
  FreeKioskMetricSection,
} from '@showtrak/protocol';
import type { FreeKioskMetric } from './metric-definition';
import { FREEKIOSK_METRICS_BY_KEY } from './metric-catalog';

// Section render order for the editor accordion and the view modal.
export const FREEKIOSK_SECTIONS: readonly FreeKioskMetricSection[] = Object.freeze([
  'Content',
  'Screen',
  'Battery',
  'Network',
  'Device',
  'Audio',
  'Rotation',
  'Sensors',
  'Storage',
  'Memory',
  'Poll',
] as const);

// ---- Monitoring groups ----------------------------------------------------

/**
 * A section an operator can switch monitoring off for wholesale: the protocol's
 * FreeKioskMetricGroupView, delivered to the renderer as declared here.
 * `DefaultOn` is whether a newly-created terminal monitors it; `Fixed` groups
 * cannot be switched off, because ShowTrak itself depends on them.
 *
 * Turning a group off hides its alarm toggles and its charts, stops its history
 * being recorded, and force-disables any alarm already armed inside it, so a
 * setting left over from when it was on cannot fire. The readings themselves
 * still show in the view modal: they arrive in the same response either way, and
 * the brief was full visibility of everything the device reports.
 *
 * Note what this does NOT save today. Every metric in the registry comes out of
 * the single GET /api/status the poll already makes (the device returns audio,
 * autoBrightness, battery, device, memory, rotation, screen, sensors, storage,
 * webview and wifi in one body), so no group can currently cost an extra
 * request. `Fixed` and this structure are what a group that DID need its own
 * endpoint (GPS, say) would hang off.
 */
export const FREEKIOSK_METRIC_GROUPS: readonly FreeKioskMetricGroupView[] = Object.freeze([
  {
    Key: 'Content',
    Label: 'Content',
    DefaultOn: true,
    Note: 'Whether the terminal is actually showing something, and what. The one group worth keeping on.',
  },
  { Key: 'Screen', Label: 'Screen', DefaultOn: true },
  { Key: 'Battery', Label: 'Battery', DefaultOn: true },
  { Key: 'Network', Label: 'Network', DefaultOn: true },
  {
    Key: 'Device',
    Label: 'Device',
    DefaultOn: false,
    Note: 'Model, Android version, kiosk and Device Owner state, and uptime, which is how a reboot is detected.',
  },
  { Key: 'Audio', Label: 'Audio', DefaultOn: false },
  { Key: 'Rotation', Label: 'URL Rotation', DefaultOn: false },
  {
    Key: 'Sensors',
    Label: 'Sensors',
    DefaultOn: false,
    Note: 'Ambient light and proximity. Many tablets report -1 for sensors they do not have.',
  },
  { Key: 'Storage', Label: 'Storage', DefaultOn: false },
  { Key: 'Memory', Label: 'Memory', DefaultOn: false },
  {
    Key: 'Poll',
    Label: 'ShowTrak Poll',
    DefaultOn: true,
    Fixed: true,
    Note: "Measured by ShowTrak, not read from the device, so it costs nothing. It is also the series behind the terminal's status timeline.",
  },
] as const);

export const FREEKIOSK_METRIC_GROUPS_BY_KEY: ReadonlyMap<string, FreeKioskMetricGroupView> =
  new Map(FREEKIOSK_METRIC_GROUPS.map((Group) => [Group.Key, Group]));

/** Settings key for a group's master switch. Sections are single words, so id-safe. */
export function GroupFieldKey(Section: string): string {
  return `G_${Section}_On`;
}

/**
 * Is this section being monitored?
 *
 * An ABSENT key reads as enabled, never as the group's default. A show file
 * written before groups existed has no `G_*` keys at all, and quietly switching
 * monitoring off on somebody's configured terminals would be the worst possible
 * reading of an upgrade. New terminals get the lean default instead, because
 * BuildDefaultAlarmSettings writes the keys out explicitly.
 */
export function IsMetricGroupEnabled(Settings: unknown, Section: string): boolean {
  const Group = FREEKIOSK_METRIC_GROUPS_BY_KEY.get(Section);
  if (Group && Group.Fixed) return true;
  const Source = (Settings && typeof Settings === 'object' ? Settings : {}) as Record<
    string,
    unknown
  >;
  const Stored = Source[GroupFieldKey(Section)];
  if (Stored === undefined || Stored === null || Stored === '') return true;
  if (typeof Stored === 'boolean') return Stored;
  const Text = String(Stored).trim().toLowerCase();
  return !(Text === 'false' || Text === '0' || Text === 'no');
}

// ---- Display mode ---------------------------------------------------------

/**
 * What the terminal is set up to show.
 *
 * THIS IS DECLARED BY THE OPERATOR, NOT READ FROM THE DEVICE, and it has to be:
 * FreeKiosk's API cannot report it. `GET /api/mode` answers 405 "requires POST",
 * and switching a device from WebView to External App changes nothing whatever
 * in /api/status, verified against a live device by diffing the whole payload
 * across a mode switch, where only uptime and the memory counters moved. No
 * endpoint reports the foreground package either.
 *
 * It exists for one reason: to stop ShowTrak presenting the WebView readings as
 * live on a terminal that is not running the WebView. FreeKiosk retains
 * `webview.currentUrl` from the last page it loaded, so a kiosk locked to an app
 * reports a URL indefinitely: a reading that looks current, is not, and cannot
 * be told apart from a real one by looking at it.
 */
export type { FreeKioskDisplayMode };

export const FREEKIOSK_DISPLAY_MODES: readonly {
  Value: FreeKioskDisplayMode;
  Label: string;
}[] = Object.freeze([
  { Value: 'webview', Label: 'WebView (a URL)' },
  { Value: 'external_app', Label: 'External app' },
  { Value: 'media_player', Label: 'Media player' },
] as const);

/**
 * Pseudo-section for the declaration that describes the device rather than
 * checking it.
 *
 * Deliberately NOT one of FREEKIOSK_SECTIONS. The editor buckets fields by
 * section and then walks the real section list, so this bucket falls out of that
 * loop and is drawn on its own, above the alarms. It states what the terminal
 * displays, not a check, and filing it under a heading that reads "turn on any
 * value to alert when it goes wrong" would misdescribe it.
 */
export const SETUP_SECTION_KEY = 'Setup';

/** Short name for a mode, for error messages and headings. */
export function DisplayModeLabel(Mode: FreeKioskDisplayMode): string {
  if (Mode === 'external_app') return 'External app';
  if (Mode === 'media_player') return 'Media player';
  return 'WebView';
}

/** Settings key holding the declared mode. Id-safe, like every other key here. */
export const DISPLAY_MODE_FIELD_KEY = 'DisplayMode';

/**
 * Assumed when nothing is stored.
 *
 * WebView is what every terminal configured before this field existed was
 * implicitly treated as, so defaulting to it leaves those terminals showing
 * exactly what they showed yesterday. It is also FreeKiosk's own default.
 */
export const DEFAULT_DISPLAY_MODE: FreeKioskDisplayMode = 'webview';

export function GetDisplayMode(Settings: unknown): FreeKioskDisplayMode {
  const Source = (Settings && typeof Settings === 'object' ? Settings : {}) as Record<
    string,
    unknown
  >;
  const Stored = String(Source[DISPLAY_MODE_FIELD_KEY] ?? '').trim();
  return FREEKIOSK_DISPLAY_MODES.some((Mode) => Mode.Value === Stored)
    ? (Stored as FreeKioskDisplayMode)
    : DEFAULT_DISPLAY_MODE;
}

/** Does this reading mean anything in the mode the terminal is declared to be in? */
export function IsMetricInDisplayMode(Settings: unknown, Metric: FreeKioskMetric): boolean {
  if (!Metric.RequiresMode || !Metric.RequiresMode.length) return true;
  return Metric.RequiresMode.includes(GetDisplayMode(Settings));
}

/**
 * The one predicate for "is ShowTrak watching this metric at all".
 *
 * Both gates in one place, because they have to agree everywhere: the alarm
 * engine, the history store and the view modal each ask this question and a
 * metric that is judged but not shown (or shown but not judged) is a bug in
 * whichever of them disagreed.
 */
export function IsMetricActive(Settings: unknown, Metric: FreeKioskMetric): boolean {
  return IsMetricGroupEnabled(Settings, Metric.Section) && IsMetricInDisplayMode(Settings, Metric);
}

/** Whether the metric's group is switched on and its mode applies. */
export function IsMetricMonitored(Settings: unknown, MetricKey: string): boolean {
  const Metric = FREEKIOSK_METRICS_BY_KEY.get(MetricKey);
  if (!Metric) return false;
  return IsMetricActive(Settings, Metric);
}
