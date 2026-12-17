// 7thSense Delta health assertions: the options that switch them on, the show,
// licence and frame-advance helpers, and the evaluation that turns a snapshot
// into Degraded reasons.
import type { MonitoringTargetLike } from './types';
import type { DeltaRole, DeltaSnapshot } from './_7thsense-delta-status';
import { GPU_MISSING, type GpuSnapshot } from './_7thsense-delta-gpu';

export const DEFAULT_MAX_GPU_TEMP_C = 85;
export const DEFAULT_LICENCE_WARN_DAYS = 7;
// Two probes closer together than this cannot tell a held frame from a slow
// one (a manual run just after a tick); the older sample is kept instead.
export const MIN_ADVANCE_WINDOW_MS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// --- Options ---------------------------------------------------------------------

export interface DeltaOptions {
  CheckPlaying: boolean;
  CheckAdvancing: boolean;
  CheckShow: boolean;
  ExpectedShow: string;
  CheckRole: boolean;
  ExpectedRole: DeltaRole;
  CheckLicence: boolean;
  LicenceWarnDays: number;
  CheckGpuTemp: boolean;
  MaxGpuTempC: number;
}

export function ParseHealthOptions(Target: MonitoringTargetLike): DeltaOptions {
  const Cfg = (Target && Target.Settings) || {};
  const WarnDays = Number(Cfg.LicenceWarnDays);
  const MaxTemp = Number(Cfg.MaxGpuTempC);
  return {
    CheckPlaying: Cfg.CheckPlaying === true,
    CheckAdvancing: Cfg.CheckAdvancing === true,
    CheckShow: Cfg.CheckShow === true,
    ExpectedShow: typeof Cfg.ExpectedShow === 'string' ? Cfg.ExpectedShow.trim() : '',
    CheckRole: Cfg.CheckRole === true,
    ExpectedRole: String(Cfg.ExpectedRole).toLowerCase() === 'follower' ? 'Follower' : 'Leader',
    CheckLicence: Cfg.CheckLicence === true,
    LicenceWarnDays:
      Number.isFinite(WarnDays) && WarnDays >= 0
        ? Math.min(365, Math.floor(WarnDays))
        : DEFAULT_LICENCE_WARN_DAYS,
    CheckGpuTemp: Cfg.CheckGpuTemp === true,
    MaxGpuTempC: Number.isFinite(MaxTemp) && MaxTemp > 0 ? MaxTemp : DEFAULT_MAX_GPU_TEMP_C,
  };
}

// --- Show / licence helpers ---------------------------------------------------------

/** Lower case, no `.xml`, and only the file name if Delta reports a path. */
export function NormaliseShowName(Name: string): string {
  const Base = Name.trim().split(/[\\/]/).pop() || '';
  return Base.replace(/\.xml$/i, '')
    .trim()
    .toLowerCase();
}

export function ShowMatches(Loaded: string, Expected: string): boolean {
  return NormaliseShowName(Loaded) === NormaliseShowName(Expected);
}

/**
 * The calendar date in a LICENCE value, or null. The documented example is
 * `30.12.2006` (day.month.year). ISO `2026-12-30` is read as year-month-day; a
 * slash or dash date is day-first unless only month-first makes it valid.
 */
export function ParseLicenceDate(
  Value: string
): { Year: number; Month: number; Day: number } | null {
  let Year: number;
  let Month: number;
  let Day: number;
  const Iso = Value.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  const Dotted = Value.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/);
  const Other = Value.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/);
  if (Iso) {
    Year = Number(Iso[1]);
    Month = Number(Iso[2]);
    Day = Number(Iso[3]);
  } else if (Dotted) {
    Day = Number(Dotted[1]);
    Month = Number(Dotted[2]);
    Year = Number(Dotted[3]);
  } else if (Other) {
    const A = Number(Other[1]);
    const B = Number(Other[2]);
    Year = Number(Other[3]);
    if (B > 12 && A <= 12) {
      Month = A;
      Day = B;
    } else {
      Day = A;
      Month = B;
    }
  } else {
    return null;
  }
  const Check = new Date(Year, Month - 1, Day);
  if (Check.getFullYear() !== Year || Check.getMonth() !== Month - 1 || Check.getDate() !== Day) {
    return null;
  }
  return { Year, Month, Day };
}

/** The licence fault, if any, given today's date (Now) and the warning window. */
export function AssessLicence(
  Licence: string | null,
  Now: number,
  WarnDays: number
): string | null {
  if (!Licence) return 'Failed to read the licence';
  if (/^permanent$/i.test(Licence.trim())) return null;
  const Parsed = ParseLicenceDate(Licence);
  if (!Parsed) return `Licence: ${Licence} (neither Permanent nor a date)`;
  const Today = new Date(Now);
  const TodayMidnight = new Date(Today.getFullYear(), Today.getMonth(), Today.getDate()).getTime();
  const Expiry = new Date(Parsed.Year, Parsed.Month - 1, Parsed.Day).getTime();
  const DaysLeft = Math.round((Expiry - TodayMidnight) / DAY_MS);
  if (DaysLeft < 0) return `Licence expired ${Licence}`;
  if (DaysLeft === 0) return `Licence expires today (${Licence})`;
  if (DaysLeft <= WarnDays) {
    return `Licence expires ${Licence} (in ${DaysLeft} day${DaysLeft === 1 ? '' : 's'})`;
  }
  return null;
}

// --- Frame advance ---------------------------------------------------------------

export interface FrameSample {
  ShowFile: string | null;
  Frame: number;
  Playing: boolean;
  At: number;
}

export type AdvanceVerdict = 'advancing' | 'stalled' | null;

/**
 * One step of the advance check. No verdict on the first sample, across a show
 * change, unless BOTH samples are Playing, or within MIN_ADVANCE_WINDOW_MS (the
 * older sample is then kept, so a cached snapshot replayed to the same check
 * is never compared with itself). A frame going backwards is a loop: advancing.
 */
export function AdvanceFrame(
  Prev: FrameSample | null,
  Cur: { ShowFile: string | null; Frame: number | null; Playing: boolean; At: number }
): { Verdict: AdvanceVerdict; Next: FrameSample | null } {
  if (Cur.Frame == null) return { Verdict: null, Next: null };
  const Fresh: FrameSample = {
    ShowFile: Cur.ShowFile,
    Frame: Cur.Frame,
    Playing: Cur.Playing,
    At: Cur.At,
  };
  if (!Prev) return { Verdict: null, Next: Fresh };
  if (Cur.At - Prev.At < MIN_ADVANCE_WINDOW_MS) return { Verdict: null, Next: Prev };
  const SameShow = (Prev.ShowFile || '').toLowerCase() === (Cur.ShowFile || '').toLowerCase();
  if (!SameShow || !Prev.Playing || !Cur.Playing) return { Verdict: null, Next: Fresh };
  return { Verdict: Cur.Frame === Prev.Frame ? 'stalled' : 'advancing', Next: Fresh };
}

// --- Evaluation ---------------------------------------------------------------------

/**
 * The reasons a reachable server is unhealthy, per the enabled assertions.
 * Pure; exported via _internal for unit tests.
 */
export function EvaluateHealth(
  Snap: DeltaSnapshot,
  Gpu: GpuSnapshot | null,
  Advance: AdvanceVerdict,
  Options: DeltaOptions,
  Now: number
): string[] {
  if (!Snap.IsDelta) return ['Responded, but does not look like a 7thSense Delta server'];
  const Reasons: string[] = [];
  const Status = Snap.Status;

  if (Snap.StatusReply === 'disabled') {
    Reasons.push('External control is disabled on the server (EXTCTRLCOMMS)');
  } else if (Snap.StatusReply === 'bad') {
    Reasons.push('Delta did not recognise STATUS (BAD)');
  } else if (Snap.Incomplete) {
    Reasons.push(`Timed out reading the ${Snap.Incomplete}`);
  } else if (!Status.Recognised) {
    Reasons.push('Unrecognised STATUS reply');
  } else {
    if (Options.CheckPlaying) {
      if (!Status.Mode) Reasons.push('Failed to read the play mode');
      else if (Status.Mode === 'Preparing to Play') Reasons.push('Preparing to play, not playing');
      else if (Status.Mode !== 'Playing') Reasons.push(`Not playing (${Status.Mode})`);
    }
    if (Options.CheckAdvancing && Advance === 'stalled') {
      Reasons.push(
        `Playing, but the frame has not advanced since the previous check (frame ${Status.CurrentFrame})`
      );
    }
    if (Options.CheckShow) {
      if (!Options.ExpectedShow) Reasons.push('No expected show set');
      else if (!Status.ShowFile) Reasons.push('No show loaded');
      else if (!ShowMatches(Status.ShowFile, Options.ExpectedShow)) {
        Reasons.push(`Show "${Status.ShowFile}" loaded, expected "${Options.ExpectedShow}"`);
      }
    }
    if (Options.CheckRole) {
      if (!Status.Role) Reasons.push('Failed to read the server role');
      else if (Status.Role !== Options.ExpectedRole) {
        Reasons.push(`Server is ${Status.Role}, expected ${Options.ExpectedRole}`);
      }
    }
    if (Options.CheckLicence) {
      const Fault = AssessLicence(Status.Licence, Now, Options.LicenceWarnDays);
      if (Fault) Reasons.push(Fault);
    }
  }

  if (Options.CheckGpuTemp) {
    if (!Gpu || !Gpu.Ok) {
      Reasons.push((Gpu && Gpu.Error) || GPU_MISSING);
    } else if (!Gpu.Gpus.length) {
      Reasons.push('GPU temperature not available (no GPUs reported)');
    } else {
      for (const Reading of Gpu.Gpus) {
        if (Reading.TemperatureC != null && Reading.TemperatureC > Options.MaxGpuTempC) {
          Reasons.push(
            `GPU ${Reading.Id}: ${Reading.TemperatureC} °C (limit ${Options.MaxGpuTempC} °C)`
          );
        }
      }
    }
  }
  return Reasons;
}
