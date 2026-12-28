// The TASCAM MX-8A method's state per unit: its live session, the turns that
// checks and actions take on its single connection, and what the server log
// says about it. Shared by the probe, the live levels and the actions.
import { CreateLogger } from '../Logger';
import * as PingMethod from './ping';
import type { MxConfig } from './_tascam-mx8a-settings';
import type { LiveSession, LiveStats } from './_tascam-mx8a-levels';

export const Logger = CreateLogger('TASCAM MX-8A');

// --- One unit, one connection ---------------------------------------------------------
//
// The unit accepts a single TCP connection, so everything this method opens to
// it is arranged around that:
//   - one live session per unit (address + port), shared by every check and
//     viewer on it, and kept for UNIT_LINGER_MS after the last one leaves;
//   - checks and actions ride on the live session when there is one, wait for
//     it while it is connecting, and otherwise take turns (OnUnit);
//   - a new connection waits for a closing live session to finish putting the
//     meters back, and for any check or action in flight.
// Without this a settings save, which stops a stream and starts its successor,
// turned the successor away as "Another User Already Connected".

export const UNIT_LINGER_MS = 1500;
// After one of our connections to a unit closes, the unit takes a moment to let
// it go; connecting again sooner is turned away as "Another User Already
// Connected" (seen on CI against a local socket, and expected of the real unit).
const UNIT_RELEASE_MS = 1000;
// The wait after each refusal in a row. The first is short: another session of
// ours was still closing, or a controller briefly connected. One that stays would
// otherwise cost the unit a new connection every 1.5 s for as long as it does.
// Starts again when an operator opens the levels or runs an action (RetryBusy).
export const BUSY_RETRY_MS = [1500, 5000, 15_000, 60_000];
// What a session turned away because the unit is taken reports.
export const BUSY_ERROR =
  'Another controller (MX Connect, a control system or another ShowTrak) holds the unit’s only control connection. Disconnect it and try again.';
// What it reports instead when the connection in the way is probably our own.
export const UNANSWERED_ERROR = 'The unit accepts a connection but has stopped answering on it';

export const LiveSessions = new Map<string, LiveSession>();
// Per unit: the closing live connection, and the queue of checks and actions.
export const Closing = new Map<string, Promise<void>>();
export const UnitQueues = new Map<string, Promise<unknown>>();
// Per unit: when our last connection to it closed.
const LastClosedAt = new Map<string, number>();
// Per unit: when a connection of ours ended with a command left unanswered. A unit
// in that state is slow to let the connection go, and then tells our next one
// "Another User Already Connected" because of ourselves. The protocol closes an
// idle connection after 3 minutes, so later than that it is really another one.
const UnansweredAt = new Map<string, number>();
const UNANSWERED_HOLD_MS = 200_000;

export function MarkUnanswered(Key: string): void {
  UnansweredAt.set(Key, performance.now());
}

export function ClearUnanswered(Key: string): void {
  UnansweredAt.delete(Key);
}

export function RecentlyUnanswered(Key: string): boolean {
  const At = UnansweredAt.get(Key);
  return At != null && performance.now() - At < UNANSWERED_HOLD_MS;
}

export function MarkUnitReleased(Key: string): void {
  LastClosedAt.set(Key, performance.now());
}

// --- Diagnostics (the server log) ------------------------------------------------------
//
// Per unit: one line when it stops answering, with whether it still answers ping
// (one that does not has stopped on the network altogether, not just on its
// control port), a reminder every 15 minutes while it stays silent, and one line
// when it answers again. Another controller taking the unit's only connection is
// logged when it starts and ends. The live connection logs its own life: up,
// what it meters, an hourly summary, slow replies, and why and after how long it
// closed. Nothing here is logged per probe, so a unit that is down for days
// costs a few lines an hour.

const DOWN_REMINDER_MS = 15 * 60_000;
const SLOW_REPLY_MS = 1000;
const SLOW_REPLY_LOG_GAP_MS = 60_000;
export const LIVE_SUMMARY_MS = 60 * 60_000;

export interface UnitDiag {
  LastAnswerAt: number | null;
  DownSince: number | null;
  FailedAttempts: number;
  LastReminderAt: number;
  BusySince: number | null;
  LastSlowLogAt: number;
  Connections: number;
}

const Diags = new Map<string, UnitDiag>();

export function DiagFor(Key: string): UnitDiag {
  let Diag = Diags.get(Key);
  if (!Diag) {
    Diag = {
      LastAnswerAt: null,
      DownSince: null,
      FailedAttempts: 0,
      LastReminderAt: 0,
      BusySince: null,
      LastSlowLogAt: 0,
      Connections: 0,
    };
    Diags.set(Key, Diag);
  }
  return Diag;
}

export function FormatDuration(Ms: number): string {
  const Seconds = Math.max(0, Math.round(Ms / 1000));
  if (Seconds < 90) return `${Seconds}s`;
  const Minutes = Math.round(Seconds / 60);
  if (Minutes < 90) return `${Minutes} min`;
  return `${Math.floor(Minutes / 60)}h ${Minutes % 60}m`;
}

// Local time of day, as the log's own timestamps are.
function ClockTime(At: number): string {
  return new Date(At).toTimeString().slice(0, 8);
}

// The unit answered on its control port (including "Another User Already Connected").
export function NoteAnswered(Config: MxConfig, Busy = false): void {
  const Diag = DiagFor(LiveKey(Config));
  const Now = Date.now();
  if (Diag.DownSince != null) {
    Logger.info(
      `${Config.Address}: answering again after ${FormatDuration(Now - Diag.DownSince)} without an answer (${Diag.FailedAttempts} failed attempt${Diag.FailedAttempts === 1 ? '' : 's'})`
    );
    Diag.DownSince = null;
    Diag.FailedAttempts = 0;
  }
  if (Busy && Diag.BusySince == null) {
    Diag.BusySince = Now;
    Logger.info(
      `${Config.Address}: another controller (MX Connect or a control system) holds the unit's only control connection`
    );
  } else if (!Busy && Diag.BusySince != null) {
    Logger.info(
      `${Config.Address}: the other controller let go of the control connection after ${FormatDuration(Now - Diag.BusySince)}`
    );
    Diag.BusySince = null;
  }
  Diag.LastAnswerAt = Now;
}

// No answer at all: a connect that failed or timed out, or a connection the unit
// closed without a word.
export function NoteSilent(Config: MxConfig, Reason: string): void {
  const Diag = DiagFor(LiveKey(Config));
  const Now = Date.now();
  Diag.FailedAttempts++;
  if (Diag.DownSince == null) {
    Diag.DownSince = Now;
    Diag.LastReminderAt = Now;
    Logger.warn(
      `${Config.Address}: stopped answering (${Reason}). Last answer: ${
        Diag.LastAnswerAt != null
          ? `${ClockTime(Diag.LastAnswerAt)}, ${FormatDuration(Now - Diag.LastAnswerAt)} ago`
          : 'none since the server started'
      }`
    );
    void LogPing(Config.Address);
  } else if (Now - Diag.LastReminderAt >= DOWN_REMINDER_MS) {
    Diag.LastReminderAt = Now;
    Logger.warn(
      `${Config.Address}: still not answering after ${FormatDuration(Now - Diag.DownSince)} (${Diag.FailedAttempts} failed attempts, latest: ${Reason})`
    );
    void LogPing(Config.Address);
  }
}

// Whether a silent unit still answers ping says whether it has stopped on the
// network altogether or only on its control port.
async function LogPing(Address: string): Promise<void> {
  try {
    const Result = await PingMethod.Run({ Address, Settings: { Timeout: 1500 } });
    Logger.info(
      Result.Success
        ? `${Address}: answers ping (${Result.LatencyMs} ms) but not on its control port`
        : `${Address}: does not answer ping either (${Result.Error || 'no reply'}), so it is off, disconnected, or has stopped responding on the network`
    );
  } catch {
    // A diagnostic only.
  }
}

export function NewLiveStats(Number_: number): LiveStats {
  const Now = Date.now();
  return {
    Number: Number_,
    StartedAt: Now,
    OpenedAt: null,
    LoggedInAt: null,
    TurnedAway: false,
    MeterLines: 0,
    Commands: 0,
    ReplyMsTotal: 0,
    SlowestReplyMs: 0,
    Hour: { StartedAt: Now, MeterLines: 0, Commands: 0, ReplyMsTotal: 0, SlowestReplyMs: 0 },
  };
}

export function RecordReply(Live: LiveSession, Command: string, Ms: number): void {
  const Stats = Live.Stats;
  if (!Stats) return;
  for (const Bucket of [Stats, Stats.Hour]) {
    Bucket.Commands++;
    Bucket.ReplyMsTotal += Ms;
    if (Ms > Bucket.SlowestReplyMs) Bucket.SlowestReplyMs = Ms;
  }
  if (Ms < SLOW_REPLY_MS) return;
  const Diag = DiagFor(Live.Key);
  const Now = Date.now();
  if (Now - Diag.LastSlowLogAt < SLOW_REPLY_LOG_GAP_MS) return;
  Diag.LastSlowLogAt = Now;
  Logger.warn(`${Live.Config.Address}: took ${Ms} ms to answer "${Command.slice(0, 60)}"`);
}

export function DescribeLiveStats(Stats: LiveStats | LiveStats['Hour']): string {
  const Average = Stats.Commands ? Math.round(Stats.ReplyMsTotal / Stats.Commands) : 0;
  return `${Stats.MeterLines} meter lines, ${Stats.Commands} commands, replies ${Average} ms on average and ${Stats.SlowestReplyMs} ms at worst`;
}

// Wait out UNIT_RELEASE_MS since our last connection to the unit closed.
export async function WaitForUnitRelease(Key: string): Promise<void> {
  const At = LastClosedAt.get(Key);
  const Wait = At == null ? 0 : At + UNIT_RELEASE_MS - performance.now();
  if (Wait > 0) await new Promise((Resolve) => setTimeout(Resolve, Wait));
}

export function LiveKey(Config: MxConfig): string {
  return `${Config.Address.toLowerCase()}|${Config.Port}`;
}

export function LiveForUnit(Key: string): LiveSession | null {
  const Live = LiveSessions.get(Key);
  return Live && !Live.Stopped ? Live : null;
}

// The live connection to ride on: at once if it is metering, after waiting (up to
// BudgetMs) if it is still coming up. One that is logged in but gets no further is
// ridden on all the same, so the caller's own time limit decides. 'unanswered'
// when the unit took the connection and never let us log in; null when there is
// no live connection to the unit, so that a session of our own may be opened.
export async function LiveAskFor(
  Key: string,
  BudgetMs: number
): Promise<{ Live: LiveSession; Ask: (Command: string) => Promise<string> } | 'unanswered' | null> {
  const Budget = Math.max(500, BudgetMs | 0);
  const StartedAt = performance.now();
  for (;;) {
    const Live = LiveForUnit(Key);
    if (!Live) return null;
    if (Live.Ask) return { Live, Ask: Live.Ask };
    if (Live.State !== 'connecting') return null;
    const OpenedAt = Live.Stats?.OpenedAt ?? null;
    if (performance.now() - (OpenedAt ?? StartedAt) >= Budget) {
      if (Live.LoginAsk) return { Live, Ask: Live.LoginAsk };
      return OpenedAt == null ? null : 'unanswered';
    }
    await new Promise((Resolve) => setTimeout(Resolve, 50));
  }
}

// Run Fn with the unit to itself: after earlier checks and actions on it, and
// after a closing live connection has gone.
export function OnUnit<T>(Key: string, Fn: () => Promise<T>): Promise<T> {
  const Before = UnitQueues.get(Key) || Promise.resolve();
  const Run = Before.then(() => Closing.get(Key))
    .then(() => WaitForUnitRelease(Key))
    .then(Fn)
    .finally(() => MarkUnitReleased(Key));
  const Tail = Run.catch(() => undefined);
  UnitQueues.set(Key, Tail);
  void Tail.then(() => {
    if (UnitQueues.get(Key) === Tail) UnitQueues.delete(Key);
  });
  return Run;
}

// Drop and remake the connection, keeping the viewers. Cancelled outright: a
// graceful end would queue its restore behind whatever is stuck.
export function RestartLive(Live: LiveSession, Reason: string): void {
  if (Live.Stopped) return;
  if (Live.LoginAsk) {
    Live.EndReason = `restarted: ${Reason}`;
    Logger.warn(`${Live.Config.Address}: restarting the live connection: ${Reason}`);
  }
  if (Live.Cancel) Live.Cancel();
}
