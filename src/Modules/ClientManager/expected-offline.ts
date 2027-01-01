// Clients that are about to go offline because of a script, by UUID.
//
// A script can say that it restarts or shuts down the computer (see
// common/power-action). Once one is sent, its client is expected to go offline for as
// long as the script runs and a little after. When it does, that is no fault. Anything
// else that takes a computer down (somebody at its keyboard, an update, a power cut) was
// not announced here, and is treated as it always was.
//
// The times are read from a clock that only runs forward: one set back would stretch the
// time in which a real failure is taken for a restart.
import type { ExpectedOfflineView, PowerAction } from '../../common/power-action';
import { POWER_ACTION_WINDOW_MS } from '../Config/constants';

interface Expectation {
  Action: PowerAction;
  Script: string;
  /** Until when it may go offline. Null while the script runs. */
  Until: number | null;
  // 'back': it has returned, and its first report will say whether it restarted.
  Phase: 'waiting' | 'down' | 'back';
  /** When it last went offline. */
  DownAt: number;
}

const Expectations = new Map<string, Expectation>();

/** Such a script was just sent to this client. */
export function ExpectPowerAction(UUID: string, Action: PowerAction, Script: string): void {
  Expectations.set(UUID, { Action, Script, Until: null, Phase: 'waiting', DownAt: 0 });
}

/** That script has ended. One that failed did not do it, so nothing is expected any more. */
export function EndPowerAction(UUID: string, Ran: boolean, Now = performance.now()): void {
  const Expected = Expectations.get(UUID);
  if (!Expected || Expected.Until !== null) return;
  if (Ran) Expected.Until = Now + POWER_ACTION_WINDOW_MS;
  else Expectations.delete(UUID);
}

/** Whether this client is expected to go offline now. */
export function IsPowerActionExpected(UUID: string, Now = performance.now()): boolean {
  const Expected = Expectations.get(UUID);
  if (!Expected || Expected.Phase !== 'waiting') return false;
  if (Expected.Until === null || Now <= Expected.Until) return true;
  Expectations.delete(UUID);
  return false;
}

/** This client is going offline: what to show of it when that was expected, or null. */
export function TakeExpectedOffline(
  UUID: string,
  Now = performance.now()
): ExpectedOfflineView | null {
  if (!IsPowerActionExpected(UUID, Now)) return null;
  const Expected = Expectations.get(UUID)!;
  Expected.Phase = 'down';
  Expected.DownAt = Now;
  return {
    Action: Expected.Action,
    Script: Expected.Script,
    Since: Date.now(),
    Overdue: false,
  };
}

/** This client is online again. */
export function NoteBackOnline(UUID: string): void {
  const Expected = Expectations.get(UUID);
  if (Expected && Expected.Phase === 'down') Expected.Phase = 'back';
}

/**
 * This client said how long its computer has been on. Returns the script that restarted
 * it, or null. A computer that has been on for longer than it was away only lost its
 * connection for a moment: it has yet to restart, and is expected to go offline again.
 */
export function TakeRestart(
  UUID: string,
  UptimeSeconds: number,
  Now = performance.now()
): string | null {
  const Expected = Expectations.get(UUID);
  if (!Expected || Expected.Phase !== 'back') return null;
  if (UptimeSeconds * 1000 > Now - Expected.DownAt) {
    Expected.Phase = 'waiting';
    return null;
  }
  Expectations.delete(UUID);
  return Expected.Action === 'Restart' ? Expected.Script : null;
}
