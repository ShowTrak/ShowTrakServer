// What one declaration in the metric registry holds (see ./metrics).
import type {
  FreeKioskChartKind,
  FreeKioskDisplayMode,
  FreeKioskMetricFormat,
  FreeKioskMetricSection,
  FreeKioskMetricType,
  FreeKioskOperator,
} from '@showtrak/protocol';

export interface FreeKioskMetric {
  /** Id-safe key. Underscores only; see the header note. */
  Key: string;
  Label: string;
  /** Path into the /api/status `data` object. Empty for derived metrics. */
  Path: readonly string[];
  Type: FreeKioskMetricType;
  Section: FreeKioskMetricSection;
  Chart: FreeKioskChartKind;
  Unit?: string;
  /** Rounding for display and for history dedupe. Defaults to 0. */
  Decimals?: number;
  /** Fixed chart scale and input clamp, where the value has a known domain. */
  Min?: number;
  Max?: number;
  /** Domain for enum metrics. */
  Options?: readonly string[];
  /** Empty means the metric is shown but cannot be alarmed on. */
  Operators: readonly FreeKioskOperator[];
  DefaultOperator?: FreeKioskOperator;
  DefaultValue?: number | boolean | string;
  DefaultValue2?: number;
  /**
   * The unit a threshold is ENTERED in, when that is not the reading's own.
   * Uptime is reported in seconds, and nobody thinks about a reboot schedule in
   * seconds: it is set in days. ThresholdScale converts it back.
   */
  ThresholdUnit?: string;
  /** Reading units per threshold unit (86400 seconds per day). Defaults to 1. */
  ThresholdScale?: number;
  /**
   * How far a reading may sit from an "Is" value and still count as it, in the
   * reading's units. For a level someone sets (brightness at 80%), where the
   * device can report 79 or 81 for the same setting. Absent means exact.
   */
  Tolerance?: number;
  /** Armed out of the box. Only content_displaying uses this. */
  DefaultOn?: boolean;
  /** Sentinel the device sends to mean "no reading"; mapped to null. */
  Unavailable?: number;
  Format?: FreeKioskMetricFormat;
  /** Collapses into the editor's Advanced section. */
  Advanced?: boolean;
  /** Computed rather than read from Path. */
  Derived?: boolean;
  /**
   * Display modes this reading means anything in. Absent means all of them.
   *
   * The WebView readings are the case this exists for: FreeKiosk keeps
   * `webview.currentUrl` at whatever was last loaded and never clears it, so on
   * a terminal locked to an external app it reports a page nobody is looking at.
   * See FreeKioskDisplayMode.
   */
  RequiresMode?: readonly FreeKioskDisplayMode[];
  Note?: string;
}
