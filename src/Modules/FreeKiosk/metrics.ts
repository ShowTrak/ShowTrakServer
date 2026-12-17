// The FreeKiosk metric registry: the single source of truth for everything
// per-value in this feature.
//
// One declaration per readable value drives all of:
//   - the per-metric alarm settings schema (BuildFreeKioskAlarmFields), which is
//     rendered by the SAME schema-driven field renderer the monitoring editor
//     uses, so the "toggle reveals a threshold" behaviour is inherited, not
//     rebuilt;
//   - the rows shown in the terminal's view modal;
//   - which history series are recorded, and how each is charted;
//   - how a threshold is evaluated and worded (see ./alarms).
//
// This module and the files it gathers are a LEAF: they import only each other
// and types, with no I/O, no manager, no DB. That is what makes the registry
// safe to unit test exhaustively and to hand to the renderer over IPC rather
// than mirroring it (the renderer cannot import from src/Modules; its tsconfig
// rootDir is src/UI).
//
// KEYS MUST BE ID-SAFE. The field renderer locates inputs with
// $('#MON_DYN_' + Key), which only escapes quotes. A key containing a dot would
// parse as an id-plus-class selector and its conditional visibility would
// silently never fire. Keys are therefore [A-Za-z0-9_] only, and the JSON path
// into /api/status is carried separately in Path.
//
// The registry is split by concern; this module is its single entry point:
//   - ./metric-definition: what one metric declaration holds;
//   - ./metric-catalog (with -presentation and -device): every metric;
//   - ./metric-gates: sections, monitoring groups and the display mode;
//   - ./alarm-fields: the alarm comparisons and the settings schema;
//   - ./metric-values: reading a status payload and wording a reading.
import type {
  FreeKioskChartKind,
  FreeKioskMetricFormat,
  FreeKioskMetricSection,
  FreeKioskMetricType,
} from '@showtrak/protocol';

// The catalogue's vocabularies are the protocol's: the renderer and the SDK
// read this catalogue as it is sent.
export type {
  FreeKioskChartKind,
  FreeKioskMetricFormat,
  FreeKioskMetricSection,
  FreeKioskMetricType,
};

export type { FreeKioskMetric } from './metric-definition';
export type { FreeKioskDisplayMode } from './metric-gates';
export type { FreeKioskOperator } from './alarm-fields';
export {
  FREEKIOSK_SECTIONS,
  FREEKIOSK_METRIC_GROUPS,
  FREEKIOSK_METRIC_GROUPS_BY_KEY,
  GroupFieldKey,
  IsMetricGroupEnabled,
  FREEKIOSK_DISPLAY_MODES,
  SETUP_SECTION_KEY,
  DisplayModeLabel,
  DISPLAY_MODE_FIELD_KEY,
  DEFAULT_DISPLAY_MODE,
  GetDisplayMode,
  IsMetricInDisplayMode,
  IsMetricActive,
  IsMetricMonitored,
} from './metric-gates';
export {
  EDGE_OPERATORS,
  RANGE_OPERATORS,
  OPERATOR_LABELS,
  AlarmFieldKeys,
  ThresholdUnitOf,
  ScaleThreshold,
  FormatThresholdValue,
  BuildFreeKioskAlarmFields,
  BuildDefaultAlarmSettings,
} from './alarm-fields';
export { FREEKIOSK_METRICS, FREEKIOSK_METRICS_BY_KEY } from './metric-catalog';
export {
  WifiChannelForFrequency,
  ExtractMetricValues,
  RoundTo,
  FormatDuration,
  FormatMetricValue,
} from './metric-values';
