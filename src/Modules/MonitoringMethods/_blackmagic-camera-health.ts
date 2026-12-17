// The Blackmagic camera check's verdict (see blackmagic-camera.ts for the
// assertions): the health options, the recording time left and the reasons a
// reachable camera is unhealthy.
import type { MonitoringTargetLike } from './types';
import { LowRecordTimeReason, MissingRecordTimeReason } from './_blackmagic-shared';
import type { CameraSnapshot } from './_blackmagic-camera-api';

export const DEFAULT_MIN_RECORD_MINUTES = 15;
export const DEFAULT_MIN_BATTERY_PERCENT = 20;
// Battery status flags the doc lists that mean "act now", and how each reads.
export const LOW_BATTERY_TEXT: Record<string, string> = {
  'Battery Is Critically Low': 'critically low',
  'Battery Percentage Is Low': 'charge low',
  'Battery Voltage Is Low': 'voltage low',
};
export const LOW_BATTERY_FLAGS = Object.keys(LOW_BATTERY_TEXT);

export interface CameraOptions {
  RequireMedia: boolean;
  CheckRecording: boolean;
  CheckRecordTime: boolean;
  MinRecordMinutes: number;
  RecordTimeScope: 'active' | 'all';
  CheckFormat: boolean;
  ExpectedVideoFormat: string;
  ExpectedCodec: string;
  CheckPower: boolean;
  MinBatteryPercent: number;
  ExpectedPowerSource: string;
  CheckReferenceLock: boolean;
}

export function ParseOptions(Target: MonitoringTargetLike): CameraOptions {
  const Cfg = (Target && Target.Settings) || {};
  const MinRecord = Number(Cfg.MinRecordMinutes);
  const MinBattery = Number(Cfg.MinBatteryPercent);
  return {
    // Default ON: an absent key still requires media.
    RequireMedia: Cfg.RequireMedia !== false,
    CheckRecording: Cfg.CheckRecording === true,
    CheckRecordTime: Cfg.CheckRecordTime === true,
    MinRecordMinutes:
      Number.isFinite(MinRecord) && MinRecord > 0 ? MinRecord : DEFAULT_MIN_RECORD_MINUTES,
    RecordTimeScope: Cfg.RecordTimeScope === 'all' ? 'all' : 'active',
    CheckFormat: Cfg.CheckFormat === true,
    ExpectedVideoFormat: String(Cfg.ExpectedVideoFormat ?? '').trim(),
    ExpectedCodec: String(Cfg.ExpectedCodec ?? '').trim(),
    CheckPower: Cfg.CheckPower === true,
    MinBatteryPercent:
      Number.isFinite(MinBattery) && MinBattery >= 0
        ? Math.min(100, MinBattery)
        : DEFAULT_MIN_BATTERY_PERCENT,
    ExpectedPowerSource: String(Cfg.ExpectedPowerSource ?? '').trim(),
    CheckReferenceLock: Cfg.CheckReferenceLock === true,
  };
}

/**
 * Seconds of recording left and the slots it was counted from. 'active' reads
 * the active slot only; 'all' adds up every slot with media. Null when there
 * is nothing to count.
 */
export function RemainingRecordTime(
  Snap: CameraSnapshot,
  Scope: 'active' | 'all'
): { Seconds: number; Slots: number[] } | null {
  if (!Snap.Slots) return null;
  if (Scope === 'active') {
    const Active = Snap.Slots.find((S) => S.Slot === Snap.ActiveSlot);
    if (!Active || !Active.Present || Active.RemainingRecordSec == null) return null;
    return { Seconds: Math.max(0, Active.RemainingRecordSec), Slots: [Active.Slot] };
  }
  const Counted = Snap.Slots.filter((S) => S.Present && S.RemainingRecordSec != null);
  if (!Counted.length) return { Seconds: 0, Slots: [] };
  return {
    Seconds: Counted.reduce((Sum, S) => Sum + Math.max(0, S.RemainingRecordSec ?? 0), 0),
    Slots: Counted.map((S) => S.Slot),
  };
}

const Same = (A: string | null, B: string): boolean =>
  String(A ?? '')
    .trim()
    .toLowerCase() === B.toLowerCase();

// The reasons a reachable camera is unhealthy, per the enabled assertions. A
// reading the camera did not give is reported only when it is the thing an
// enabled assertion needs. Pure.
export function EvaluateHealth(Snap: CameraSnapshot, Options: CameraOptions): string[] {
  const Reasons: string[] = [];

  if (Options.RequireMedia) {
    if (!Snap.Slots) {
      Reasons.push('Failed to read media status');
    } else if (!Snap.Slots.some((S) => S.Present)) {
      Reasons.push('No media inserted');
    } else if (Snap.ActiveRead && Snap.ActiveSlot == null) {
      Reasons.push('No active media slot');
    }
  }

  if (Options.CheckRecording) {
    if (Snap.Recording == null) Reasons.push('Failed to read recording state');
    else if (!Snap.Recording) Reasons.push('Not recording');
  }

  if (Options.CheckRecordTime) {
    const Left = RemainingRecordTime(Snap, Options.RecordTimeScope);
    const Minimum = Options.MinRecordMinutes;
    if (!Left) {
      Reasons.push(MissingRecordTimeReason(Options.RecordTimeScope));
    } else if (Left.Seconds < Minimum * 60) {
      Reasons.push(LowRecordTimeReason(Left.Seconds, Left.Slots, Minimum));
    }
  }

  if (Options.CheckFormat) {
    if (Options.ExpectedVideoFormat) {
      if (!Snap.VideoFormat) Reasons.push('Video format not reported');
      else if (!Same(Snap.VideoFormat, Options.ExpectedVideoFormat)) {
        Reasons.push(`Format ${Snap.VideoFormat} (expected ${Options.ExpectedVideoFormat})`);
      }
    }
    if (Options.ExpectedCodec) {
      if (!Snap.Codec) Reasons.push('Codec not reported');
      else if (!Same(Snap.Codec, Options.ExpectedCodec)) {
        Reasons.push(`Codec ${Snap.Codec} (expected ${Options.ExpectedCodec})`);
      }
    }
  }

  if (Options.CheckPower) {
    if (!Snap.Batteries && !Snap.PowerSource) {
      Reasons.push('Power status not reported');
    } else {
      if (Options.ExpectedPowerSource && !Same(Snap.PowerSource, Options.ExpectedPowerSource)) {
        Reasons.push(
          `Power source ${Snap.PowerSource || 'unknown'} (expected ${Options.ExpectedPowerSource})`
        );
      }
      const OnBattery = Same(Snap.PowerSource, 'Battery');
      (Snap.Batteries || []).forEach((B, I) => {
        const Name = (Snap.Batteries || []).length > 1 ? `Battery ${I + 1}` : 'Battery';
        const Flag = LOW_BATTERY_FLAGS.find((F) => B.Flags.includes(F));
        if (Flag) {
          Reasons.push(`${Name} ${LOW_BATTERY_TEXT[Flag]}`);
        } else if (
          OnBattery &&
          Options.MinBatteryPercent > 0 &&
          B.Percent != null &&
          B.Percent < Options.MinBatteryPercent
        ) {
          Reasons.push(`${Name} at ${B.Percent}% (minimum ${Options.MinBatteryPercent}%)`);
        }
      });
    }
  }

  if (Options.CheckReferenceLock) {
    if (Snap.ReferenceLocked == null) Reasons.push('Reference lock not reported');
    else if (!Snap.ReferenceLocked) Reasons.push('Not locked to reference');
  }

  return Reasons;
}
