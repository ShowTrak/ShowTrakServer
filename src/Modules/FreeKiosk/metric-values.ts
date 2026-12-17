// Reading a FreeKiosk /api/status payload into one value per metric, and
// wording a reading the way an operator reads it (see ./metrics).
import type { FreeKioskStatus } from './types';
import type { FreeKioskMetric } from './metric-definition';
import { FREEKIOSK_METRICS } from './metric-catalog';

// ---- Reading a status payload --------------------------------------------

function ReadPath(Source: unknown, Path: readonly string[]): unknown {
  let Cursor: unknown = Source;
  for (const Segment of Path) {
    if (Cursor == null || typeof Cursor !== 'object') return undefined;
    Cursor = (Cursor as Record<string, unknown>)[Segment];
  }
  return Cursor;
}

function CoerceNumber(Value: unknown, Metric: FreeKioskMetric): number | null {
  if (Value == null || Value === '') return null;
  const Parsed = Number(Value);
  if (!Number.isFinite(Parsed)) return null;
  // A sensor the device does not have reports its sentinel rather than dropping
  // the key. Recording that as a real reading would draw a -1 line on the chart
  // and could satisfy a "below" alarm on hardware that simply cannot answer.
  if (Metric.Unavailable != null && Parsed === Metric.Unavailable) return null;
  return Parsed;
}

function CoerceBoolean(Value: unknown): boolean | null {
  if (Value == null) return null;
  if (typeof Value === 'boolean') return Value;
  if (typeof Value === 'number') return Value !== 0;
  const Text = String(Value).trim().toLowerCase();
  if (Text === 'true' || Text === '1' || Text === 'yes') return true;
  if (Text === 'false' || Text === '0' || Text === 'no') return false;
  return null;
}

function CoerceString(Value: unknown): string | null {
  if (Value == null) return null;
  if (typeof Value === 'object') return null;
  const Text = String(Value).trim();
  return Text === '' ? null : Text;
}

/**
 * The 802.11 channel a centre frequency in MHz belongs to.
 *
 * Each band numbers its channels from its own base, so this is a set of ranges
 * rather than one formula, and the two exceptions are real: 2.4 GHz channel 14
 * sits 12 MHz above channel 13 instead of 5, and 6 GHz channel 2 sits below the
 * band's own base rather than above it.
 *
 * A frequency in no known band returns null rather than a plausible-looking
 * number: a made-up channel is worse than an em dash, because it would be acted
 * on. Some devices report 0 when disconnected, which lands here.
 */
export function WifiChannelForFrequency(Frequency: unknown): number | null {
  const MHz = Number(Frequency);
  if (!Number.isFinite(MHz) || MHz <= 0) return null;

  // 2.4 GHz
  if (MHz === 2484) return 14;
  if (MHz >= 2412 && MHz <= 2472) return (MHz - 2407) / 5;
  // 4.9 GHz public safety / Japan
  if (MHz >= 4910 && MHz <= 4980) return (MHz - 4000) / 5;
  // 5 GHz
  if (MHz >= 5150 && MHz <= 5895) return (MHz - 5000) / 5;
  // 6 GHz (Wi-Fi 6E)
  if (MHz === 5935) return 2;
  if (MHz >= 5955 && MHz <= 7115) return (MHz - 5950) / 5;
  return null;
}

function ReadDerived(Key: string, Status: FreeKioskStatus): string | number | boolean | null {
  if (Key === 'wifi_channel') {
    return WifiChannelForFrequency(ReadPath(Status, ['wifi', 'frequency']));
  }

  if (Key === 'content_displaying') {
    const On = CoerceBoolean(ReadPath(Status, ['screen', 'on']));
    const Saver = CoerceBoolean(ReadPath(Status, ['screen', 'screensaverActive']));
    // Unknowable rather than false when the device did not report the screen at
    // all; recording a false here would arm the default alarm on no evidence.
    if (On == null) return null;
    return On === true && Saver !== true;
  }

  if (Key === 'rotation_urlCount') {
    const Urls = ReadPath(Status, ['rotation', 'urls']);
    return Array.isArray(Urls) ? Urls.length : null;
  }

  if (Key === 'rotation_urls') {
    const Urls = ReadPath(Status, ['rotation', 'urls']);
    if (!Array.isArray(Urls) || !Urls.length) return null;
    return Urls.map((Entry) => String(Entry)).join(', ');
  }

  return null;
}

/**
 * Flatten a /api/status payload into one reading per registry metric.
 *
 * `Overrides` supplies the metrics ShowTrak measures itself rather than reading
 * from the device (poll latency, whether remote control turned out to be
 * enabled). Every value is a primitive or null: this record is broadcast and
 * serialised into alert history, so it must stay plain data.
 */
export function ExtractMetricValues(
  Status: unknown,
  Overrides: Record<string, string | number | boolean | null> = {}
): Record<string, string | number | boolean | null> {
  const Data = (Status && typeof Status === 'object' ? Status : {}) as FreeKioskStatus;
  const Values: Record<string, string | number | boolean | null> = {};

  for (const Metric of FREEKIOSK_METRICS) {
    if (Object.prototype.hasOwnProperty.call(Overrides, Metric.Key)) {
      Values[Metric.Key] = Overrides[Metric.Key] ?? null;
      continue;
    }

    if (Metric.Derived) {
      const Derived = ReadDerived(Metric.Key, Data);
      Values[Metric.Key] =
        Metric.Type === 'number' && typeof Derived === 'number'
          ? RoundTo(Derived, Metric.Decimals ?? 0)
          : Derived;
      continue;
    }

    const Raw = ReadPath(Data, Metric.Path);
    if (Metric.Type === 'number') {
      const Parsed = CoerceNumber(Raw, Metric);
      Values[Metric.Key] = Parsed == null ? null : RoundTo(Parsed, Metric.Decimals ?? 0);
    } else if (Metric.Type === 'boolean') {
      Values[Metric.Key] = CoerceBoolean(Raw);
    } else {
      Values[Metric.Key] = CoerceString(Raw);
    }
  }

  return Values;
}

export function RoundTo(Value: number, Decimals: number): number {
  if (!Number.isFinite(Value)) return Value;
  const Factor = Math.pow(10, Math.max(0, Decimals));
  return Math.round(Value * Factor) / Factor;
}

// ---- Display ---------------------------------------------------------------

export function FormatDuration(Seconds: number): string {
  const Total = Math.max(0, Math.floor(Seconds));
  const Days = Math.floor(Total / 86400);
  const Hours = Math.floor((Total % 86400) / 3600);
  const Minutes = Math.floor((Total % 3600) / 60);
  if (Days) return `${Days}d ${Hours}h`;
  if (Hours) return `${Hours}h ${Minutes}m`;
  if (Minutes) return `${Minutes}m ${Total % 60}s`;
  return `${Total}s`;
}

/**
 * Render a reading the way an operator reads it. Used to word alarm reasons;
 * the renderer has its own copy for tile and modal display, driven by the same
 * Unit/Decimals/Format hints delivered with the registry.
 */
export function FormatMetricValue(
  Metric: FreeKioskMetric,
  Value: string | number | boolean | null | undefined
): string {
  if (Value == null) return 'no reading';
  if (Metric.Type === 'boolean') return Value ? 'Yes' : 'No';
  if (Metric.Type === 'number') {
    const Numeric = Number(Value);
    if (!Number.isFinite(Numeric)) return 'no reading';
    if (Metric.Format === 'duration') return FormatDuration(Numeric);
    if (Metric.Format === 'megabytes') {
      return Numeric >= 1024 ? `${RoundTo(Numeric / 1024, 1)} GB` : `${RoundTo(Numeric, 0)} MB`;
    }
    const Text = RoundTo(Numeric, Metric.Decimals ?? 0).toString();
    return Metric.Unit ? `${Text}${Metric.Unit === '%' ? '' : ' '}${Metric.Unit}` : Text;
  }
  const Text = String(Value);
  if (Metric.Format === 'url' && Text.length > 60) return `${Text.slice(0, 57)}...`;
  return Text;
}
