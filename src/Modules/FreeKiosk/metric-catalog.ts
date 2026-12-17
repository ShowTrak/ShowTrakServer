// The registry itself: every metric, in section order (FREEKIOSK_SECTIONS).
// What the device reports is declared in ./metric-catalog-presentation and
// ./metric-catalog-device, what ShowTrak measures itself here. Keys must be
// id-safe: see the note at the head of ./metrics.
import type { FreeKioskMetric } from './metric-definition';
import {
  AUDIO_METRICS,
  CONTENT_METRICS,
  ROTATION_METRICS,
  SCREEN_METRICS,
} from './metric-catalog-presentation';
import {
  BATTERY_METRICS,
  DEVICE_METRICS,
  MEMORY_METRICS,
  NETWORK_METRICS,
  SENSOR_METRICS,
  STORAGE_METRICS,
} from './metric-catalog-device';

// ---- Poll ---------------------------------------------------------------
// Not part of /api/status: ShowTrak supplies these from the poll itself, so
// they are passed to ExtractMetricValues as overrides.
const POLL_METRICS = [
  {
    Key: 'poll_latencyMs',
    Label: 'Poll Latency',
    Path: [],
    Derived: true,
    Type: 'number',
    Section: 'Poll',
    Chart: 'line',
    Unit: 'ms',
    Operators: ['above'],
    DefaultOperator: 'above',
    DefaultValue: 2000,
  },
  {
    Key: 'control_enabled',
    Label: 'Remote Control Enabled',
    Path: [],
    Derived: true,
    Type: 'boolean',
    Section: 'Poll',
    // Shown, but not alarmable and not charted. It is not read from the device:
    // it only records how the LAST control command went, so it stays unknown
    // until something is sent and cannot change while a terminal is merely being
    // watched. An alarm on it would fire long after the operator had already
    // been told: a refused command reports inline, in the moment, with the
    // device's own wording.
    Chart: 'none',
    Operators: [],
    Note: 'How the last control command went, not a reading from the device; FreeKiosk only reveals its remote-control setting by refusing one. Unknown until something is sent.',
  },
] as const satisfies readonly FreeKioskMetric[];

// ---- The registry ---------------------------------------------------------

export const FREEKIOSK_METRICS: readonly FreeKioskMetric[] = Object.freeze([
  ...CONTENT_METRICS,
  ...SCREEN_METRICS,
  ...BATTERY_METRICS,
  ...NETWORK_METRICS,
  ...DEVICE_METRICS,
  ...AUDIO_METRICS,
  ...ROTATION_METRICS,
  ...SENSOR_METRICS,
  ...STORAGE_METRICS,
  ...MEMORY_METRICS,
  ...POLL_METRICS,
]);

export const FREEKIOSK_METRICS_BY_KEY: ReadonlyMap<string, FreeKioskMetric> = new Map(
  FREEKIOSK_METRICS.map((Metric) => [Metric.Key, Metric])
);
