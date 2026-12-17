// The failure threshold: the server-wide default, the selects that set it on a
// monitor and on each check, and the "Missed 1 of 3" text. Split out of
// ./index, which re-exports it.
import { HandleNonFatalError } from '../utils';

// --- Failure threshold ------------------------------------------------------
//
// How many failed probes in a row a check needs before it reads offline. Both
// the target and each check can override it; null means "inherit" (check ->
// target -> the server-wide MONITORING_FAILURE_THRESHOLD setting).

export const MAX_FAILURE_THRESHOLD = 10;

// Server-wide default, refreshed each time the editor opens. Falls back to 1
// (the historical behaviour) if the setting cannot be read.
let GlobalFailureThreshold = 1;

/** Refresh and return the server-wide failure threshold. */
export async function LoadGlobalFailureThreshold(): Promise<number> {
  try {
    // Imported lazily: ../settings pulls in the audio stack at module load, and
    // a static import here would drag that into every importer of the editor.
    const { GetSettingValue } = await import('../settings');
    const Value = Number(await GetSettingValue('MONITORING_FAILURE_THRESHOLD'));
    if (Number.isInteger(Value) && Value >= 1) GlobalFailureThreshold = Value;
  } catch (err) {
    HandleNonFatalError('MonitoringEditor:LoadGlobalFailureThreshold', err);
  }
  return GlobalFailureThreshold;
}

/** The server-wide failure threshold as last loaded (see LoadGlobalFailureThreshold). */
export function GetGlobalFailureThreshold(): number {
  return GlobalFailureThreshold;
}

// '' (inherit) or a whole number 1–10 from a threshold <select>.
export function ParseFailureThreshold(Raw: unknown): number | null {
  const n = parseInt(String(Raw ?? ''), 10);
  if (!Number.isFinite(n)) return null;
  return Math.min(MAX_FAILURE_THRESHOLD, Math.max(1, n));
}

export function FailureThresholdLabel(n: number): string {
  return n <= 1 ? 'First failure' : `${n} failures in a row`;
}

// Option list for a threshold <select>: an "inherit" entry naming the value it
// resolves to, then every explicit value.
export function FailureThresholdOptions(InheritPrefix: string, Inherited: number) {
  const Options = [{ value: '', label: `${InheritPrefix} (${FailureThresholdLabel(Inherited)})` }];
  for (let n = 1; n <= MAX_FAILURE_THRESHOLD; n++) {
    Options.push({ value: String(n), label: FailureThresholdLabel(n) });
  }
  return Options;
}

export function RenderFailureThresholdSelect(
  Selector: string,
  InheritPrefix: string,
  Inherited: number,
  Value: number | null
) {
  const $select = $(Selector);
  $select.empty();
  for (const Option of FailureThresholdOptions(InheritPrefix, Inherited)) {
    $select.append($('<option></option>').attr('value', Option.value).text(Option.label));
  }
  $select.val(Value == null ? '' : String(Value));
}

// "Missed 1 of 3" for a check that has failed but not yet enough times to read
// offline; empty when there is nothing pending.
export function DescribeMissedChecks(
  ConsecutiveFailures: unknown,
  Threshold: unknown,
  Online: unknown
): string {
  const Missed = Number(ConsecutiveFailures) || 0;
  const Needed = Number(Threshold) || 1;
  if (Missed <= 0 || Needed <= 1) return '';
  // Once a check is offline the run is the outage itself, not a warning.
  if (Online === false && Missed >= Needed) return '';
  return `Missed ${Math.min(Missed, Needed)} of ${Needed}`;
}
