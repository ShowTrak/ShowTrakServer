// The registry's presentation readings: whether the terminal is showing
// content, and its screen, sound and URL rotation. ./metric-catalog puts every
// section in order.
import type { FreeKioskOperator } from '@showtrak/protocol';
import type { FreeKioskMetric } from './metric-definition';

// "Not between" is deliberately offered nowhere: no reading here has a band it
// is healthy on both sides of. The engine still evaluates `inside` so a show
// file that armed it is judged, not crashed; ParseSettings resets it.
const NUMERIC_OPS: readonly FreeKioskOperator[] = ['below', 'above', 'outside'];

// A level someone sets on the device rather than one that drifts: it can also
// be expected at an exact value ("Expected is 80%"), and is then allowed this
// far either side.
const SET_LEVEL_OPS: readonly FreeKioskOperator[] = [...NUMERIC_OPS, 'isNot'];
const SET_LEVEL_TOLERANCE = 1;

// ---- Content ------------------------------------------------------------
export const CONTENT_METRICS = [
  {
    Key: 'content_displaying',
    Label: 'Displaying Content',
    Path: [],
    Derived: true,
    Type: 'boolean',
    Section: 'Content',
    Chart: 'blocks',
    Operators: ['isNot'],
    DefaultOperator: 'isNot',
    DefaultValue: true,
    DefaultOn: true,
    Note: 'True when the screen is on and the screensaver is not covering it. Armed by default so a terminal that stops showing anything is reported even though its API is still answering.',
  },
  {
    Key: 'webview_currentUrl',
    Label: 'Current URL',
    Path: ['webview', 'currentUrl'],
    Type: 'string',
    Section: 'Content',
    Chart: 'blocks',
    Format: 'url',
    RequiresMode: ['webview'],
    Operators: ['notContains', 'isNot', 'contains', 'is', 'changes'],
    DefaultOperator: 'notContains',
    Note: 'Use "Contains" to pin a host or path without having to match query strings exactly. FreeKiosk keeps the last page it loaded here forever, so this is only shown while the terminal is set to WebView mode.',
  },
  {
    Key: 'webview_loading',
    Label: 'Page Loading',
    Path: ['webview', 'loading'],
    Type: 'boolean',
    Section: 'Content',
    Chart: 'none',
    Advanced: true,
    RequiresMode: ['webview'],
    // Not alarmable: every navigation and rotation passes through loading, so a
    // one-poll check would fire on healthy page changes.
    Operators: [],
  },
  {
    Key: 'webview_canGoBack',
    Label: 'Can Go Back',
    Path: ['webview', 'canGoBack'],
    Type: 'boolean',
    Section: 'Content',
    Chart: 'blocks',
    Advanced: true,
    RequiresMode: ['webview'],
    Operators: ['isNot'],
    DefaultOperator: 'isNot',
    DefaultValue: false,
  },
] as const satisfies readonly FreeKioskMetric[];

// ---- Screen -------------------------------------------------------------
export const SCREEN_METRICS = [
  {
    Key: 'screen_on',
    Label: 'Screen On',
    Path: ['screen', 'on'],
    Type: 'boolean',
    Section: 'Screen',
    Chart: 'blocks',
    Operators: ['isNot'],
    DefaultOperator: 'isNot',
    DefaultValue: true,
    Note: 'The physical panel state. Stays true while the screensaver overlay is up; use Displaying Content to catch that too.',
  },
  {
    Key: 'screen_screensaverActive',
    Label: 'Screensaver Active',
    Path: ['screen', 'screensaverActive'],
    Type: 'boolean',
    Section: 'Screen',
    Chart: 'blocks',
    Operators: ['isNot'],
    DefaultOperator: 'isNot',
    DefaultValue: false,
  },
  {
    Key: 'screen_brightness',
    Label: 'Brightness',
    Path: ['screen', 'brightness'],
    Type: 'number',
    Section: 'Screen',
    Chart: 'line',
    Unit: '%',
    Min: 0,
    Max: 100,
    Operators: SET_LEVEL_OPS,
    DefaultOperator: 'below',
    DefaultValue: 10,
    Tolerance: SET_LEVEL_TOLERANCE,
    Note: 'Choose "Is" to expect the level it was set to. Within 1% either side counts as a match.',
  },
  {
    Key: 'autoBrightness_enabled',
    Label: 'Auto Brightness',
    Path: ['autoBrightness', 'enabled'],
    Type: 'boolean',
    Section: 'Screen',
    Chart: 'blocks',
    Operators: ['isNot'],
    DefaultOperator: 'isNot',
    DefaultValue: true,
  },
  {
    Key: 'autoBrightness_currentLightLevel',
    Label: 'Auto Brightness Light Level',
    Path: ['autoBrightness', 'currentLightLevel'],
    Type: 'number',
    Section: 'Screen',
    Chart: 'none',
    Unit: 'lux',
    Decimals: 1,
    Advanced: true,
    // Not alarmable: the same sensor as Ambient Light, which is where to set it.
    Operators: [],
  },
  {
    Key: 'autoBrightness_min',
    Label: 'Auto Brightness Minimum',
    Path: ['autoBrightness', 'min'],
    Type: 'number',
    Section: 'Screen',
    Chart: 'none',
    Unit: '%',
    Min: 0,
    Max: 100,
    Advanced: true,
    Operators: ['isNot'],
    DefaultOperator: 'isNot',
    Tolerance: SET_LEVEL_TOLERANCE,
  },
  {
    Key: 'autoBrightness_max',
    Label: 'Auto Brightness Maximum',
    Path: ['autoBrightness', 'max'],
    Type: 'number',
    Section: 'Screen',
    Chart: 'none',
    Unit: '%',
    Min: 0,
    Max: 100,
    Advanced: true,
    Operators: ['isNot'],
    DefaultOperator: 'isNot',
    Tolerance: SET_LEVEL_TOLERANCE,
  },
] as const satisfies readonly FreeKioskMetric[];

// ---- Audio --------------------------------------------------------------
export const AUDIO_METRICS = [
  {
    Key: 'audio_volume',
    Label: 'Volume',
    Path: ['audio', 'volume'],
    Type: 'number',
    Section: 'Audio',
    Chart: 'line',
    Unit: '%',
    Min: 0,
    Max: 100,
    Operators: SET_LEVEL_OPS,
    DefaultOperator: 'below',
    DefaultValue: 1,
    Tolerance: SET_LEVEL_TOLERANCE,
    Note: 'Expect at least 1% to catch a terminal that has been muted, or choose "Is" to expect the level it was set to. Within 1% either side counts as a match.',
  },
] as const satisfies readonly FreeKioskMetric[];

// ---- Rotation -----------------------------------------------------------
export const ROTATION_METRICS = [
  {
    Key: 'rotation_enabled',
    Label: 'URL Rotation',
    Path: ['rotation', 'enabled'],
    Type: 'boolean',
    Section: 'Rotation',
    Chart: 'blocks',
    Operators: ['isNot'],
    DefaultOperator: 'isNot',
    DefaultValue: true,
  },
  {
    Key: 'rotation_urlCount',
    Label: 'Rotation URL Count',
    Path: ['rotation', 'urls'],
    Derived: true,
    Type: 'number',
    Section: 'Rotation',
    Chart: 'none',
    Operators: ['below', 'isNot'],
    DefaultOperator: 'below',
  },
  {
    Key: 'rotation_currentIndex',
    Label: 'Rotation Index',
    Path: ['rotation', 'currentIndex'],
    Type: 'number',
    Section: 'Rotation',
    Chart: 'none',
    Advanced: true,
    // Not alarmable: it advances on every rotation by design.
    Operators: [],
  },
  {
    Key: 'rotation_interval',
    Label: 'Rotation Interval',
    Path: ['rotation', 'interval'],
    Type: 'number',
    Section: 'Rotation',
    Chart: 'none',
    Unit: 's',
    Advanced: true,
    Operators: ['isNot'],
    DefaultOperator: 'isNot',
  },
  {
    Key: 'rotation_urls',
    Label: 'Rotation URLs',
    Path: ['rotation', 'urls'],
    Derived: true,
    Type: 'string',
    Section: 'Rotation',
    Chart: 'none',
    Advanced: true,
    Operators: [],
  },
] as const satisfies readonly FreeKioskMetric[];
